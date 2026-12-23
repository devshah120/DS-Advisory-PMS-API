/**
 * The daily sweep — PART 34.
 *
 * Fetches upcoming and recent corporate actions from every registered
 * provider, normalises, deduplicates, validates, scores and stores them, then
 * books every stored action whose effective date has arrived.
 *
 * ── What books itself (user decision, 2026-12-24) ───────────────────────────
 *
 * Ordinary cash dividends, and splits confirmed by a second source or by the
 * ex-date price move. Everything else waits in the Corporate Actions Hub for a
 * person to press Apply. The rule is in auto-book.ts. It replaces the one of
 * 2026-11-18, under which any due action booked itself once it scored 90.
 *
 * ── Why the universe is "what the firm holds", not "the whole market" ───────
 *
 * The detection universe is every ticker any client holds or watches. Pulling
 * a whole-market calendar and storing thousands of irrelevant actions would
 * bury the four that matter in the review queue.
 */
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../common/prisma/prisma.service';
import type { CorporateAction } from '@prisma/client';
import { tradeDay } from './dividend-entitlement';
import { autoBookVerdict } from './auto-book';
import { CorporateActionService } from './corporate-action.service';
import { CorporateActionSyncService } from './sync/corporate-action-sync.service';
import { HistoricalPriceService } from '../historical-price/historical-price.service';
import { confirmSplitByPrice } from './split-confirmation';
import { CorporateActionAuditService } from './audit.service';
import { NormalizedCorporateAction } from './corporate-action.types';
import {
  CorporateActionProvider,
  FetchWindow,
} from './providers/corporate-action-provider.interface';
import { CORPORATE_ACTION_PROVIDERS } from './providers/corporate-actions.tokens';

import { isMutualFundSymbol } from '../common/asset-class';
export interface SweepResult {
  fetched: number;
  created: number;
  merged: number;
  validated: number;
  autoProcessed: number;
  pendingReview: number;
  conflicts: number;
  errors: string[];
  providers: Array<{ name: string; fetched: number; failed: boolean }>;
}

/** How far forward and back a sweep looks. */
const LOOKAHEAD_DAYS = 60;
const LOOKBACK_DAYS = 14;

@Injectable()
export class CorporateActionScheduler {
  private readonly logger = new Logger(CorporateActionScheduler.name);
  private running = false;

  constructor(
    private prisma: PrismaService,
    private service: CorporateActionService,
    private audit: CorporateActionAuditService,
    @Inject(CORPORATE_ACTION_PROVIDERS)
    private providers: CorporateActionProvider[],
    private prices: HistoricalPriceService,
    private hub: CorporateActionSyncService,
  ) {}

  /**
   * Runs daily at 02:00 UTC.
   *
   * The hour is also configurable via AppSetting.caProcessingHourUtc for the
   * settings screen, but the cron expression itself is fixed: @nestjs/schedule
   * binds decorators at class-registration time, so a database-driven
   * expression would need a dynamic job registered at boot. The stored setting
   * is honoured by `shouldRunNow`, which is the pragmatic version — the job
   * wakes hourly and works only in its configured hour.
   */
  @Cron(CronExpression.EVERY_HOUR, { name: 'corporate-action-sweep' })
  async scheduledSweep(): Promise<void> {
    const settings = await this.service.settings();
    const currentHour = new Date().getUTCHours();

    if (currentHour !== settings.processingHourUtc) return;

    this.logger.log(`Starting scheduled corporate-action sweep (hour ${currentHour} UTC)`);
    try {
      // The Hub's sources first, so that a split two of them agree on can book
      // in the same run.
      await this.hub.run('ALL', { wait: true, scheduled: true });
      const result = await this.sweep();
      this.logger.log(
        `Sweep complete: ${result.created} new, ${result.merged} merged, ` +
          `${result.autoProcessed} auto-processed, ${result.pendingReview} awaiting review`,
      );
    } catch (error) {
      this.logger.error(`Scheduled sweep failed: ${(error as Error).message}`);
    }
  }

