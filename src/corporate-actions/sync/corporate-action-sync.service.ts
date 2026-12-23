/**
 * Fetches corporate actions for the securities clients actually hold, within
 * what each free API allows.
 *
 * Whoever was asked longest ago goes first, and each answer is stamped as it
 * arrives, so a run that stops at a limit is picked up by the next one. Only
 * market data is requested. No client, account or quantity ever leaves here.
 */
import { Injectable, Logger } from '@nestjs/common';
import type { CorporateActionSyncState } from '@prisma/client';
import { isMutualFundSymbol } from '../../common/asset-class';
import { PrismaService } from '../../common/prisma/prisma.service';
import { dayGap, RATIO_FAMILY } from '../corporate-action.dedupe';
import { CorporateActionService } from '../corporate-action.service';
import type { NormalizedCorporateAction } from '../corporate-action.types';
import { AlphaVantageAdapter } from './alpha-vantage.adapter';
import { EodhdAdapter } from './eodhd.adapter';
import { CsvReading, readExchangeCsv } from './exchange-csv';
import { MassiveAdapter } from './massive.adapter';
import { ApiProvider, QuotaService } from './quota.service';
import { SecEdgarAdapter } from './sec-edgar.adapter';
import { SyncConfig } from './sync-config';

export type SyncScope = 'ALL' | 'US' | 'GLOBAL';

export interface SourceOutcome {
  source: ApiProvider;
  /** Securities asked about. */
  checked: number;
  /** Actions or filings not seen before. */
  found: number;
  /** Why it did nothing, or stopped early. */
  note: string | null;
}

export interface SyncJob {
  scope: SyncScope | string;
  running: boolean;
  startedAt: Date;
  finishedAt: Date | null;
  outcomes: SourceOutcome[];
}

const DAY = 86_400_000;
/** Nothing earlier matters: every book opens on the 30 June 2026 close. */
const FIRST_EX_DATE = new Date('2026-07-01T00:00:00.000Z');
/** Later runs look back this far, for corrections and late reports. */
const LOOKBACK_DAYS = 14;
const FILINGS_PER_RUN = 20;
const FIRST_FILING_DAYS = 45;
const RENAMES_PER_RUN = 10;
const CROSS_CHECKS_PER_RUN = 5;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);

/** A US ticker is stored bare; every other exchange has a suffix. */
export const isUsTicker = (symbol: string): boolean => !symbol.includes('.') && !symbol.startsWith('^');

type StateDate = 'lastCorpActionSyncAt' | 'lastDividendSyncAt' | 'lastEodhdSyncAt' | 'lastEdgarCheckAt' | 'lastTickerEventCheckAt';

@Injectable()
export class CorporateActionSyncService {
  private readonly logger = new Logger(CorporateActionSyncService.name);
  /** The run in progress, or the last one. */
  job: SyncJob | null = null;

  constructor(
    private prisma: PrismaService,
    private engine: CorporateActionService,
    private massive: MassiveAdapter,
    private eodhd: EodhdAdapter,
    private alphaVantage: AlphaVantageAdapter,
    private edgar: SecEdgarAdapter,
    private quota: QuotaService,
    private config: SyncConfig,
  ) {}

  /**
   * One run over everything held. Returns once it has started unless `wait` is
   * set: at four calls a minute it can take several minutes.
   */
  async run(scope: SyncScope, options: { wait?: boolean; scheduled?: boolean; then?: () => Promise<unknown> } = {}): Promise<SyncJob> {
    if (this.job?.running) return this.job;
    const job: SyncJob = { scope, running: true, startedAt: new Date(), finishedAt: null, outcomes: [] };
    if (options.scheduled && !this.config.enabled) return { ...job, running: false, finishedAt: new Date() };
    this.job = job;
    const work = this.runSources(scope, job)
      .then(() => options.then?.())
      .catch((error: Error) => this.logger.error(`Corporate action sync failed: ${error.message}`))
      .finally(() => {
        job.running = false;
        job.finishedAt = new Date();
      });
    if (options.wait) await work;
    return job;
  }

