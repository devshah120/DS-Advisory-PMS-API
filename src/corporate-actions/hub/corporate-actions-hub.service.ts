/** What the Corporate Actions Hub shows and does. Booking itself is CorporateActionService's. */
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { CorporateAction } from '@prisma/client';
import { dec, sumOf, toNumber } from '../../common/decimal';
import { displaySymbol, marketForSymbol, normalizeSymbol } from '../../common/market-scope';
import { Actor, assertCanAccessClient } from '../../common/ownership-scope';
import { PrismaService } from '../../common/prisma/prisma.service';
import { actionLabel } from '../applied-batch';
import { RequestContext } from '../audit.service';
import { autoBookVerdict, DIVIDEND_MINIMUM_CONFIDENCE, reviewReason } from '../auto-book';
import { CASH_TYPES, RATIO_FAMILY } from '../corporate-action.dedupe';
import { CorporateActionScheduler } from '../corporate-action.scheduler';
import { ActionEdits, CorporateActionService, verifiedByPerson } from '../corporate-action.service';
import type { CorporateActionPreview, NormalizedCorporateAction, SourceReference } from '../corporate-action.types';
import { DemergerService } from '../demerger.service';
import { tradeDay } from '../dividend-entitlement';
import { ADDITIVE_RATIO_TYPES, formatRatioLabel } from '../ratio';
import { CorporateActionSyncService, SyncScope } from '../sync/corporate-action-sync.service';
import { QuotaService } from '../sync/quota.service';
import { SyncConfig } from '../sync/sync-config';
import { CorporateActionUndoService } from './corporate-action-undo.service';
import { ApplyDto, ApproveDto, CatchUpDto, CsvDto, EditsDto, ImportCheckDto, ManualEventDto } from './corporate-actions-hub.dto';

export type ConfidenceLabel = 'high' | 'medium' | 'needs_review';

const OPEN = ['DETECTED', 'PENDING_VALIDATION', 'VALIDATED', 'PENDING_APPROVAL', 'APPROVED', 'PROCESSING', 'FAILED'] as const;
/** Every book opens on the 30 June 2026 close, which includes anything that went ex by then. */
const BOOKS_OPEN = new Date('2026-07-01T00:00:00.000Z');
const HISTORY_ROWS = 400;
const today = (market: CorporateAction['market']) => tradeDay(new Date(), market);
const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

@Injectable()
export class CorporateActionsHubService {
  constructor(
    private prisma: PrismaService,
    private engine: CorporateActionService,
    private demergers: DemergerService,
    private scheduler: CorporateActionScheduler,
    private syncer: CorporateActionSyncService,
    private undoer: CorporateActionUndoService,
    private quota: QuotaService,
    private config: SyncConfig,
  ) {}

  /* ── Sources ───────────────────────────────────────────────────────────── */

  async health() {
    const [massive, eodhd, alphaVantage, sec, nse, bse] = await Promise.all(
      (['massive', 'eodhd', 'alphavantage', 'sec_edgar', 'nse_csv', 'bse_csv'] as const).map((p) => this.quota.usage(p)),
    );
    return {
      dailySync: this.config.enabled,
      massive: { ...massive, configured: !!this.config.massiveKey, lastMinute: this.quota.callsInLastMinute('massive'), perMinute: this.config.massivePerMinute },
      eodhd: { ...eodhd, configured: !!this.config.eodhdKey, cap: this.config.eodhdDailyCap },
      alphaVantage: { ...alphaVantage, configured: !!this.config.alphaVantageKey, cap: this.config.alphaVantageDailyCap },
      sec: { ...sec, configured: !!this.config.secUserAgent },
      csv: { nse: { droppedAt: nse.lastCallAt, note: nse.note }, bse: { droppedAt: bse.lastCallAt, note: bse.note } },
      job: this.syncer.job,
    };
  }

  /** Starts a run and returns at once. The page follows it through `health`. */
  startSync(scope: SyncScope) {
    return this.syncer.run(scope, { then: () => this.scheduler.processDue() });
  }