  /**
   * The sweep itself — also the handler behind POST /corporate-actions/sync.
   *
   * Guarded against concurrent runs: a manual refresh landing on top of the
   * cron would double every provider call for no benefit.
   */
  async sweep(options: { symbols?: string[] } = {}): Promise<SweepResult> {
    if (this.running) {
      return emptyResult(['A sweep is already in progress.']);
    }
    this.running = true;

    const result: SweepResult = emptyResult();

    try {
      const symbols = options.symbols ?? (await this.symbolUniverse());
      if (symbols.length === 0) {
        result.errors.push('No held or watchlisted symbols — nothing to sweep.');
        return result;
      }

      const now = new Date();
      const window: FetchWindow = {
        from: addDays(now, -LOOKBACK_DAYS),
        to: addDays(now, LOOKAHEAD_DAYS),
        symbols,
      };

      const held = new Set(symbols.map((s) => s.toUpperCase()));
      const collected: NormalizedCorporateAction[] = [];

      /**
       * Providers are queried in registration order — PART 32's priority.
       * Sequentially rather than in parallel so a lower-priority source's rate
       * limit is not consumed while a higher-priority one is still answering,
       * and so one provider's slow response does not stack timeouts.
       */
      for (const provider of this.providers) {
        try {
          const actions = await provider.getCorporateActions(window);
          // Discard anything the firm has no exposure to.
          const relevant = actions.filter((a) => held.has(a.symbol.toUpperCase()));
          collected.push(...relevant);
          result.providers.push({ name: provider.name, fetched: relevant.length, failed: false });
        } catch (error) {
          // An adapter should return [] rather than throw; this is the belt
          // for that braces, so one broken provider cannot end the sweep.
          const message = `${provider.name}: ${(error as Error).message}`;
          result.errors.push(message);
          result.providers.push({ name: provider.name, fetched: 0, failed: true });
          this.logger.error(`Provider ${provider.name} threw during sweep: ${message}`);
        }
      }

      result.fetched = collected.length;

      const stored = await this.service.ingestAll(collected);
      result.created = stored.created;
      result.merged = stored.merged;
      result.validated = stored.validated;
      result.conflicts = stored.conflicts;
      result.errors.push(...stored.errors);

      // Booking runs over the STORED actions, not only the ones fetched above.
      // See processDue() for why the fetch window alone would miss most of them.
      const due = await this.processDue();
      result.autoProcessed = due.processed;
      result.pendingReview = due.waiting;
      result.errors.push(...due.errors);

      return result;
    } finally {
      this.running = false;
    }
  }

  /**
   * Books every stored action whose effective date has arrived.
   *
   * ── Why this reads the table rather than the sweep's fetch ──────────────────
   *
   * FMP dates a dividend by its EX-date but sets its effectiveDate to the PAY
   * date, two to four weeks later. The sweep's fetch looks back only 14 days,
   * so by the time a dividend is payable it has usually left the window. A
   * gate that saw only freshly fetched actions would never be open on the day
   * the action became due. Visa's dividend (ex 10 Nov, paid 1 Dec) would never
   * be booked. Reading every open action from the table makes the booking
   * independent of what the provider happens to return that day.
   *
   * Oldest first, so that where two actions touch one name (a split, then a
   * dividend on the post-split shares) they apply in the order they happened.
   *
   * FAILED actions that would book themselves are retried on every run. process() is all-or-nothing and
   * idempotent per client, so a retry cannot double-book. An action that failed
   * because the ledger was missing a split row books itself once the row is
   * added, without anyone needing to remember to re-run it.
   */
  async processDue(): Promise<{ processed: number; waiting: number; errors: string[] }> {
    const now = new Date();
    const errors: string[] = [];
    let processed = 0;

    // A run that was cut off (a restart, a lost connection) left its action
    // claimed. Its transaction never committed, so it can be tried again.
    await this.prisma.corporateAction.updateMany({
      where: { status: 'PROCESSING', updatedAt: { lt: new Date(now.getTime() - 15 * 60_000) } },
      data: { status: 'FAILED', notes: 'The last run was interrupted before it finished. Nothing was changed.' },
    });

    const due = await this.prisma.corporateAction.findMany({
      where: {
        status: { in: [...OPEN_STATUSES] },
        // Never act ahead of the effective date: a split announced for next
        // month must not be applied today.
        effectiveDate: { lte: now },
      },
      orderBy: { effectiveDate: 'asc' },
    });

    for (const action of due) {
      const name = `${action.symbol} ${action.actionType} (${action.id})`;

      const verdict = await this.verdictFor(action);
      if (!verdict.book) {
        errors.push(`${name}: ${verdict.reason}; waiting in the Corporate Actions Hub.`);
        continue;
      }

      try {
        // A FAILED action was already approved before its run failed, and
        // process() accepts FAILED directly. Everything else goes through
        // validation and approval first. Approval re-validates, so an action
        // whose data went bad since detection is stopped here and not booked.
        if (action.status !== 'APPROVED' && action.status !== 'FAILED') {
          const outcome = await this.service.validate(action.id, SYSTEM_ACTOR);
          if (!outcome.valid) {
            errors.push(`${name}: failed validation; not booked.`);
            continue;
          }
          await this.service.approve(action.id, SYSTEM_ACTOR);
        }

        const run = await this.service.process(action.id, SYSTEM_ACTOR, undefined, { unattended: true });
        processed++;
        this.logger.log(`Booked ${name}: ${run.clientsProcessed} client(s)`);
      } catch (error) {
        // process() has already marked the action FAILED and recorded why, so
        // it is picked up again on the next run.
        const message = `${name}: ${(error as Error).message}`;
        errors.push(message);
        this.logger.warn(`Automatic booking failed for ${message}`);
      }
    }

    // Open actions still ahead of their effective date. They book themselves
    // on the first run on or after that date.
    const waiting = await this.prisma.corporateAction.count({
      where: { status: { in: [...OPEN_STATUSES] }, effectiveDate: { gt: now } },
    });

    return { processed, waiting, errors };
  }