  private async runSources(scope: SyncScope, job: SyncJob): Promise<void> {
    const symbols = await this.heldSymbols();
    const states = await this.states(symbols);
    const us = symbols.filter(isUsTicker);
    const steps: Array<() => Promise<SourceOutcome>> = [];
    if (scope !== 'GLOBAL') {
      steps.push(() => this.runMassive(us, states), () => this.runEdgar(us, states));
    }
    if (scope !== 'US') steps.push(() => this.runEodhd(this.massive.configured ? symbols.filter((s) => !isUsTicker(s)) : symbols, states));
    if (scope !== 'GLOBAL') steps.push(() => this.confirmWaitingSplits());

    for (const step of steps) {
      // One source failing must not cost the others their turn.
      try {
        job.outcomes.push(await step());
      } catch (error) {
        this.logger.error(`Corporate action source failed: ${(error as Error).message}`);
      }
    }
  }

  /** Everything the free sources know about one security, now. */
  async syncTicker(symbol: string): Promise<SourceOutcome[]> {
    const states = await this.states([symbol]);
    const outcomes: SourceOutcome[] = [];
    if (isUsTicker(symbol)) {
      outcomes.push(await this.runMassive([symbol], states, true));
      outcomes.push(await this.runEdgar([symbol], states));
      if (!this.massive.configured) outcomes.push(await this.runEodhd([symbol], states));
    } else outcomes.push(await this.runEodhd([symbol], states));
    return outcomes;
  }

  /* ── Massive ───────────────────────────────────────────────────────────── */

  private async runMassive(symbols: string[], states: States, single = false): Promise<SourceOutcome> {
    const outcome: SourceOutcome = { source: 'massive', checked: 0, found: 0, note: null };
    if (!this.massive.configured) return { ...outcome, note: 'No API key' };
    if (symbols.length === 0) return outcome;

    const splits = await this.massive.splits(symbols, single ? FIRST_EX_DATE : lookFrom(symbols, states, 'lastCorpActionSyncAt'));
    outcome.found += await this.store(splits.actions);
    if (splits.problem) return { ...outcome, note: splits.problem };
    await this.stamp(symbols, 'lastCorpActionSyncAt');
    outcome.checked = symbols.length;

    const ordered = stalestFirst(symbols, states, 'lastDividendSyncAt');
    const never = ordered.filter((s) => single || !states.get(s)?.lastDividendSyncAt);
    for (const group of [never, ordered.filter((s) => !never.includes(s))]) {
      const from = group === never ? FIRST_EX_DATE : lookFrom(group, states, 'lastDividendSyncAt');
      const dividends = await this.massive.dividends(group, from, (done) => this.stamp(done, 'lastDividendSyncAt'));
      outcome.found += await this.store(dividends.actions);
      if (dividends.problem) return { ...outcome, note: dividends.problem };
    }

    const renames = single ? symbols : stalestFirst(symbols, states, 'lastTickerEventCheckAt').filter((s) => !within(states.get(s)?.lastTickerEventCheckAt, 7)).slice(0, RENAMES_PER_RUN);
    for (const symbol of renames) {
      const change = await this.massive.tickerChange(symbol, FIRST_EX_DATE);
      if (change.problem) return { ...outcome, note: change.problem };
      outcome.found += await this.store(change.actions);
      await this.stamp([symbol], 'lastTickerEventCheckAt');
    }
    return outcome;
  }

  /* ── EODHD ─────────────────────────────────────────────────────────────── */

  private async runEodhd(symbols: string[], states: States): Promise<SourceOutcome> {
    const outcome: SourceOutcome = { source: 'eodhd', checked: 0, found: 0, note: null };
    if (!this.eodhd.configured) return { ...outcome, note: 'No API key' };
    for (const symbol of stalestFirst(symbols, states, 'lastEodhdSyncAt')) {
      const state = states.get(symbol);
      if (within(state?.eodhdNotFoundAt, 30)) {
        if (symbols.length === 1) return { ...outcome, note: 'Not listed by this source' };
        continue;
      }
      const result = await this.eodhd.fetch(symbol, lookFrom([symbol], states, 'lastEodhdSyncAt'));
      outcome.found += await this.store(result.actions);
      if (result.outOfCalls) return { ...outcome, note: result.problem ?? null };
      if (result.notFound) {
        await this.save(symbol, { eodhdNotFoundAt: new Date() });
        if (symbols.length === 1) return { ...outcome, note: 'Not listed by this source' };
        continue;
      }
      // Any other failure would most likely repeat, and every try is billed.
      if (result.problem) return { ...outcome, note: result.problem };
      await this.save(symbol, { eodhdNotFoundAt: null, lastEodhdSyncAt: new Date() });
      outcome.checked++;
    }
    return outcome;
  }