  async syncTicker(typed: string) {
    const symbol = typed.trim().toUpperCase();
    // A free allowance is small, so it is spent only on what clients hold.
    if (!(await this.syncer.heldSymbols()).includes(symbol)) throw new BadRequestException(`No client holds ${displaySymbol(symbol)}.`);
    return { symbol, outcomes: await this.syncer.syncTicker(symbol) };
  }

  async importCsv(dto: CsvDto) {
    try {
      return await this.syncer.importCsv(dto.text, dto.fileName);
    } catch (error) {
      if ((error as { status?: number }).status) throw error;
      throw new BadRequestException((error as Error).message);
    }
  }

  crossCheck(id: string) {
    return this.syncer.crossCheck(id);
  }

  /* ── Lists ─────────────────────────────────────────────────────────────── */

  /** Everything not yet applied or turned down, soonest action needed first. */
  async queue() {
    const actions = await this.prisma.corporateAction.findMany({
      where: { status: { in: [...OPEN] }, OR: [{ exDate: { gte: BOOKS_OPEN } }, { effectiveDate: { gte: BOOKS_OPEN } }] },
      orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }],
    });
    const open = actions.filter((a) => (a.exDate ?? a.effectiveDate) >= BOOKS_OPEN);
    const holders = await this.holders(open.map((a) => a.symbol));
    const live = await this.prisma.corporateAction.findMany({
      where: { symbol: { in: [...new Set(open.map((a) => a.symbol))] }, actionType: { in: RATIO_FAMILY }, status: { notIn: ['REJECTED', 'CANCELLED'] } },
    });
    return open.map((a) => ({
      ...describe(a),
      affectedClients: holders.get(a.symbol)?.clients ?? 0,
      affectedShares: holders.get(a.symbol)?.shares ?? 0,
      company: a.company ?? holders.get(a.symbol)?.company ?? null,
      plan: whatHappensNext(a, live.filter((s) => s.symbol === a.symbol)),
    }));
  }

  async history() {
    const actions = await this.prisma.corporateAction.findMany({
      where: { status: { in: ['PROCESSED', 'REJECTED', 'CANCELLED'] } },
      orderBy: [{ updatedAt: 'desc' }],
      take: HISTORY_ROWS,
    });
    const [lines, holders] = await Promise.all([
      this.prisma.corporateActionLedger.findMany({ where: { corporateActionId: { in: actions.map((a) => a.id) }, status: 'APPLIED' }, select: { corporateActionId: true, transactionIds: true, importBatchId: true } }),
      this.holders(actions.map((a) => a.symbol)),
    ]);
    return actions.map((a) => {
      const own = lines.filter((l) => l.corporateActionId === a.id);
      return {
        ...describe(a),
        company: a.company ?? holders.get(a.symbol)?.company ?? null,
        appliedClients: own.length,
        /** Clients whose books it changed. The rest already had it. */
        changedClients: own.filter((l) => l.transactionIds.length > 0 || l.importBatchId).length,
        processedAt: a.processingDate,
        closedReason: a.rejectionReason,
      };
    });
  }

  /** One action with every client it reached. */
  async detail(id: string, actor: Actor) {
    const { ledger, audit, ...action } = await this.engine.detail(id, actor);
    return {
      ...describe(action as unknown as CorporateAction),
      clients: ledger.map((l) => ({
        clientId: l.clientId, clientName: l.client.name, status: l.status, quantityBefore: l.quantityBefore, quantityAfter: l.quantityAfter,
        averageCostBefore: l.averageCostBefore, averageCostAfter: l.averageCostAfter, cash: l.cashImpact, currency: l.currency, note: l.errorMessage, rows: l.transactionIds.length,
      })),
      audit,
    };
  }

  filings(all: boolean) {
    return this.prisma.filingAlert.findMany({ where: all ? {} : { status: 'pending' }, orderBy: { filingDate: 'desc' }, take: 300 });
  }

  async dismissFiling(id: string, actor: Actor) {
    const { count } = await this.prisma.filingAlert.updateMany({ where: { id, status: 'pending' }, data: { status: 'dismissed', reviewedBy: actor.id, reviewedAt: new Date() } });
    if (count === 0) throw new NotFoundException('This filing is not waiting for review.');
    return { id };
  }

  /* ── Reviewing ─────────────────────────────────────────────────────────── */

  /** Adds an event read from a notice or filing. It waits in the queue like any other. */
  async addEvent(dto: ManualEventDto, actor: Actor, request?: RequestContext) {
    if (!dto.exDate) throw new BadRequestException('Enter the ex-date.');
    const normalized = this.toAction(dto);
    const existing = await this.engine.previewIngest(normalized);
    let id: string;
    if (!existing) {
      if (dto.actionType === 'DEMERGER') {
        const terms = demergerTerms(dto);
        id = (
          await this.demergers.create(
            {
              market: dto.market, parentTicker: dto.symbol, parentCompany: dto.company, resultingTicker: dto.newSymbol!, resultingCompany: dto.newCompany ?? undefined,
              recordDate: dto.exDate, ...terms, sourceUrl: dto.sourceUrl,
            },
            actor, false, request,
          )
        ).demerger.id;
      } else {
        id = (await this.engine.ingest(normalized, actor)).action.id;
        await this.engine.validate(id, actor);
      }
    } else if (!(OPEN as readonly string[]).includes(existing.status)) {
      throw new ConflictException(`${actionLabel(existing)} is already recorded and ${STATUS_WORDS[existing.status] ?? existing.status.toLowerCase()}. Find it in History.`);
    } else if (existing.actionType !== normalized.actionType) {
      throw new ConflictException(`${actionLabel(existing)} is already in the queue for that date. Reject it first if it is wrong.`);
    } else {
      // The feeds had it already. What a person read replaces their figures.
      id = (await this.engine.edit(existing.id, cleanEdits(dto, existing), actor, request)).id;
      await this.engine.validate(id, actor);
    }
    if (dto.filingId) {
      await this.prisma.filingAlert.updateMany({ where: { id: dto.filingId }, data: { status: 'converted', corporateActionId: id, reviewedBy: actor.id, reviewedAt: new Date() } });
    }
    return { ...describe(await this.engine.findOrThrow(id)), alreadyKnown: !!existing };
  }

  async edit(id: string, dto: EditsDto, actor: Actor, request?: RequestContext) {
    const action = await this.engine.findOrThrow(id);
    await this.engine.edit(id, cleanEdits(dto, action), actor, request);
    await this.engine.validate(id, actor);
    return describe(await this.engine.findOrThrow(id));
  }

  async approve(id: string, dto: ApproveDto, actor: Actor, request?: RequestContext) {
    const action = await this.engine.findOrThrow(id);
    if (dto.edits) await this.engine.edit(id, cleanEdits(dto.edits, action), actor, request);
    return describe(await this.engine.approve(id, actor, request));
  }

  async reject(id: string, reason: string | undefined, actor: Actor, request?: RequestContext) {
    return describe(await this.engine.reject(id, reason?.trim() || 'Not applicable', actor, request));
  }

  async reopen(id: string, actor: Actor, request?: RequestContext) {
    await this.engine.reopen(id, actor, request);
    await this.engine.validate(id, actor);
    return describe(await this.engine.findOrThrow(id));
  }

  /* ── Applying ──────────────────────────────────────────────────────────── */

  async preview(id: string, dto: ApplyDto, actor: Actor) {
    const action = await this.engine.findOrThrow(id);
    return this.engine.preview(id, actor, options(dto), dto.edits ? cleanEdits(dto.edits, action) : {});
  }

  /** Saves the corrections, approves, and books, in one press. */
  async apply(id: string, dto: ApplyDto, actor: Actor, request?: RequestContext) {
    let action = await this.engine.findOrThrow(id);
    if (action.status === 'PROCESSED') {
      if (dto.edits) throw new BadRequestException('This is already applied. Undo it before changing its figures.');
      if (!dto.clientIds?.length) throw new BadRequestException('Choose the clients to apply it to.');
      return this.engine.process(id, actor, request, options(dto));
    }
    if (dto.edits) action = await this.engine.edit(id, cleanEdits(dto.edits, action), actor, request);
    const due = tradeDay(action.effectiveDate, action.market);
    if (due > today(action.market)) {
      throw new BadRequestException(`${actionLabel(action)} takes effect on ${due}. It can be applied from that day.`);
    }
    if (action.status !== 'FAILED' || action.hasConflict) await this.engine.approve(id, actor, request);
    return this.engine.process(id, actor, request, options(dto));
  }

  undoCheck(id: string, clientIds?: string[]) {
    return this.undoer.check(id, clientIds);
  }

  undo(id: string, clientIds: string[] | undefined, actor: Actor, request?: RequestContext) {
    return this.undoer.undo(id, clientIds, actor, request);
  }

  /* ── New clients ───────────────────────────────────────────────────────── */

  /**
   * Splits and bonuses already applied to other clients, for the symbols in a
   * holdings file. `included` says the file is dated on or after the ex-date,
   * so its quantities have the split in them.
   */
  async importCheck(dto: ImportCheckDto) {
    const symbols = [...new Set(dto.symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))];
    const actions = await this.prisma.corporateAction.findMany({
      where: { symbol: { in: symbols }, actionType: { in: RATIO_FAMILY }, status: 'PROCESSED', effectiveDate: { gte: BOOKS_OPEN } },
      orderBy: { effectiveDate: 'asc' },
    });
    return actions.map((a) => {
      const exDate = tradeDay(a.exDate ?? a.effectiveDate, a.market);
      return { id: a.id, symbol: a.symbol, label: actionLabel(a), ratioLabel: ratioLabel(a), actionType: a.actionType, exDate, included: dto.asOf ? dto.asOf.slice(0, 10) >= exDate : null };
    });
  }

  /** Applied actions this client is entitled to and does not have. */
  async catchUp(clientId: string, actor: Actor) {
    const client = await this.clientFor(clientId, actor);
    const symbols = (await this.prisma.transaction.findMany({ where: { clientId, ticker: { not: null } }, select: { ticker: true }, distinct: ['ticker'] })).map((t) => t.ticker!);
    const [actions, lines] = await Promise.all([
      this.prisma.corporateAction.findMany({ where: { symbol: { in: symbols }, status: 'PROCESSED', effectiveDate: { gte: BOOKS_OPEN } }, orderBy: { effectiveDate: 'asc' } }),
      this.prisma.corporateActionLedger.findMany({ where: { clientId, status: 'APPLIED' }, select: { corporateActionId: true } }),
    ]);
    const has = new Set(lines.map((l) => l.corporateActionId));
    const missing = actions.filter((a) => !has.has(a.id));
    const found: Array<ReturnType<typeof describe> & { impact: unknown }> = [];
    // A few at a time: each preview is several reads.
    for (let i = 0; i < missing.length; i += 4) {
      const group = missing.slice(i, i + 4);
      const previews = await Promise.all(group.map((a) => this.engine.preview(a.id, actor, { clientIds: [clientId] }).catch((): CorporateActionPreview | null => null)));
      group.forEach((a, k) => {
        const impact = previews[k]?.clients.find((c) => c.clientId === clientId);
        if (impact && impact.status !== 'SKIPPED') found.push({ ...describe(a), impact });
      });
    }
    return { clientId, clientName: client.name, actions: found };
  }

  /** Oldest first, because a dividend after a split is paid on the split shares. */
  async applyCatchUp(dto: CatchUpDto, actor: Actor, request?: RequestContext) {
    await this.clientFor(dto.clientId, actor);
    const actions = await this.prisma.corporateAction.findMany({ where: { id: { in: dto.actionIds }, status: 'PROCESSED' }, orderBy: { effectiveDate: 'asc' } });
    const results: Array<{ id: string; label: string; applied: boolean; error: string | null }> = [];
    for (const a of actions) {
      try {
        const run = await this.engine.process(a.id, actor, request, { clientIds: [dto.clientId] });
        results.push({ id: a.id, label: actionLabel(a), applied: run.transactionsCreated > 0, error: null });
      } catch (error) {
        results.push({ id: a.id, label: actionLabel(a), applied: false, error: (error as Error).message });
      }
    }
    return { results };
  }

  /* ── Internals ─────────────────────────────────────────────────────────── */

  private async clientFor(id: string, actor: Actor) {
    const client = await this.prisma.client.findUnique({ where: { id }, select: { id: true, name: true, ownerId: true, market: true, assignedUserIds: true } });
    assertCanAccessClient(actor, client);
    return client!;
  }

  private async holders(symbols: string[]) {
    const rows = await this.prisma.holding.findMany({ where: { ticker: { in: [...new Set(symbols)] }, quantity: { gt: 0 } }, select: { ticker: true, clientId: true, quantity: true, company: true } });
    const out = new Map<string, { clients: number; shares: number; company: string }>();
    for (const symbol of new Set(rows.map((r) => r.ticker))) {
      const own = rows.filter((r) => r.ticker === symbol);
      out.set(symbol, { clients: new Set(own.map((r) => r.clientId)).size, shares: toNumber(sumOf(own.map((r) => r.quantity))), company: own[0].company });
    }
    return out;
  }

  private toAction(dto: ManualEventDto): NormalizedCorporateAction {
    const at = (value: string | null | undefined) => (value ? new Date(`${value}T00:00:00.000Z`) : null);
    const cash = CASH_TYPES.has(dto.actionType);
    const reverse = dto.actionType === 'STOCK_SPLIT' && dto.oldRatio && dto.newRatio && dto.newRatio < dto.oldRatio;
    return {
      symbol: normalizeSymbol(dto.symbol, dto.market),
      company: dto.company?.trim() || null,
      market: dto.market,
      actionType: reverse ? 'REVERSE_SPLIT' : dto.actionType,
      exDate: at(dto.exDate),
      recordDate: at(dto.recordDate) ?? (dto.actionType === 'DEMERGER' ? at(dto.exDate) : null),
      paymentDate: at(dto.paymentDate),
      effectiveDate: (cash ? at(dto.paymentDate) : null) ?? at(dto.exDate)!,
      oldRatio: dto.oldRatio ?? null,
      newRatio: dto.newRatio ?? null,
      cashAmount: dto.cashAmount ?? null,
      currency: dto.currency?.toUpperCase() || (dto.cashAmount ? (dto.market === 'INDIA' ? 'INR' : 'USD') : null),
      newSymbol: dto.newSymbol?.trim() ? normalizeSymbol(dto.newSymbol, dto.market) : null,
      newCompany: dto.newCompany?.trim() || null,
      details: dto.actionType === 'DEMERGER' ? { ...demergerTerms(dto) } : defined(dto.details ?? {}),
      source: 'manual',
      tier: dto.tier,
      sourceUrl: dto.sourceUrl ?? null,
    };
  }
}