  /**
   * Whether the daily run may book this action, and why not if it may not.
   * Reads the price history for a split only one source reported; `record`
   * keeps what that showed on the action, where the review queue displays it.
   */
  async verdictFor(action: CorporateAction, record = true): Promise<{ book: boolean; reason: string }> {
    // Every book opens at the 30 June close, which already includes anything
    // that went ex by then.
    if (tradeDay(action.exDate ?? action.effectiveDate, action.market) <= OPENING_DAY) {
      return { book: false, reason: 'It went ex before the books open' };
    }
    // A demerger was applied by hand and failed on one client's ledger. It is
    // retried once that is fixed.
    if (action.actionType === 'DEMERGER' && action.status === 'FAILED') return { book: true, reason: 'Retry' };

    const siblings = await this.prisma.corporateAction.findMany({
      where: { symbol: action.symbol, status: { notIn: ['REJECTED', 'CANCELLED'] } },
    });
    const verdict = autoBookVerdict(action, siblings);
    if (verdict.book === true) return { book: true, reason: 'Ordinary dividend or confirmed split' };
    if (verdict.book === false) return { book: false, reason: verdict.reason };

    const check = await this.checkPriceMove(action);
    const reason = `Reported by one source; ${check.reason}`;
    if (record) {
      await this.prisma.corporateAction.update({ where: { id: action.id }, data: { notes: reason } });
      if (check.confirmed) {
        await this.audit.record({
          corporateActionId: action.id,
          action: 'PRICE_CONFIRMED',
          actor: SYSTEM_ACTOR,
          after: { implied: check.implied },
          reason,
        });
      }
    }
    return { book: check.confirmed, reason };
  }

  private async checkPriceMove(action: CorporateAction) {
    const exDate = action.exDate ?? action.effectiveDate;
    const exDay = tradeDay(exDate, action.market);
    let eveClose: number | null = null;
    let exClose: number | null = null;
    try {
      const [eve, ex] = await Promise.all([
        this.prices.resolveClose(action.symbol, new Date(exDate.getTime() - 86_400_000)),
        this.prices.resolveClose(action.symbol, exDate),
      ]);
      // The ex-date close must be THAT session's, and the eve a settled close
      // before it; anything carried forward proves nothing about the split.
      if (ex && ex.priceDate === exDay && ex.status === 'close') exClose = ex.price;
      if (eve && eve.priceDate < exDay && eve.status === 'close') eveClose = eve.price;
    } catch (error) {
      this.logger.warn(`Price check for ${action.symbol} split failed: ${(error as Error).message}`);
    }
    return confirmSplitByPrice({ multiplier: action.oldRatio && action.newRatio ? action.newRatio / action.oldRatio : NaN, eveClose, exClose });
  }

  /**
   * Every symbol the firm has exposure to — held positions first, watchlist
   * second.
   *
   * Firm-wide and deliberately unscoped: a corporate action is a fact about a
   * security, so detection must cover every manager's book at once. This
   * mirrors PortfolioEventsService.refresh, which takes no actor for the same
   * reason.
   */
  private async symbolUniverse(): Promise<string[]> {
    const [holdings, watchlist] = await Promise.all([
      this.prisma.holding.findMany({
        where: { quantity: { gt: 0 } },
        select: { ticker: true },
        distinct: ['ticker'],
      }),
      this.prisma.watchlist.findMany({ select: { ticker: true }, distinct: ['ticker'] }),
    ]);

    const symbols = new Set<string>();
    for (const h of holdings) if (h.ticker) symbols.add(h.ticker.toUpperCase());
    for (const w of watchlist) if (w.ticker) symbols.add(w.ticker.toUpperCase());

    // Mutual funds have no listed corporate actions (a scheme merger reaches
    // the ledger as a switch on the statement), and every provider would only
    // spend a request failing to find an ISIN.
    return [...symbols].filter((s) => !isMutualFundSymbol(s));
  }
}

/**
 * Every status an action can sit in before it is booked.
 *
 * PROCESSED is done. REJECTED and CANCELLED mean the record was judged not
 * real. PROCESSING belongs to a run in flight, and picking it up would start a
 * second run on top of it. None of those four is retried.
 */
const OPEN_STATUSES = [
  'DETECTED',
  'PENDING_VALIDATION',
  'VALIDATED',
  'PENDING_APPROVAL',
  'APPROVED',
  'FAILED',
] as const;

/** The books open on this close. See JUN30_REBASE_DATE. */
const OPENING_DAY = '2026-06-30';

/**
 * The actor recorded for scheduler-driven approvals.
 *
 * A synthetic SUPER_ADMIN rather than a real user id, so the audit trail says
 * plainly that a machine did this. Attributing an automated approval to a
 * person who was asleep at 2am would make the audit log actively misleading —
 * and AuditService renders a null email as the label 'system'.
 */
const SYSTEM_ACTOR = {
  id: 'system:corporate-action-scheduler',
  role: 'SUPER_ADMIN',
} as const;

function emptyResult(errors: string[] = []): SweepResult {
  return {
    fetched: 0,
    created: 0,
    merged: 0,
    validated: 0,
    autoProcessed: 0,
    pendingReview: 0,
    conflicts: 0,
    errors,
    providers: [],
  };
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}