  /* ── Alpha Vantage ─────────────────────────────────────────────────────── */

  /** Asks a second source about one US action. It can only add to that action, never create another. */
  async crossCheck(actionId: string): Promise<{ confirmed: boolean; message: string }> {
    const action = await this.engine.findOrThrow(actionId);
    if (!isUsTicker(action.symbol)) return { confirmed: false, message: 'Alpha Vantage covers US securities only.' };
    if (!this.alphaVantage.configured) return { confirmed: false, message: 'Alpha Vantage has no API key.' };
    const isSplit = RATIO_FAMILY.includes(action.actionType);
    if (!isSplit && !['DIVIDEND', 'SPECIAL_DIVIDEND'].includes(action.actionType)) {
      return { confirmed: false, message: 'Only splits and dividends can be checked.' };
    }
    const { actions, problem } = await this.alphaVantage.fetch(action.symbol, isSplit ? 'SPLITS' : 'DIVIDENDS');
    if (problem) return { confirmed: false, message: problem };
    const on = action.exDate ?? action.effectiveDate;
    const match = actions.find((a) => dayGap(a.exDate!, on) <= 1);
    if (!match || (await this.engine.previewIngest(match))?.id !== action.id) {
      return { confirmed: false, message: 'Alpha Vantage lists no such action on that date.' };
    }
    await this.engine.ingestAll([match]);
    const after = await this.engine.findOrThrow(actionId);
    const conflicts = Array.isArray(after.conflicts) ? after.conflicts.length : 0;
    return conflicts > 0
      ? { confirmed: false, message: 'Alpha Vantage gives different figures.' }
      : { confirmed: true, message: 'Alpha Vantage agrees.' };
  }

  private async confirmWaitingSplits(): Promise<SourceOutcome> {
    const outcome: SourceOutcome = { source: 'alphavantage', checked: 0, found: 0, note: null };
    if (!this.alphaVantage.configured) return { ...outcome, note: 'No API key' };
    const waiting = await this.prisma.corporateAction.findMany({
      where: { market: 'US', actionType: { in: ['STOCK_SPLIT', 'REVERSE_SPLIT'] }, status: 'PENDING_APPROVAL', hasConflict: false },
      orderBy: { effectiveDate: 'desc' },
      take: 50,
    });
    const single = waiting.filter((a) => !Array.isArray(a.sources) || a.sources.length < 2).slice(0, CROSS_CHECKS_PER_RUN);
    for (const action of single) {
      const { confirmed } = await this.crossCheck(action.id);
      outcome.checked++;
      if (confirmed) outcome.found++;
    }
    return outcome;
  }

  /* ── SEC filings ───────────────────────────────────────────────────────── */

  private async runEdgar(symbols: string[], states: States): Promise<SourceOutcome> {
    const outcome: SourceOutcome = { source: 'sec_edgar', checked: 0, found: 0, note: null };
    if (!this.edgar.configured) return { ...outcome, note: 'No contact address set for SEC' };

    const unmapped = symbols.filter((s) => !within(states.get(s)?.cikCheckedAt, 7));
    if (unmapped.length > 0) {
      const tickers = await this.edgar.tickers();
      if (!tickers) return { ...outcome, note: 'SEC could not be reached' };
      for (const symbol of unmapped) {
        const secCik = tickers.get(symbol) ?? null;
        await this.save(symbol, { secCik, cikCheckedAt: new Date() });
        states.set(symbol, { ...states.get(symbol), symbol, secCik } as CorporateActionSyncState);
      }
    }

    const listed = stalestFirst(symbols.filter((s) => states.get(s)?.secCik), states, 'lastEdgarCheckAt').slice(0, FILINGS_PER_RUN);
    if (symbols.length === 1 && listed.length === 0) return { ...outcome, note: 'Not registered with SEC' };
    for (const symbol of listed) {
      const state = states.get(symbol)!;
      // A day's overlap: a filing can appear dated the day before.
      const since = state.lastEdgarCheckAt ? new Date(state.lastEdgarCheckAt.getTime() - 2 * DAY) : daysAgo(FIRST_FILING_DAYS);
      const { company, filings, problem } = await this.edgar.filings(state.secCik!, since);
      if (problem) return { ...outcome, note: problem };
      const known = new Set((await this.prisma.filingAlert.findMany({ where: { id: { in: filings.map((f) => f.id) } }, select: { id: true } })).map((f) => f.id));
      const fresh = filings.filter((f) => !known.has(f.id));
      // Written one at a time as upserts: a filing by two held share classes
      // (GOOG and GOOGL) is one filing.
      for (const f of fresh) await this.prisma.filingAlert.upsert({ where: { id: f.id }, create: { ...f, symbol, company, cik: state.secCik! }, update: {} });
      outcome.found += fresh.length;
      outcome.checked++;
      await this.stamp([symbol], 'lastEdgarCheckAt');
    }
    return outcome;
  }