/* ── Helpers ─────────────────────────────────────────────────────────────── */

const STATUS_WORDS: Partial<Record<CorporateAction['status'], string>> = { PROCESSED: 'applied', REJECTED: 'rejected', CANCELLED: 'undone' };

const defined = (o: object): Record<string, unknown> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** The parent keeps whatever cost the new company does not take. */
const parentShare = (resultingCostPct: number) => toNumber(dec(100).minus(resultingCostPct));

function demergerTerms(dto: ManualEventDto) {
  const { entitlementRatio, resultingCostPct } = dto.details ?? {};
  if (!dto.newSymbol?.trim() || !entitlementRatio || resultingCostPct === undefined) {
    throw new BadRequestException('A demerger needs the new company’s symbol, the shares received per share held, and the percent of cost that moves to it.');
  }
  return { entitlementRatio, resultingCostPct, parentCostPct: parentShare(resultingCostPct) };
}

function cleanEdits(dto: EditsDto, action: CorporateAction): ActionEdits {
  const { exDate, recordDate, paymentDate, oldRatio, newRatio, cashAmount, currency, newSymbol, newCompany, details } = dto;
  const edits = defined({ exDate, recordDate, paymentDate, oldRatio, newRatio, cashAmount, currency: currency?.toUpperCase(), newSymbol, newCompany }) as ActionEdits;
  const terms = defined(details ?? {});
  if (action.actionType === 'DEMERGER') {
    if (typeof terms.resultingCostPct === 'number') terms.parentCostPct = parentShare(terms.resultingCostPct);
    // Holders are counted on the eve of the record date, which is the ex-date here.
    if (exDate) edits.recordDate = exDate;
  }
  if (Object.keys(terms).length > 0) edits.details = terms;
  return edits;
}

function options(dto: ApplyDto) {
  const numbers = (o: Record<string, number> | undefined, max: number, what: string) => {
    for (const value of Object.values(o ?? {})) {
      if (typeof value !== 'number' || !(value >= 0 && value <= max)) throw new BadRequestException(`${what} is not valid.`);
    }
    return o;
  };
  return { clientIds: dto.clientIds, withholdingPct: numbers(dto.withholdingPct, 100, 'A withholding rate'), elections: numbers(dto.elections, 1e12, 'A number of shares') };
}

function ratioLabel(a: CorporateAction): string | null {
  return a.oldRatio && a.newRatio ? formatRatioLabel(a.oldRatio, a.newRatio) : null;
}

function describe(a: CorporateAction) {
  const sources = (Array.isArray(a.sources) ? a.sources : []) as unknown as SourceReference[];
  const details = (a.details ?? {}) as Record<string, unknown>;
  // Once a person has checked the figures there is nothing left to look at.
  const reason = verifiedByPerson(a) && !a.hasConflict ? null : reviewReason(a);
  const confidence: ConfidenceLabel = reason || a.confidenceScore < DIVIDEND_MINIMUM_CONFIDENCE ? 'needs_review' : a.confidenceScore >= 90 ? 'high' : 'medium';
  return {
    id: a.id,
    symbol: a.symbol,
    company: a.company,
    market: a.market ?? marketForSymbol(a.symbol),
    actionType: a.actionType,
    status: a.status,
    label: actionLabel(a),
    exDate: day(a.exDate ?? a.effectiveDate),
    recordDate: day(a.recordDate),
    paymentDate: day(a.paymentDate),
    effectiveDate: day(a.effectiveDate),
    oldRatio: a.oldRatio,
    newRatio: a.newRatio,
    ratioLabel: ratioLabel(a),
    /** A bonus adds shares; a split replaces them. */
    additive: ADDITIVE_RATIO_TYPES.has(a.actionType),
    cashAmount: a.cashAmount,
    currency: a.currency,
    newSymbol: a.newSymbol,
    newCompany: a.newCompany,
    details,
    purpose: typeof details.rawPurpose === 'string' ? details.rawPurpose : null,
    sources: sources.length > 0 ? sources.map((s) => ({ source: s.source, tier: s.tier, url: s.url ?? null, figures: s.payload ?? {} })) : [{ source: a.source, tier: null as string | null, url: a.sourceUrl, figures: {} }],
    sourceUrl: a.sourceUrl,
    conflicts: Array.isArray(a.conflicts) ? a.conflicts : [],
    hasConflict: a.hasConflict,
    confidence,
    confidenceScore: a.confidenceScore,
    reviewReason: reason,
    problems: (Array.isArray(a.validationErrors) ? (a.validationErrors as Array<{ severity?: string; message?: string }>) : []).filter((f) => f.severity === 'ERROR').map((f) => f.message ?? ''),
    notes: a.notes,
  };
}

/** What the daily run will do with a waiting action, in the words the queue shows. */
function whatHappensNext(a: CorporateAction, splits: CorporateAction[]): string {
  if (a.status === 'FAILED') return 'Could not be applied';
  const due = tradeDay(a.effectiveDate, a.market);
  const ahead = due > today(a.market);
  const verdict = autoBookVerdict(a, splits);
  if (verdict.book === false) return ahead ? `Apply by hand from ${due}` : 'Apply by hand';
  if (verdict.book === true) return ahead ? `Books itself on ${due}` : 'Books itself on the next daily run';
  return ahead ? `Books itself if the price confirms it on ${due}` : 'Waiting for the price to confirm it, or apply by hand';
}