  /* ── NSE and BSE files ─────────────────────────────────────────────────── */

  async importCsv(text: string, fileName: string): Promise<Omit<CsvReading, 'actions'> & { matched: number; created: number; merged: number; conflicts: number; errors: string[] }> {
    const holdings = await this.prisma.holding.findMany({
      where: { quantity: { gt: 0 }, OR: [{ ticker: { endsWith: '.NS' } }, { ticker: { endsWith: '.BO' } }] },
      select: { ticker: true, company: true },
      distinct: ['ticker'],
    });
    const codes = new Map((await this.prisma.bseScripCode.findMany({ select: { ticker: true, scripCode: true } })).map((c) => [c.ticker, c.scripCode]));
    const { actions, ...reading } = readExchangeCsv(text, holdings.map((h) => ({ symbol: h.ticker, company: h.company, bseCode: codes.get(h.ticker) ?? null })));
    const { created, merged, conflicts, errors } = await this.engine.ingestAll(actions);
    await this.quota.noteFile(reading.exchange === 'NSE' ? 'nse_csv' : 'bse_csv', `${fileName}: ${actions.length} matched of ${reading.totalRows} rows`);
    return { ...reading, matched: actions.length, created, merged, conflicts, errors };
  }

  /* ── State ─────────────────────────────────────────────────────────────── */

  /** Every listed security with an open position. Funds have no corporate actions of this kind. */
  async heldSymbols(): Promise<string[]> {
    const rows = await this.prisma.holding.findMany({ where: { quantity: { gt: 0 } }, select: { ticker: true }, distinct: ['ticker'] });
    return rows.map((r) => r.ticker.toUpperCase()).filter((s) => s && !isMutualFundSymbol(s));
  }

  private async store(actions: NormalizedCorporateAction[]): Promise<number> {
    const kept = actions.filter((a) => (a.exDate ?? a.effectiveDate) >= FIRST_EX_DATE);
    return kept.length === 0 ? 0 : (await this.engine.ingestAll(kept)).created;
  }

  private async states(symbols: string[]): Promise<States> {
    return new Map((await this.prisma.corporateActionSyncState.findMany({ where: { symbol: { in: symbols } } })).map((s) => [s.symbol, s]));
  }

  private save(symbol: string, data: Partial<Omit<CorporateActionSyncState, 'symbol' | 'updatedAt'>>) {
    return this.prisma.corporateActionSyncState.upsert({ where: { symbol }, create: { symbol, ...data }, update: data });
  }

  private async stamp(symbols: readonly string[], field: StateDate): Promise<void> {
    const at = new Date();
    for (const symbol of symbols) await this.save(symbol, { [field]: at });
  }
}

type States = Map<string, CorporateActionSyncState>;

const within = (at: Date | null | undefined, days: number): boolean => !!at && at > daysAgo(days);

/** The oldest answer among these securities, less an overlap. The opening date when one has never been asked about. */
function lookFrom(symbols: readonly string[], states: States, field: StateDate): Date {
  const oldest = Math.min(...symbols.map((s) => states.get(s)?.[field]?.getTime() ?? 0));
  return new Date(Math.max(oldest - LOOKBACK_DAYS * DAY, FIRST_EX_DATE.getTime()));
}

function stalestFirst(symbols: readonly string[], states: States, field: StateDate): string[] {
  const at = (s: string) => states.get(s)?.[field]?.getTime() ?? 0;
  return [...symbols].sort((a, b) => at(a) - at(b) || a.localeCompare(b));
}
