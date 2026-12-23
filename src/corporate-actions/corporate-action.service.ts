/**
 * The Corporate Action Engine's orchestration layer.
 *
 * Owns the lifecycle (detect -> validate -> approve -> process -> reconcile),
 * the atomic write path, and the queries behind the Review Center. The
 * arithmetic lives in ratio.ts and the processors; the provider adapters own
 * fetching; this owns SEQUENCE and SAFETY.
 *
 * ── The four guarantees this file is responsible for ────────────────────────
 *
 * 1. ATOMICITY (PART 36/49). All ten clients or none. Every write goes through
 *    one interactive Prisma transaction, and a processor cannot reach the
 *    database except through the transaction client it is handed.
 *
 * 2. IDEMPOTENCY (PART 37). Processing twice must not double-adjust. Enforced
 *    by `@@unique([corporateActionId, clientId])` on the ledger — the DATABASE
 *    rejects the second write, so two concurrent runs cannot both succeed the
 *    way they could past a read-then-write guard.
 *
 * 3. HISTORY (PART 24/25/50). Nothing here updates a Transaction row, a
 *    PortfolioValuation, or a HoldingSnapshot. Ever. It appends new
 *    transactions and updates current holdings, which is what makes a report
 *    dated before an action still show the pre-action book.
 *
 * 4. PROVENANCE (PART 5/47). No action is created without a source, and merged
 *    reports accumulate sources rather than overwriting them.
 */
import { restateNativeCost } from '../holdings/native-trade';
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  CorporateAction,
  CorporateActionStatus,
  CorporateActionType,
  Prisma,
} from '@prisma/client';
import { PrismaService } from '../common/prisma/prisma.service';
import { Actor, clientWhere, isFirmWide, relatedClientWhere } from '../common/ownership-scope';
import { Market, marketForSymbol, normalizeSymbol } from '../common/market-scope';
import { CorporateActionAuditService, RequestContext } from './audit.service';
import { recordAppliedBatch } from './applied-batch';
import {
  CASH_TYPES,
  calculateConfidence,
  dayGap,
  detectConflicts,
  eventWindowDays,
  findSameEvent,
  fingerprintOf,
  isRepeat,
  mergeSources,
  RATIO_FAMILY,
  sameDayRange,
  tierForScore,
  toSourceReference,
  typesThatMatch,
} from './corporate-action.dedupe';
import {
  ClientImpact,
  CorporateActionPreview,
  NormalizedCorporateAction,
  ProcessingResult,
  SourceReference,
  ValidationOutcome,
} from './corporate-action.types';
import { CorporateActionValidator } from './corporate-action.validator';
import { formatRatioLabel, normalize, shareMultiplier } from './ratio';
import { Eligibility, SplitEvent, settle, sharesHeldOnEve, tradeDay } from './dividend-entitlement';
import { demergerTermsOf, parentLotsOnEve, parentSymbolAfter } from './demerger';
import { transferLots } from './lot-transfer';
import { recordedDividend } from './recorded-dividend';
import { POSITION_MOVING_TYPES, replayLots as replayPosition } from '../holdings/ledger-replay';
import {
  isBulkImportClient,
  isImportArtifact,
  JUN30_REBASE_DATE,
  shareDelta,
} from '../analytics/calculators/flows';
import {
  AffectedHolding,
  PlannedClientChange,
  ProcessorSettings,
  TxClient,
} from './processors/processor.interface';
import { ProcessorRegistry } from './processors/processor.registry';
import { ReconciliationService } from './reconciliation.service';

/**
 * Ceiling on how long a processing transaction may hold open.
 *
 * MongoDB aborts long-running transactions server-side (60s by default), and a
 * client-side timeout that outlives the server's produces a confusing
 * "transaction already aborted" rather than a clean failure.
 */
const TRANSACTION_TIMEOUT_MS = 55_000;
const TRANSACTION_MAX_WAIT_MS = 10_000;

/** Statuses from which processing may legitimately begin. */
const PROCESSABLE: ReadonlySet<CorporateActionStatus> = new Set<CorporateActionStatus>([
  'APPROVED',
  // PART 36: "after fixing the error, re-run entire corporate action."
  'FAILED',
]);

/**
 * Actions that pay cash per share held on the ex-date. Their holders are
 * worked out from the ledger, not just from today's Holding rows; see
 * `withEntitlements`.
 */
const CASH_ENTITLEMENT_TYPES: ReadonlySet<CorporateActionType> = new Set<CorporateActionType>([
  'DIVIDEND',
  'SPECIAL_DIVIDEND',
  'CASH_DISTRIBUTION',
  'RETURN_OF_CAPITAL',
  // No cash is owed on these, but who may take part is settled the same way.
  'RIGHTS_ISSUE',
  'BUYBACK',
]);

/** Actions that move a position's lots to another symbol. See lot-transfer.ts. */
const LOT_MOVES: ReadonlySet<CorporateActionType> = new Set<CorporateActionType>(['TICKER_CHANGE', 'MERGER', 'ACQUISITION']);

/** Choices made when an action is applied. Leaving everything out applies it to every holder. */
export interface ApplyOptions {
  clientIds?: string[];
  /** Tax withheld from a dividend, percent, by client id. Defaults to the client's own setting. */
  withholdingPct?: Record<string, number>;
  /** Shares taken up in a rights issue, or accepted in a buyback, by client id. */
  elections?: Record<string, number>;
  /** The daily run: leaves out any client a person should look at first. */
  unattended?: boolean;
}

/** What a reviewer may correct. Dates are 'YYYY-MM-DD'; null clears a field. */
export interface ActionEdits {
  exDate?: string;
  recordDate?: string | null;
  paymentDate?: string | null;
  oldRatio?: number;
  newRatio?: number;
  cashAmount?: number;
  currency?: string;
  newSymbol?: string;
  newCompany?: string | null;
  details?: Record<string, unknown>;
}

/** The fields of an action that decide who holds it and what they are owed. */
export type EntitlementSubject = Pick<
  CorporateAction,
  'symbol' | 'actionType' | 'exDate' | 'recordDate' | 'market' | 'company'
> &
  Partial<
    Pick<
      CorporateAction,
      'id' | 'newSymbol' | 'newCompany' | 'effectiveDate' | 'details' | 'oldRatio' | 'newRatio' | 'cashAmount' | 'paymentDate'
    >
  >;

/**
 * Statuses a merged report never changes. PROCESSED is booked; PROCESSING
 * belongs to a run in flight; REJECTED and CANCELLED were judged not real.
 */
const CLOSED_TO_MERGE: ReadonlySet<CorporateActionStatus> = new Set<CorporateActionStatus>([
  'PROCESSED',
  'PROCESSING',
  'REJECTED',
  'CANCELLED',
]);

/** How far a hand-keyed split row may sit from the ex-date and still be that split's row. */
const SPLIT_ROW_MATCH_DAYS = 10;

/**
 * Whether a split row keyed by hand belongs to another action of the same
 * ex-date. A row for both together (2-for-1 with a 1:1 bonus, entered as 4×)
 * belongs to each of them.
 */
function fitsAnotherBetter(rowMultiplier: number, own: number | null, others: CorporateAction[]): boolean {
  if (others.length === 0 || !own || !(rowMultiplier > 0)) return false;
  const off = (m: number | null) => (m && m > 0 ? Math.abs(Math.log(rowMultiplier / m)) : Infinity);
  const theirs = others.map((a) => shareMultiplier(a.actionType, a.oldRatio, a.newRatio));
  const together = theirs.reduce((p: number, m) => p * (m ?? 1), own);
  return Math.min(...theirs.map(off)) < Math.min(off(own), off(together));
}

function daysBetweenKeys(a: string, b: string): number {
  return Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);
}

@Injectable()
export class CorporateActionService {
  private readonly logger = new Logger(CorporateActionService.name);

  constructor(
    private prisma: PrismaService,
    private validator: CorporateActionValidator,
    private registry: ProcessorRegistry,
    private reconciliation: ReconciliationService,
    private audit: CorporateActionAuditService,
  ) {}

  // ══ Ingestion ═════════════════════════════════════════════════════════════

  /**
   * Stores one normalised action, merging it into an existing row when the
   * same event has already been reported (PART 7).
   *
   * Returns the stored row and whether it was newly created, so a caller
   * (the scheduler) can report "3 new, 12 merged" rather than a bare count.
   */
  async ingest(
    incoming: NormalizedCorporateAction,
    actor?: Actor | null,
  ): Promise<{ action: CorporateAction; created: boolean; merged: boolean; changed: boolean }> {
    const normalized = withCanonicalSymbol(incoming);
    const symbol = normalized.symbol;

    const fingerprint = fingerprintOf(normalized);
    const reference = toSourceReference(normalized);

    const existing = await this.findExisting(normalized);

    if (existing) {
      return { ...(await this.mergeInto(existing, normalized, reference, actor)), created: false, merged: true };
    }

    const market = normalized.market ?? marketForSymbol(symbol);
    const securityId = await this.resolveSecurityId(symbol);

    const conflicts = detectConflicts([reference]);
    const confidence = calculateConfidence({
      sources: [reference],
      actionType: normalized.actionType,
      oldRatio: normalized.oldRatio,
      newRatio: normalized.newRatio,
      cashAmount: normalized.cashAmount,
      recordDate: normalized.recordDate ?? null,
      effectiveDate: normalized.effectiveDate,
      conflicts,
    });

    const action = await this.prisma.corporateAction.create({
      data: {
        securityId,
        symbol,
        company: normalized.company ?? null,
        market,
        actionType: normalized.actionType,
        announcementDate: normalized.announcementDate ?? null,
        declarationDate: normalized.declarationDate ?? null,
        recordDate: normalized.recordDate ?? null,
        exDate: normalized.exDate ?? null,
        effectiveDate: normalized.effectiveDate,
        paymentDate: normalized.paymentDate ?? null,
        oldRatio: normalized.oldRatio ?? null,
        newRatio: normalized.newRatio ?? null,
        cashAmount: normalized.cashAmount ?? null,
        currency: normalized.currency ?? null,
        newSymbol: normalized.newSymbol ?? null,
        newCompany: normalized.newCompany ?? null,
        details: (normalized.details ?? undefined) as Prisma.InputJsonValue | undefined,
        source: normalized.source,
        sourceUrl: normalized.sourceUrl ?? null,
        sourceReference: normalized.sourceReference ?? null,
        sources: [reference] as unknown as Prisma.InputJsonValue,
        fingerprint,
        confidenceScore: confidence,
        status: 'DETECTED',
        createdBy: actor?.id ?? null,
      },
    });

    await this.audit.record({
      corporateActionId: action.id,
      action: 'DETECTED',
      actor,
      after: { symbol, actionType: action.actionType, source: action.source, confidence },
      source: normalized.source,
    });

    return { action, created: true, merged: false, changed: true };
  }

  /** Stores a batch of reports, validating each one that is new or says something new. */
  async ingestAll(reports: readonly NormalizedCorporateAction[], actor?: Actor | null) {
    const result = { created: 0, merged: 0, validated: 0, conflicts: 0, errors: [] as string[], ids: [] as string[] };
    for (const incoming of reports) {
      try {
        const { action, created, changed } = await this.ingest(incoming, actor);
        result.ids.push(action.id);
        if (created) result.created++;
        else if (changed) result.merged++;
        if (action.hasConflict) result.conflicts++;
        if (changed && (await this.validate(action.id, actor)).valid) result.validated++;
      } catch (error) {
        const message = `${incoming.symbol} ${incoming.actionType}: ${(error as Error).message}`;
        result.errors.push(message);
        this.logger.warn(`Ingest failed for ${message}`);
      }
    }
    return result;
  }

  /**
   * What `ingest` would do with this report, without writing anything: the
   * stored action it would merge into, or null if it would create one. Backs
   * the sweep's dry run.
   */
  async previewIngest(incoming: NormalizedCorporateAction): Promise<CorporateAction | null> {
    return this.findExisting(withCanonicalSymbol(incoming));
  }

  /**
   * The stored action a report describes, if any. Matches on the fingerprint
   * first, then on symbol, kind and ex-date to within a day (findSameEvent).
   * Without the second match, FMP's report of a dividend (dated by pay date)
   * and Yahoo's (dated by ex-date) became two actions and would have been paid
   * twice. Rejected and cancelled actions are matched too, so a report that
   * arrives again cannot bring back what a person turned down.
   */
  private async findExisting(normalized: NormalizedCorporateAction): Promise<CorporateAction | null> {
    const byFingerprint = await this.prisma.corporateAction.findUnique({
      where: { fingerprint: fingerprintOf(normalized) },
    });
    if (byFingerprint) return byFingerprint;

    const near = nearbyDays(normalized.exDate ?? normalized.effectiveDate, eventWindowDays(normalized.actionType));
    const candidates = await this.prisma.corporateAction.findMany({
      where: {
        symbol: normalized.symbol,
        actionType: { in: typesThatMatch(normalized.actionType) },
        OR: [{ exDate: near }, { effectiveDate: near }],
      },
      orderBy: { createdAt: 'asc' },
    });
    return findSameEvent(candidates, normalized);
  }

  /**
   * Folds a second report of the same event into the existing row (PART 7/32).
   *
   *  - A HIGHER-priority source overwrites the stored figures: an exchange
   *    notice arriving after an API guess corrects it.
   *  - A LOWER-priority source only fills in what is missing. If it disagrees,
   *    it raises a conflict.
   *  - Once a person has checked the figures, no feed changes them, reopens the
   *    action or flags it. Its report is kept on the row for them to see.
   *  - An action that is booked or closed keeps its figures and its status.
   *
   * `changed` is false when the source has only repeated itself. The daily run
   * sees almost every action again, and that must not fill the audit trail.
   */
  private async mergeInto(
    existing: CorporateAction,
    incoming: NormalizedCorporateAction,
    reference: SourceReference,
    actor?: Actor | null,
  ): Promise<{ action: CorporateAction; changed: boolean }> {
    // A row written outside ingest() may have no sources recorded. Seed one
    // from the row itself, or the first merge would replace its provenance with
    // the newcomer's. The APH split written by its repair script had a score of
    // 100 and became "yahoo, 75".
    const recorded = readSources(existing.sources);
    const priorSources = recorded.length > 0 ? recorded : [rowAsSource(existing)];
    if (isRepeat(priorSources, reference)) return { action: existing, changed: false };

    const sources = mergeSources(priorSources, reference);
    const conflicts = detectConflicts(sources);
    const alreadyApplied = existing.status === 'PROCESSED';
    const verified = verifiedByPerson(existing);
    const open = !CLOSED_TO_MERGE.has(existing.status) && !verified;
    const incomingIsPrimary = sources[0]?.source === reference.source;

    const data: Prisma.CorporateActionUpdateInput = {
      sources: sources as unknown as Prisma.InputJsonValue,
      conflicts: conflicts as unknown as Prisma.InputJsonValue,
      hasConflict: conflicts.length > 0 && !verified,
    };

    if (open) {
      const pick = <T>(next: T | null | undefined, stored: T | null): T | null =>
        incomingIsPrimary ? next ?? stored : stored ?? next ?? null;
      const cash = CASH_TYPES.has(existing.actionType);
      Object.assign(data, {
        company: pick(incoming.company, existing.company),
        announcementDate: pick(incoming.announcementDate, existing.announcementDate),
        declarationDate: pick(incoming.declarationDate, existing.declarationDate),
        recordDate: pick(incoming.recordDate, existing.recordDate),
        exDate: pick(incoming.exDate, existing.exDate),
        paymentDate: pick(incoming.paymentDate, existing.paymentDate),
        cashAmount: pick(incoming.cashAmount, existing.cashAmount),
        currency: pick(incoming.currency, existing.currency),
        newSymbol: pick(incoming.newSymbol, existing.newSymbol),
        newCompany: pick(incoming.newCompany, existing.newCompany),
      });
      // The type and its ratio only mean anything together.
      if (incomingIsPrimary) {
        Object.assign(data, {
          source: reference.source,
          sourceUrl: reference.url ?? existing.sourceUrl,
          sourceReference: reference.reference ?? existing.sourceReference,
          actionType: incoming.actionType,
          oldRatio: incoming.oldRatio ?? existing.oldRatio,
          newRatio: incoming.newRatio ?? existing.newRatio,
        });
      }
      // A dividend takes effect when it is paid; anything else on its ex-date.
      if (cash && data.paymentDate) data.effectiveDate = data.paymentDate as Date;
      else if (!cash && incomingIsPrimary) data.effectiveDate = incoming.effectiveDate;
      if (incoming.details) {
        const stored = (existing.details ?? {}) as Record<string, unknown>;
        data.details = (incomingIsPrimary ? { ...stored, ...incoming.details } : { ...incoming.details, ...stored }) as Prisma.InputJsonValue;
      }
    }

    const now = { ...existing, ...(data as Partial<CorporateAction>) };
    const confidence = calculateConfidence({
      sources,
      actionType: now.actionType,
      oldRatio: now.oldRatio,
      newRatio: now.newRatio,
      cashAmount: now.cashAmount,
      recordDate: now.recordDate,
      effectiveDate: now.effectiveDate,
      conflicts: verified ? [] : conflicts,
    });
    // A booked or checked action keeps the score it had. A later source can
    // corroborate it, not demote it after the fact.
    data.confidenceScore = alreadyApplied || verified ? Math.max(existing.confidenceScore, confidence) : confidence;

    // Leaving a disputed action APPROVED would let the scheduler book figures a
    // source now contradicts.
    if (conflicts.length > 0 && open) data.status = 'PENDING_APPROVAL';

    const updated = await this.prisma.corporateAction.update({ where: { id: existing.id }, data });

    await this.audit.record({
      corporateActionId: existing.id,
      action: conflicts.length > 0 ? 'DATA_CONFLICT' : 'MERGED_SOURCE',
      actor,
      before: { source: existing.source, confidence: existing.confidenceScore },
      after: {
        source: updated.source,
        confidence: updated.confidenceScore,
        sources: sources.map((s) => s.source),
        conflicts: conflicts.map((c) => c.field),
      },
      source: reference.source,
      reason:
        conflicts.length > 0
          ? `Sources disagree on: ${conflicts.map((c) => c.field).join(', ')}`
          : `Merged report from ${reference.source}`,
    });

    return { action: updated, changed: true };
  }

  /**
   * InstrumentProfile.id for a symbol, or null.
   *
   * Null is the normal case for the Indian book (that table is populated by
   * the US workbook importer), which is exactly why CorporateAction.securityId
   * is a soft reference and `symbol` remains the join key that always works.
   */
  private async resolveSecurityId(symbol: string): Promise<string | null> {
    const profile = await this.prisma.instrumentProfile.findUnique({
      where: { symbol },
      select: { id: true },
    });
    return profile?.id ?? null;
  }

  // ══ Lifecycle ═════════════════════════════════════════════════════════════

  /** Runs validation and records the outcome (PART 6). */
  async validate(id: string, actor?: Actor | null): Promise<ValidationOutcome> {
    const action = await this.findOrThrow(id);
    const outcome = await this.validator.validate(action);
    // Rows rejected before 2026-12-24 may have been rejected by this very check,
    // on errors that a later report has since corrected. Those are judged again.
    const settled =
      ['CANCELLED', 'PROCESSING', 'PROCESSED'].includes(action.status) ||
      (action.status === 'REJECTED' && !rejectedByMachine(action));

    await this.prisma.corporateAction.update({
      where: { id },
      data: {
        validationErrors: outcome.findings as unknown as Prisma.InputJsonValue,
        validatedAt: new Date(),
        // Only an open action moves. A person's rejection stays, however often
        // the feeds report the action again, and so does anything booked. A
        // record that fails is held for correction rather than rejected, since
        // rejecting is a person's decision.
        ...(settled
          ? {}
          : {
              status: !outcome.valid ? 'PENDING_VALIDATION' : action.status === 'APPROVED' ? 'APPROVED' : 'PENDING_APPROVAL',
              rejectionReason: null,
            }),
      },
    });

    await this.audit.record({
      corporateActionId: id,
      action: outcome.valid ? 'VALIDATED' : 'VALIDATION_FAILED',
      actor,
      after: { findings: outcome.findings },
      reason: outcome.valid ? null : 'Validation produced blocking errors',
    });

    return outcome;
  }

  /**
   * Marks an action cleared for processing.
   *
   * ── What approval means in this system ──────────────────────────────────
   *
   * It is a DATA-QUALITY gate, not a permissions gate. A corporate action is a
   * fact about a security: if Amphenol split 2-for-1, every client holding
   * Amphenol is affected, and no manager gets to decide otherwise for their
   * own book. What a reviewer is confirming is that the RECORD is right — the
   * ratio parsed correctly, the source is real, the dates are coherent — not
   * that they consent to it applying to their clients.
   *
   * That is why approval is available to any authenticated staff user rather
   * than restricted to a Super Admin, and why processing always runs
   * firm-wide.
   */
  async approve(id: string, actor: Actor, request?: RequestContext): Promise<CorporateAction> {
    const action = await this.findOrThrow(id);

    if (action.status === 'PROCESSED' || action.status === 'PROCESSING') {
      throw new BadRequestException(
        `${action.symbol} ${action.actionType} has already been processed; it cannot be re-approved.`,
      );
    }

    // Approval does not bypass validation — it follows it. Approving is how a
    // person settles a disagreement between sources, so theirs clears it.
    const person = !isSystem(actor.id);
    const outcome = await this.validator.validate(person ? { ...action, hasConflict: false } : action);
    if (!outcome.valid) {
      const errors = outcome.findings.filter((f) => f.severity === 'ERROR');
      throw new BadRequestException(
        `Cannot approve ${action.symbol} ${action.actionType}: ` +
          errors.map((f) => f.message).join(' '),
      );
    }

    const updated = await this.prisma.corporateAction.update({
      where: { id },
      data: {
        status: 'APPROVED',
        hasConflict: false,
        approvedBy: actor.id,
        approvedAt: new Date(),
        rejectionReason: null,
        validationErrors: outcome.findings as unknown as Prisma.InputJsonValue,
        validatedAt: new Date(),
      },
    });

    await this.audit.record({
      corporateActionId: id,
      action: 'APPROVED',
      actor,
      before: { status: action.status },
      after: { status: 'APPROVED' },
      request,
    });

    return updated;
  }

  /**
   * Saves a reviewer's corrections. Their figures replace the feeds', settle
   * any conflict between them, and are not changed by a later sync.
   */
  async edit(id: string, edits: ActionEdits, actor: Actor, request?: RequestContext): Promise<CorporateAction> {
    const action = await this.findOrThrow(id);
    if (['PROCESSED', 'PROCESSING', 'CANCELLED'].includes(action.status)) {
      throw new BadRequestException(`${action.symbol} ${action.actionType} is ${action.status.toLowerCase()}. Undo it before changing its figures.`);
    }
    const changes = applyEdits(action, edits);
    const changed = (Object.keys(changes) as Array<keyof CorporateAction>).filter((k) => JSON.stringify(changes[k]) !== JSON.stringify(action[k]));
    if (changed.length === 0) return action;

    const data = Object.fromEntries(changed.map((k) => [k, changes[k]]));
    const updated = await this.prisma.corporateAction.update({
      where: { id },
      data: { ...data, hasConflict: false, approvedBy: actor.id, approvedAt: new Date(), status: 'PENDING_APPROVAL', rejectionReason: null } as Prisma.CorporateActionUpdateInput,
    });
    await this.audit.record({
      corporateActionId: id,
      action: 'EDITED',
      actor,
      before: Object.fromEntries(changed.map((k) => [k, action[k]])),
      after: data,
      request,
    });
    return updated;
  }

  async reject(
    id: string,
    reason: string,
    actor: Actor,
    request?: RequestContext,
  ): Promise<CorporateAction> {
    const action = await this.findOrThrow(id);

    if (action.status === 'PROCESSED' || action.status === 'PROCESSING') {
      throw new BadRequestException(
        `${action.symbol} ${action.actionType} has already been applied to client holdings and ` +
          'cannot be rejected. Undo it instead.',
      );
    }

    const updated = await this.prisma.corporateAction.update({
      where: { id },
      data: { status: 'REJECTED', rejectionReason: reason },
    });

    await this.audit.record({
      corporateActionId: id,
      action: 'REJECTED',
      actor,
      before: { status: action.status },
      after: { status: 'REJECTED' },
      reason,
      request,
    });

    return updated;
  }

  /** Puts a rejected or undone action back in the review queue. Nothing is applied. */
  async reopen(id: string, actor: Actor, request?: RequestContext): Promise<CorporateAction> {
    const action = await this.findOrThrow(id);
    if (action.status !== 'REJECTED' && action.status !== 'CANCELLED') {
      throw new BadRequestException(`${action.symbol} ${action.actionType} is already open.`);
    }
    const updated = await this.prisma.corporateAction.update({ where: { id }, data: { status: 'PENDING_APPROVAL', rejectionReason: null, notes: null } });
    await this.audit.record({ corporateActionId: id, action: 'REOPENED', actor, before: { status: action.status }, after: { status: 'PENDING_APPROVAL' }, request });
    return updated;
  }

  // ══ Preview (PART 39/40) ══════════════════════════════════════════════════

  /**
   * Computes what processing WOULD do, writing nothing.
   *
   * Runs the identical `plan()` the real processing run uses, so the preview
   * and the outcome cannot disagree — a preview computed by separate code is a
   * preview that eventually lies.
   *
   * The plan is firm-wide (an action applies to every holder), but what is
   * RETURNED is scoped to the actor: a manager sees their own clients' impacts,
   * totals and warnings only. The blocked-client warning names clients, so it
   * is computed over the scoped set too.
   */
  async preview(id: string, actor: Actor, options: ApplyOptions = {}, edits: ActionEdits = {}): Promise<CorporateActionPreview> {
    const stored = await this.findOrThrow(id);
    const action = { ...stored, ...applyEdits(stored, edits) } as CorporateAction;
    const settings = await this.settings();
    const lines = await this.prisma.corporateActionLedger.findMany({
      where: { corporateActionId: id },
      select: { clientId: true, status: true },
    });
    const applied = new Set(lines.filter((l) => l.status === 'APPLIED').map((l) => l.clientId));
    const undone = new Set(lines.filter((l) => l.status === 'REVERSED').map((l) => l.clientId));

    const warnings: string[] = [];

    if (!this.registry.supports(action.actionType)) {
      throw new BadRequestException(
        `No processor is registered for ${action.actionType}; it cannot be previewed or processed.`,
      );
    }

    // Clients who already have the action are left out: today's holding
    // includes it, so planning them again would show it applied twice.
    const holdings = (await this.affectedHoldings(action, undefined, options)).filter((h) => !applied.has(h.clientId));
    let changes: PlannedClientChange[] = [];
    if (holdings.length > 0) {
      try {
        changes = await this.registry.for(action.actionType).plan({
          action,
          holdings,
          settings,
          elections: options.elections,
          // A preview must not write, and handing it the real client would
          // make that a matter of discipline rather than of structure.
          tx: readOnlyTx(),
          runReference: `preview:${action.id}`,
        });
      } catch (error) {
        throw new BadRequestException(
          `Cannot compute preview for ${action.symbol} ${action.actionType}: ${(error as Error).message}`,
        );
      }
    } else if (applied.size === 0) {
      warnings.push(`No client currently holds ${action.symbol}; processing would affect nobody.`);
    }

    if (!isFirmWide(actor) && changes.length > 0) {
      const owned = await this.prisma.client.findMany({
        where: { id: { in: [...new Set(changes.map((c) => c.impact.clientId))] }, ...clientWhere(actor) },
        select: { id: true },
      });
      const visible = new Set(owned.map((c) => c.id));
      changes = changes.filter((c) => visible.has(c.impact.clientId));
    }
    const cautions = new Map(holdings.map((h) => [h.clientId, h.entitlement?.caution]));
    for (const { impact } of changes) {
      impact.caution = cautions.get(impact.clientId);
      impact.undone = undone.has(impact.clientId);
    }

    const blocked = blockedClients(changes);
    if (blocked) {
      warnings.push(`${blocked} Processing will fail until each is fixed.`);
    }

    if (action.hasConflict) {
      warnings.push('Sources disagree on this action. Check the figures before applying it.');
    }
    if (applied.size > 0) {
      warnings.push(`${applied.size} client(s) already have this action and are not listed.`);
    }

    const impacts = changes.map((c) => c.impact);

    const sharesBefore = normalize(impacts.reduce((s, i) => s + i.quantityBefore, 0));
    const sharesAfter = normalize(impacts.reduce((s, i) => s + i.quantityAfter, 0));
    const valueBefore = normalize(impacts.reduce((s, i) => s + i.marketValueBefore, 0));
    const valueAfter = normalize(impacts.reduce((s, i) => s + i.marketValueAfter, 0));
    const cashImpact = normalize(impacts.reduce((s, i) => s + i.cashImpact, 0));

    const costBefore = normalize(
      impacts.reduce((s, i) => s + i.quantityBefore * i.averageCostBefore, 0),
    );
    const costAfter = normalize(
      impacts.reduce((s, i) => s + i.quantityAfter * i.averageCostAfter, 0),
    );

    return {
      corporateActionId: action.id,
      symbol: action.symbol,
      company: action.company,
      actionType: action.actionType,
      ratioLabel:
        action.oldRatio !== null && action.newRatio !== null
          ? formatRatioLabel(action.oldRatio, action.newRatio)
          : null,
      appliedClients: applied.size,
      affectedClients: impacts.length,
      sharesBefore,
      sharesAfter,
      averageCostBefore: sharesBefore > 0 ? normalize(costBefore / sharesBefore) : null,
      averageCostAfter: sharesAfter > 0 ? normalize(costAfter / sharesAfter) : null,
      portfolioValueBefore: valueBefore,
      portfolioValueAfter: valueAfter,
      /**
       * For a ratio action this is zero by construction — quantity rose and
       * per-share price will fall by the same factor. It is displayed because
       * PART 39 asks the preview to PROVE the split creates no value, and a
       * number the reviewer can check is better than a claim they cannot.
       *
       * It may read non-zero on the morning of a split, before the market
       * refresh halves the quoted price. That is the stale price showing, not
       * a calculation error — see StockSplitProcessor's note on currentPrice.
       */
      portfolioValueImpact: normalize(valueAfter - valueBefore),
      cashImpact,
      // Cash actions move real money and DO affect performance; ratio actions
      // must not, and their zero here is the assertion of that.
      performanceImpact: cashImpact,
      clients: impacts,
      warnings,
    };
  }

  // ══ Processing (PART 35/36/37/49) ═════════════════════════════════════════

  /**
   * Applies a corporate action to every affected client, atomically.
   *
   * The whole run is one interactive transaction. On any failure — a bad
   * ratio, a missing holding, a reconciliation mismatch — the transaction
   * rolls back and NOTHING is applied, which is PART 36's requirement stated
   * as code rather than as intent.
   */
  async process(
    id: string,
    actor: Actor,
    request?: RequestContext,
    options: ApplyOptions = {},
  ): Promise<ProcessingResult> {
    const action = await this.findOrThrow(id);
    // A booked action can be applied to clients it has not reached, such as
    // one uploaded since. Nobody it already reached is touched again.
    const recheck = action.status === 'PROCESSED' && !!options.clientIds?.length;

    if (!PROCESSABLE.has(action.status) && !recheck) {
      throw new BadRequestException(
        `${action.symbol} ${action.actionType} is ${action.status}; only APPROVED or FAILED ` +
          'actions may be processed.',
      );
    }

    if (action.hasConflict) {
      throw new BadRequestException(
        `${action.symbol} ${action.actionType} has an unresolved source conflict and must not be ` +
          'processed automatically (PART 32).',
      );
    }

    const processor = this.registry.for(action.actionType);
    const settings = await this.settings();
    const runReference = `CA:${action.id}:${Date.now()}`;

    // Claimed only if nothing has changed since it was read. Of two runs
    // started together one stops here, and a ratio someone is correcting at
    // this moment is never booked at its old figure.
    const claimed = await this.prisma.corporateAction.updateMany({
      where: { id, status: action.status, updatedAt: action.updatedAt },
      data: { status: 'PROCESSING' },
    });
    if (claimed.count === 0) {
      throw new BadRequestException(`${action.symbol} ${action.actionType} was changed or applied by someone else just now. Reload and try again.`);
    }

    try {
      const result = await this.prisma.$transaction(
        async (tx) => {
          /**
           * Holdings are re-read INSIDE the transaction.
           *
           * The preview's copy is stale by definition — a trade could have
           * settled between preview and approval — and adjusting a position
           * from a figure read minutes ago would apply the split to a quantity
           * the client no longer holds.
           */
          const holdings = await this.affectedHoldings(action, tx, options);

          /**
           * Idempotency (PART 37). Clients already applied are excluded from
           * this run. The unique index is the real guarantee; this filter is
           * what turns "the second run crashes" into "the second run is a
           * clean no-op", which is the behaviour PART 37 actually describes.
           */
          const applied = await tx.corporateActionLedger.findMany({
            where: { corporateActionId: id, status: { in: ['APPLIED', 'REVERSED'] } },
            select: { clientId: true, status: true },
          });
          const alreadyApplied = new Set(applied.filter((l) => l.status === 'APPLIED').map((l) => l.clientId));
          // Undone by a person, so the daily run does not book it again. (An
          // amended demerger is re-applied over its reversed lines.)
          const undone = new Set(action.actionType === 'DEMERGER' ? [] : applied.filter((l) => l.status === 'REVERSED').map((l) => l.clientId));
          const open = holdings.filter((h) => !alreadyApplied.has(h.clientId));
          const leftOut = options.unattended ? open.filter((h) => h.entitlement?.caution && !undone.has(h.clientId)) : [];
          const pending = open.filter((h) => !leftOut.includes(h) && !(options.unattended && undone.has(h.clientId)));

          if (pending.length === 0) {
            return {
              changes: [] as PlannedClientChange[],
              transactionsCreated: 0,
              skipped: alreadyApplied.size,
              leftOut,
              reconciliation: {
                status: 'NOT_APPLICABLE' as const,
                expectedShares: 0,
                actualShares: 0,
                variance: 0,
                message:
                  alreadyApplied.size > 0
                    ? `All ${alreadyApplied.size} affected client(s) were already processed. No changes made.`
                    : `No client holds ${action.symbol}.`,
              },
            };
          }

          const changes = await processor.plan({
            action,
            holdings: pending,
            settings,
            elections: options.elections,
            tx,
            runReference,
          });

          // A blocked entitlement is a client whose ex-date share count the
          // ledger cannot support (an unrecorded split, more sold than held).
          // Paying everyone else and marking the action PROCESSED would leave
          // that client unpaid with no way to re-run, so the whole run fails
          // and stays re-runnable once the ledger is fixed.
          const blocked = blockedClients(changes);
          if (blocked) throw new Error(blocked);

          let transactionsCreated = 0;

          for (const change of changes) {
            // 1. The ledger row FIRST — its unique index is the idempotency
            //    guard, so it must be claimed before any holding is touched.
            //    If a concurrent run holds it, this write throws and the whole
            //    transaction rolls back rather than double-adjusting.
            const ledgerData = {
              portfolioId: change.impact.clientId,
              securityId: action.securityId,
              symbol: change.impact.symbol,
              quantityBefore: change.impact.quantityBefore,
              quantityAfter: change.impact.quantityAfter,
              averageCostBefore: change.impact.averageCostBefore,
              averageCostAfter: change.impact.averageCostAfter,
              marketValueBefore: change.impact.marketValueBefore,
              marketValueAfter: change.impact.marketValueAfter,
              cashImpact: change.impact.cashImpact,
              currency: change.impact.currency,
              fractionalShares: change.impact.fractionalShares,
              status: 'APPLIED' as const,
              errorMessage: null as string | null,
              transactionIds: [] as string[],
              processedAt: new Date(),
            };

            // A row REVERSED by a rollback is claimed back in place: the
            // (action, client) key is unique, and the ledger never deletes,
            // so a re-run after an amendment updates the same audit line.
            // The status condition on the update is the race guard: two runs
            // cannot both move one REVERSED row to APPLIED.
            const reversed = await tx.corporateActionLedger.findFirst({
              where: { corporateActionId: id, clientId: change.impact.clientId, status: 'REVERSED' },
              select: { id: true },
            });
            const ledgerRow = reversed
              ? await tx.corporateActionLedger.update({
                  where: { id: reversed.id, status: 'REVERSED' },
                  data: ledgerData,
                })
              : await tx.corporateActionLedger.create({
                  data: { corporateActionId: id, clientId: change.impact.clientId, ...ledgerData },
                });

            // 2. Transaction rows — appended, never editing existing history.
            const createdIds: string[] = [];
            for (const planned of change.transactions) {
              const row = await tx.transaction.create({
                data: {
                  clientId: planned.clientId,
                  ticker: planned.ticker,
                  type: planned.type,
                  quantity: planned.quantity,
                  price: planned.price,
                  amount: planned.amount,
                  date: planned.date,
                  description: planned.description,
                  reference: planned.reference,
                  // Every engine-written row carries its action, so a rollback
                  // can find exactly what one action wrote and nothing else.
                  corporateActionId: id,
                  costBasis: planned.costBasis ?? null,
                  costFactor: planned.costFactor ?? null,
                  acquisitionDate: planned.acquisitionDate ?? null,
                },
                select: { id: true },
              });
              createdIds.push(row.id);
              transactionsCreated++;
            }

            // 3. The CURRENT holding. Historical snapshots are untouched.
            const { holdingUpdate: update, newHolding } = change;
            const heldBefore = await this.touchedHoldings(tx, change);
            if (update) {
              const held = heldBefore.find((h) => h.id === update.holdingId);
              await tx.holding.update({
                where: { id: update.holdingId },
                data: {
                  quantity: update.quantity,
                  averageCost: update.averageCost,
                  ...restateNativeCost(held, update.averageCost),
                  marketValue: update.marketValue,
                  unrealizedPnL: normalize(update.marketValue - update.quantity * update.averageCost),
                  ...(update.realizedPnL ? { realizedPnL: normalize((held?.realizedPnL ?? 0) + update.realizedPnL) } : {}),
                  ...(update.ticker ? { ticker: update.ticker } : {}),
                  ...(update.company ? { company: update.company } : {}),
                  ...(update.exchange ? { exchange: update.exchange } : {}),
                },
              });
            }

            // 4. A position in a new security (spin-off, merger).
            if (newHolding) {
              await this.upsertNewHolding(tx, newHolding);
            }

            // 5. What undo will need: each row as it was and as it is now.
            const importBatchId =
              createdIds.length > 0 || update || newHolding
                ? await recordAppliedBatch(tx, {
                    action,
                    clientId: change.impact.clientId,
                    userId: actor.id,
                    before: heldBefore,
                    after: await this.touchedHoldings(tx, change),
                    transactionIds: createdIds,
                  })
                : null;
            await tx.corporateActionLedger.update({
              where: { id: ledgerRow.id },
              data: { transactionIds: createdIds, importBatchId },
            });
          }

          // 6. Reconciliation BEFORE commit (PART 38). A failure here rolls
          //    the whole run back rather than reporting a corruption that has
          //    already landed.
          const reconciliation = await this.reconciliation.verify(tx, changes, {
            symbol: action.symbol,
            expectNewSymbol: action.newSymbol,
          });

          if (action.actionType === 'DEMERGER' && reconciliation.status !== 'RECONCILIATION_FAILED') {
            const problem = await verifyDemergerHoldings(tx, action, changes);
            if (problem) throw new Error(`Reconciliation failed: ${problem}`);
          }

          if (reconciliation.status === 'RECONCILIATION_FAILED') {
            throw new Error(`Reconciliation failed: ${reconciliation.message}`);
          }

          return {
            changes,
            transactionsCreated,
            skipped: alreadyApplied.size,
            leftOut,
            reconciliation,
          };
        },
        { timeout: TRANSACTION_TIMEOUT_MS, maxWait: TRANSACTION_MAX_WAIT_MS },
      );

      const totalBefore = normalize(
        result.changes.reduce((s, c) => s + c.impact.quantityBefore, 0),
      );
      const totalAfter = normalize(
        result.changes.reduce((s, c) => s + c.impact.quantityAfter, 0),
      );
      const totalCash = normalize(result.changes.reduce((s, c) => s + c.impact.cashImpact, 0));

      await this.prisma.corporateAction.update({
        where: { id },
        data: {
          status: 'PROCESSED',
          processingDate: recheck ? action.processingDate : new Date(),
          ...(result.leftOut.length > 0
            ? { notes: `Not applied to ${result.leftOut.map((h) => `${h.clientName} (${h.entitlement!.caution})`).join('; ')}`.slice(0, 2000) }
            : {}),
        },
      });

      await this.audit.record({
        corporateActionId: id,
        action: 'PROCESSED',
        actor,
        before: { status: action.status, totalShares: totalBefore },
        after: {
          status: 'PROCESSED',
          totalShares: totalAfter,
          clients: result.changes.length,
          skipped: result.skipped,
          transactions: result.transactionsCreated,
          reconciliation: result.reconciliation.status,
        },
        source: action.source,
        request,
      });

      this.logger.log(
        `Processed ${action.symbol} ${action.actionType}: ${result.changes.length} client(s), ` +
          `${result.transactionsCreated} transaction(s), ${result.reconciliation.status}`,
      );

      return {
        corporateActionId: id,
        clientsProcessed: result.changes.length,
        transactionsCreated: result.transactionsCreated,
        totalSharesBefore: totalBefore,
        totalSharesAfter: totalAfter,
        totalCashImpact: totalCash,
        reconciliation: result.reconciliation,
      };
    } catch (error) {
      const message = (error as Error).message;

      /**
       * The transaction has already rolled back by the time we get here, so
       * no client was partially processed. This write is on a fresh
       * connection and records the failure for the desk.
       */
      await this.prisma.corporateAction.update({
        where: { id },
        // A re-check that fails has changed nothing, so what was booked stands.
        data: { status: recheck ? 'PROCESSED' : 'FAILED', notes: message.slice(0, 2000) },
      });

      await this.audit.record({
        corporateActionId: id,
        action: 'FAILED',
        actor,
        before: { status: action.status },
        after: { status: recheck ? 'PROCESSED' : 'FAILED' },
        reason: message,
        request,
      });

      this.logger.error(
        `Processing ${action.symbol} ${action.actionType} failed and was rolled back: ${message}`,
      );

      throw new BadRequestException(
        `Processing failed and every change was rolled back — no client was partially ` +
          `processed. Cause: ${message}`,
      );
    }
  }

  /**
   * What processing WOULD do to every affected client, for an action that need
   * not be stored yet. Read-only: the same holdings read and the same
   * processor `process()` uses, with nothing written. Backs the demerger form's
   * preview, so the desk sees the per-client lots before executing.
   */
  async planDraft(action: CorporateAction): Promise<PlannedClientChange[]> {
    const holdings = await this.affectedHoldings(action);
    return this.registry.for(action.actionType).plan({
      action,
      holdings,
      settings: await this.settings(),
      // plan() never writes; the unwrapped client is safe for a dry run.
      tx: this.prisma as unknown as TxClient,
      runReference: `CA:${action.id}:preview`,
    });
  }

  /**
   * Reverses a processed demerger exactly: deletes the rows it wrote, puts
   * every touched Holding back to what the remaining ledger replays to, and
   * marks each client's ledger line REVERSED (kept, never deleted).
   *
   * Atomic, like process(). It refuses rather than guesses when anything has
   * been booked on top of the scheme since: a trade in the resulting company
   * or in the renamed parent would be orphaned by undoing the rows beneath it.
   *
   * Afterwards the action is CANCELLED (the scheduler never re-books it), or
   * PENDING_VALIDATION when the caller is about to amend and re-run it.
   */
  async rollback(
    id: string,
    actor: Actor,
    options: { reason?: string; nextStatus?: 'CANCELLED' | 'PENDING_VALIDATION'; request?: RequestContext } = {},
  ): Promise<{ clientsReversed: number; transactionsDeleted: number }> {
    const action = await this.findOrThrow(id);
    if (action.actionType !== 'DEMERGER') {
      throw new BadRequestException(
        `Rollback is implemented for demergers only; ${action.actionType} has no exact inverse here yet.`,
      );
    }
    if (action.status !== 'PROCESSED' && action.status !== 'FAILED') {
      throw new BadRequestException(`${action.symbol} DEMERGER is ${action.status}; nothing to roll back.`);
    }

    const terms = demergerTermsOf(action);
    const parentAfter = parentSymbolAfter(terms);
    const renamed = parentAfter !== terms.parentSymbol;
    const reason = options.reason?.trim() || 'Rolled back';

    const result = await this.prisma.$transaction(
      async (tx) => {
        const ledger = await tx.corporateActionLedger.findMany({
          where: { corporateActionId: id, status: 'APPLIED' },
        });

        let transactionsDeleted = 0;
        for (const line of ledger) {
          const clientId = line.clientId;
          const own = await tx.transaction.findMany({
            where: { clientId, corporateActionId: id },
            select: { id: true },
          });
          const ownIds = new Set([...own.map((r) => r.id), ...line.transactionIds]);

          // Anything else booked in the scheme's new symbols would lose the
          // rows it stands on.
          const newSymbols = renamed ? [parentAfter, terms.resultingSymbol] : [terms.resultingSymbol];
          const foreign = await tx.transaction.findMany({
            where: { clientId, ticker: { in: newSymbols }, id: { notIn: [...ownIds] } },
            select: { ticker: true, type: true, date: true },
          });
          if (foreign.length > 0) {
            throw new BadRequestException(
              `Cannot roll back for client ${clientId}: ${foreign.length} later row(s) are booked in ` +
                `${[...new Set(foreign.map((f) => f.ticker))].join(', ')}. Remove or re-key them first.`,
            );
          }

          const deleted = await tx.transaction.deleteMany({ where: { id: { in: [...ownIds] } } });
          transactionsDeleted += deleted.count;

          // The parent, back under its original symbol, sized by what its
          // remaining rows replay to.
          const parentRows = await tx.transaction.findMany({
            where: { clientId, ticker: terms.parentSymbol, type: { in: POSITION_MOVING_TYPES } },
            orderBy: { date: 'asc' },
          });
          const parent = replayPosition(parentRows);
          const holdingNow = await tx.holding.findFirst({ where: { clientId, ticker: parentAfter } });
          if (holdingNow) {
            const averageCost = parent.quantity > 0 ? normalize(parent.costBasis / parent.quantity) : 0;
            await tx.holding.update({
              where: { id: holdingNow.id },
              data: {
                quantity: parent.quantity,
                averageCost,
                ...restateNativeCost(holdingNow, averageCost),
                marketValue: normalize(parent.quantity * holdingNow.currentPrice),
                ...(renamed ? { ticker: terms.parentSymbol, company: action.company ?? holdingNow.company } : {}),
              },
            });
          }

          // The resulting company: nothing else is booked in it (checked
          // above), so the allotment was the whole position.
          await tx.holding.deleteMany({ where: { clientId, ticker: terms.resultingSymbol } });

          await tx.corporateActionLedger.update({
            where: { id: line.id },
            data: { status: 'REVERSED', errorMessage: reason, transactionIds: [], importBatchId: null },
          });
        }
        await tx.importBatch.updateMany({
          where: { corporateActionId: id, status: 'completed' },
          data: { status: 'rolled_back', rolledBackAt: new Date() },
        });

        await tx.corporateAction.update({
          where: { id },
          data: {
            status: options.nextStatus ?? 'CANCELLED',
            processingDate: null,
            notes: `${reason} (${new Date().toISOString().slice(0, 10)})`,
          },
        });

        return { clientsReversed: ledger.length, transactionsDeleted };
      },
      { timeout: TRANSACTION_TIMEOUT_MS, maxWait: TRANSACTION_MAX_WAIT_MS },
    );

    await this.audit.record({
      corporateActionId: id,
      action: 'ROLLED_BACK',
      actor,
      before: { status: action.status },
      after: { status: options.nextStatus ?? 'CANCELLED', ...result },
      reason,
      request: options.request,
    });

    this.logger.log(
      `Rolled back ${action.symbol} DEMERGER: ${result.clientsReversed} client(s), ` +
        `${result.transactionsDeleted} row(s) deleted`,
    );
    return result;
  }

  /**
   * Creates or adds to a position in a security the client did not previously
   * hold (spin-off, merger).
   *
   * An upsert rather than a create: a client may already hold the acquirer, in
   * which case the incoming shares merge into that position at a blended
   * average cost — the same treatment a second BUY would receive, because
   * economically that is what it is.
   */
  private async upsertNewHolding(
    tx: TxClient,
    plan: {
      clientId: string;
      ticker: string;
      company: string;
      quantity: number;
      averageCost: number;
      sector: string;
      industry: string;
      country: string;
      exchange: string;
    },
  ): Promise<void> {
    const existing = await tx.holding.findUnique({
      where: { clientId_ticker: { clientId: plan.clientId, ticker: plan.ticker } },
    });

    if (!existing) {
      await tx.holding.create({
        data: {
          clientId: plan.clientId,
          ticker: plan.ticker,
          company: plan.company,
          sector: plan.sector,
          industry: plan.industry,
          country: plan.country,
          exchange: plan.exchange,
          quantity: plan.quantity,
          averageCost: plan.averageCost,
          // No price is known for a security this book has never held. Left at
          // the cost basis so market value is not wildly wrong until the next
          // market refresh prices it properly — MarketService owns prices, and
          // this engine does not invent them.
          currentPrice: plan.averageCost,
          marketValue: normalize(plan.quantity * plan.averageCost),
        },
      });
      return;
    }

    const combinedQuantity = normalize(existing.quantity + plan.quantity);
    const combinedCost = normalize(
      existing.quantity * existing.averageCost + plan.quantity * plan.averageCost,
    );

    await tx.holding.update({
      where: { id: existing.id },
      data: {
        quantity: combinedQuantity,
        averageCost: combinedQuantity > 0 ? normalize(combinedCost / combinedQuantity) : 0,
        // The incoming shares have no native cost, so the blend has none either.
        ...(existing.averageCostNative != null ? { averageCostNative: null } : {}),
        marketValue: normalize(combinedQuantity * existing.currentPrice),
      },
    });
  }

  // ══ Queries ═══════════════════════════════════════════════════════════════

  /**
   * Each client's entitlement to a distribution that need not be stored yet,
   * worked out by the same code processing uses. Read-only. Backs the dividend
   * backfill's dry run, so its cash estimate cannot disagree with what booking
   * would do.
   */
  async entitledHolders(action: EntitlementSubject): Promise<AffectedHolding[]> {
    return this.affectedHoldings(action);
  }

  /**
   * Re-dates each bulk-import client's import rows to the 30-June baseline.
   *
   * Those clients' 1-July BUY rows are not purchases made on 1 July. They are
   * the position held at the 30-June close, written as a day of trading by the
   * import (see `isImportArtifact`). Left as dated, a dividend that went ex on
   * 1 July treated them as bought ON the ex-date, so those shares were not
   * entitled. That dropped 3 of STT's 4 holders from its 1-July dividend, and
   * a duplicated import row turned one HEI-A holder's balance negative.
   */
  private async importRowsAtBaseline<T extends { type: string; date: Date }>(
    rowsByClient: Map<string, T[]>,
    db: TxClient | PrismaService,
  ): Promise<Map<string, T[]>> {
    const baselines = await db.portfolioBaseline.findMany({
      where: { clientId: { in: [...rowsByClient.keys()] } },
      select: { clientId: true, baselineDate: true },
    });

    for (const { clientId, baselineDate } of baselines) {
      if (!isBulkImportClient({ baselineDate })) continue;
      const rows = rowsByClient.get(clientId) ?? [];
      rowsByClient.set(
        clientId,
        rows.map((r) => (isImportArtifact(r, true) ? { ...r, date: JUN30_REBASE_DATE } : r)),
      );
    }
    return rowsByClient;
  }

  /**
   * Every client position an action touches.
   *
   * Deliberately UNSCOPED by ownership. A corporate action is a fact about a
   * security, so a 2-for-1 split affects every holder of that security
   * regardless of which manager runs their mandate — scoping this to the
   * approving user's book would leave other managers' clients holding
   * pre-split quantities forever. The READ endpoints are scoped; the
   * PROCESSING is not, and that asymmetry is the point.
   */
  private async affectedHoldings(
    action: EntitlementSubject,
    tx?: TxClient,
    options: ApplyOptions = {},
  ): Promise<AffectedHolding[]> {
    const db = tx ?? this.prisma;
    const wanted = options.clientIds ? new Set(options.clientIds) : null;

    const holdings = await db.holding.findMany({
      where: { ticker: action.symbol, ...(wanted ? { clientId: { in: [...wanted] } } : {}) },
      include: {
        client: {
          select: { id: true, name: true, currency: true, dividendWithholdingPercent: true },
        },
      },
    });

    const current: AffectedHolding[] = holdings.map((h) => ({
      holdingId: h.id,
      clientId: h.clientId,
      clientName: h.client.name,
      clientCurrency: h.client.currency,
      ticker: h.ticker,
      company: h.company,
      quantity: h.quantity,
      averageCost: h.averageCost,
      currentPrice: h.currentPrice,
      marketValue: h.marketValue,
      sector: h.sector,
      industry: h.industry,
      country: h.country,
      exchange: h.exchange,
      dividendWithholdingRate: (h.client.dividendWithholdingPercent ?? 0) / 100,
    }));

    const entitled = await this.withEntitlement(action, current, db);
    // Clients who sold out since the ex-date are found from the ledger, so the
    // selection is applied to the result as well.
    return entitled
      .filter((h) => !wanted || wanted.has(h.clientId))
      .map((h) => {
        const pct = options.withholdingPct?.[h.clientId];
        return pct === undefined ? h : { ...h, dividendWithholdingRate: pct / 100 };
      });
  }

  private withEntitlement(action: EntitlementSubject, current: AffectedHolding[], db: TxClient | PrismaService) {
    if (action.actionType === 'DEMERGER') return this.withDemergerLots(action, current, db);
    if (LOT_MOVES.has(action.actionType)) return this.withTransferLots(action, current, db);
    if (RATIO_FAMILY.includes(action.actionType)) return this.withSplitEntitlements(action, current, db);
    if (CASH_ENTITLEMENT_TYPES.has(action.actionType)) return this.withEntitlements(action, current, db);
    return Promise.resolve(current);
  }

  /** The Holding rows one client's change writes to, as they stand now. */
  private touchedHoldings(tx: TxClient, change: PlannedClientChange) {
    const { holdingUpdate: update, newHolding } = change;
    if (!update && !newHolding) return Promise.resolve([]);
    return tx.holding.findMany({
      where: {
        OR: [
          ...(update ? [{ id: update.holdingId }] : []),
          ...(newHolding ? [{ clientId: newHolding.clientId, ticker: newHolding.ticker }] : []),
        ],
      },
    });
  }

  /**
   * A split's entitlement: shares held at the close before the ex-date, the
   * same rule dividends use. StockSplitProcessor used to multiply TODAY's
   * holding, which over-multiplies anything bought after the ex-date and
   * cannot see a split the desk already recorded. Three checks per client:
   *
   *  - eve shares, worked back from today's holding (sharesHeldOnEve);
   *  - `splitRecorded`: a SPLIT/BONUS/REVERSE_SPLIT row already in the ledger
   *    near the ex-date means the split was keyed by hand, so it is skipped;
   *  - a holding that is already about `multiplier` times what its ledger
   *    replays to was split by hand ON THE HOLDING (the APH case) with no
   *    row. Multiplying it again would compound the split, so it is BLOCKED.
   *
   * Clients who held on the eve and sold out since are included: their later
   * sales are in post-split shares, and the split row is what reconciles them.
   */
  private async withSplitEntitlements(
    action: EntitlementSubject,
    current: AffectedHolding[],
    db: TxClient | PrismaService,
  ): Promise<AffectedHolding[]> {
    const exDate = action.exDate ?? action.effectiveDate ?? action.recordDate;
    if (!exDate) {
      throw new BadRequestException(`${action.symbol} ${action.actionType} has no ex-date to measure entitlement on.`);
    }
    const multiplier = shareMultiplier(action.actionType, action.oldRatio, action.newRatio);

    const [ledger, others, baselines] = await Promise.all([
      db.transaction.findMany({
        where: { ticker: action.symbol },
        select: { id: true, clientId: true, ticker: true, type: true, quantity: true, date: true, createdAt: true, reference: true, corporateActionId: true },
      }),
      db.corporateAction.findMany({
        where: {
          symbol: action.symbol,
          actionType: { in: RATIO_FAMILY },
          status: { notIn: ['REJECTED', 'CANCELLED'] },
          ...(action.id ? { id: { not: action.id } } : {}),
        },
      }),
      db.portfolioBaseline.findMany({
        select: { clientId: true, baselineDate: true, holdings: { where: { ticker: action.symbol }, select: { quantity: true } } },
      }),
    ]);

    const market = action.market;
    const exDay = tradeDay(exDate, market);
    // A split and a bonus with one ex-date both apply to the same eve, one on
    // top of the other. Neither is a missing row for the other.
    const isSibling = (a: CorporateAction) => dayGap(a.exDate ?? a.effectiveDate, exDate) <= 1;
    const siblings = others.filter(isSibling);
    const siblingIds = new Set(siblings.map((s) => s.id));
    const rawByClient = groupBy(ledger, (r) => r.clientId);
    const rowsByClient = await this.importRowsAtBaseline(groupBy(ledger, (r) => r.clientId), db);
    const baselineOf = new Map(baselines.map((b) => [b.clientId, b]));
    const [alreadyIn, statements] = await Promise.all([
      this.splitsAlreadyHeld(others.filter((a) => !isSibling(a)), rowsByClient, db),
      this.statementsBehind(ledger, db),
    ]);

    const anchor = new Map<string, number>();
    for (const h of current) anchor.set(h.clientId, (anchor.get(h.clientId) ?? 0) + h.quantity);

    /** Shares the ledger (plus a stored bulk-import baseline) says are held now. */
    const replayedQuantity = (clientId: string): number => {
      const rows = rawByClient.get(clientId) ?? [];
      const base = baselineOf.get(clientId);
      if (base && isBulkImportClient({ baselineDate: base.baselineDate })) {
        const opening = base.holdings.reduce((s, h) => s + h.quantity, 0);
        return rows
          .filter((r) => r.date > base.baselineDate && !isImportArtifact(r, true))
          .reduce((s, r) => s + shareDelta(r), opening);
      }
      return rows.reduce((s, r) => s + shareDelta(r), 0);
    };

    const entitlementOf = (clientId: string, isHolder: boolean): Eligibility => {
      const rows = rowsByClient.get(clientId) ?? [];
      const held = anchor.get(clientId) ?? 0;
      const skip = alreadyIn.get(clientId);
      const eligibility = sharesHeldOnEve({
        rows,
        ticker: action.symbol,
        exDate,
        market,
        splits: others.filter((a) => !isSibling(a) && !skip?.has(a.id)).map(toSplitEvent),
        anchorQuantity: held,
      });
      // Rows a booked sibling wrote on or after the ex-date are not in the eve
      // figure, but this action multiplies them too.
      const siblingShares = rows
        .filter((r) => siblingIds.has(writtenBy(r) ?? '') && tradeDay(r.date, market) >= exDay)
        .reduce((s, r) => s + shareDelta(r), 0);
      if (siblingShares !== 0) eligibility.siblingShares = normalize(siblingShares);

      const recorded = rows.find(
        (r) =>
          (r.type === 'SPLIT' || r.type === 'BONUS' || r.type === 'REVERSE_SPLIT') &&
          (writtenBy(r) === null || writtenBy(r) === action.id) &&
          Math.abs(daysBetweenKeys(tradeDay(r.date, market), exDay)) <= SPLIT_ROW_MATCH_DAYS &&
          !fitsAnotherBetter(1 + shareDelta(r) / (eligibility.shares || NaN), multiplier, siblings),
      );
      if (recorded) {
        return { ...eligibility, recorded: `already recorded by a ${recorded.type} row on ${tradeDay(recorded.date, market)}` };
      }

      // A holdings file states what the client held on its own date. If that
      // is after the split, the split is already in its quantities.
      const files = statements.get(clientId) ?? [];
      const later = files.find((f) => f.asOf && tradeDay(f.asOf, market) >= exDay);
      if (later) {
        return { ...eligibility, recorded: `already in the holdings file of ${tradeDay(later.asOf!, market)} (${later.fileName})` };
      }
      const undated = files.find((f) => !f.asOf && tradeDay(f.createdAt, market) >= exDay);
      if (undated) {
        eligibility.caution = `Uploaded after the ex-date from ${undated.fileName}, which has no statement date. Check whether its quantity already includes this action`;
      } else if (rows.some((r) => !files.some((f) => f.rowId === r.id) && r.createdAt && r.type === 'BUY' && tradeDay(r.date, market) < exDay && tradeDay(r.createdAt, market) > exDay)) {
        eligibility.caution = 'Shares were entered after the ex-date with an earlier purchase date. Check whether their quantity already includes this action';
      }

      const replayed = replayedQuantity(clientId);
      if (isHolder && multiplier && Math.abs(multiplier - 1) > 0.05 && replayed > 1e-9) {
        const ratio = held / replayed;
        if (Math.abs(ratio - multiplier) / multiplier < 0.02) {
          return {
            ...eligibility,
            status: 'BLOCKED',
            notes: [
              ...eligibility.notes,
              `The holding (${normalize(held)}) is already ${normalize(ratio)}× what the ledger replays to ` +
                `(${normalize(replayed)}), which matches this split: it looks split by hand on the holding with ` +
                'no SPLIT row. Record the split row (or correct the holding) instead of multiplying it again.',
            ],
          };
        }
      }
      return eligibility;
    };

    const seen = new Set<string>();
    const result: AffectedHolding[] = [];
    for (const h of current) {
      if (seen.has(h.clientId)) continue;
      seen.add(h.clientId);
      result.push({ ...h, entitlement: entitlementOf(h.clientId, true) });
    }
    return [...result, ...(await this.formerHolders(action, [...rowsByClient.keys()].filter((id) => !seen.has(id)), (id) => entitlementOf(id, false), db))];
  }

  /** Clients with no holding left who are still entitled, because they held on the eve. */
  private async formerHolders(
    action: EntitlementSubject,
    ids: string[],
    entitlementOf: (clientId: string) => Eligibility,
    db: TxClient | PrismaService,
  ): Promise<AffectedHolding[]> {
    if (ids.length === 0) return [];
    const clients = await db.client.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, currency: true, dividendWithholdingPercent: true },
    });
    return clients.flatMap((client) => {
      const entitlement = entitlementOf(client.id);
      if (entitlement.status === 'OK' && entitlement.shares <= 1e-9) return [];
      return [
        {
          holdingId: '',
          clientId: client.id,
          clientName: client.name,
          clientCurrency: client.currency,
          ticker: action.symbol,
          company: action.company ?? action.symbol,
          quantity: 0,
          averageCost: 0,
          currentPrice: 0,
          marketValue: 0,
          sector: '',
          industry: '',
          country: '',
          exchange: '',
          dividendWithholdingRate: (client.dividendWithholdingPercent ?? 0) / 100,
          entitlement,
        },
      ];
    });
  }

  /** The holdings files behind each client's rows, with the date each file states. */
  private async statementsBehind(
    rows: Array<{ id: string; clientId: string }>,
    db: TxClient | PrismaService,
  ): Promise<Map<string, Array<{ rowId: string; asOf: Date | null; createdAt: Date; fileName: string }>>> {
    const out = new Map<string, Array<{ rowId: string; asOf: Date | null; createdAt: Date; fileName: string }>>();
    if (rows.length === 0) return out;
    const imported = await db.importBatchChange.findMany({
      where: { entityType: 'transaction', entityId: { in: rows.map((r) => r.id) } },
      select: { entityId: true, batchId: true },
    });
    if (imported.length === 0) return out;
    const batches = await db.importBatch.findMany({
      where: { id: { in: [...new Set(imported.map((i) => i.batchId))] }, mode: 'holdings', status: { not: 'rolled_back' } },
      select: { id: true, asOf: true, createdAt: true, fileName: true },
    });
    const batchOf = new Map(batches.map((b) => [b.id, b]));
    const clientOf = new Map(rows.map((r) => [r.id, r.clientId]));
    for (const { entityId, batchId } of imported) {
      const batch = batchOf.get(batchId);
      const clientId = clientOf.get(entityId);
      if (batch && clientId) out.set(clientId, [...(out.get(clientId) ?? []), { ...batch, rowId: entityId }]);
    }
    return out;
  }

  /**
   * Splits each client's opening quantities already include. Applying such a
   * split writes a ledger line and no transaction, since the holdings file was
   * dated after it. There is no row to find, and every share count from before
   * the split is in post-split shares.
   */
  private async splitsAlreadyHeld(
    splits: CorporateAction[],
    rowsByClient: Map<string, Array<{ type: string; date: Date }>>,
    db: TxClient | PrismaService,
  ): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    if (splits.length === 0) return out;
    const byId = new Map(splits.map((s) => [s.id, s]));
    const lines = await db.corporateActionLedger.findMany({
      where: { corporateActionId: { in: [...byId.keys()] }, status: 'APPLIED' },
      select: { corporateActionId: true, clientId: true, transactionIds: true },
    });
    for (const line of lines) {
      if (line.transactionIds.length > 0) continue;
      const split = byId.get(line.corporateActionId)!;
      const on = tradeDay(split.exDate ?? split.effectiveDate, split.market);
      const keyedByHand = (rowsByClient.get(line.clientId) ?? []).some(
        (r) =>
          ['SPLIT', 'BONUS', 'REVERSE_SPLIT'].includes(r.type) &&
          Math.abs(daysBetweenKeys(tradeDay(r.date, split.market), on)) <= SPLIT_ROW_MATCH_DAYS,
      );
      if (!keyedByHand) out.set(line.clientId, (out.get(line.clientId) ?? new Set()).add(split.id));
    }
    return out;
  }

  /**
   * Attaches each holder's ex-date entitlement, and adds the clients who held
   * on the ex-date but have sold out since. They have no Holding row, but they
   * are owed the dividend. See dividend-entitlement.ts.
   *
   * Every figure comes from a few indexed reads, not a reconstruction per
   * client. That is what makes doing this inside the processing transaction
   * affordable.
   */
  private async withEntitlements(
    action: EntitlementSubject,
    current: AffectedHolding[],
    db: TxClient | PrismaService,
  ): Promise<AffectedHolding[]> {
    const exDate = action.exDate ?? action.recordDate ?? (CASH_TYPES.has(action.actionType) ? null : action.effectiveDate);
    if (!exDate) {
      throw new BadRequestException(
        `${action.symbol} ${action.actionType} has neither an ex-date nor a record date, ` +
          'so there is no date to measure entitlement on.',
      );
    }

    const isDividend = action.actionType === 'DIVIDEND' || action.actionType === 'SPECIAL_DIVIDEND';
    const other = isDividend ? otherListing(action.symbol) : null;
    const [allRows, related] = await Promise.all([
      db.transaction.findMany({
        where: { ticker: other ? { in: [action.symbol, other] } : action.symbol },
        select: { clientId: true, ticker: true, type: true, quantity: true, amount: true, date: true, reference: true, corporateActionId: true },
      }),
      db.corporateAction.findMany({
        where: {
          symbol: action.symbol,
          actionType: { in: [...RATIO_FAMILY, 'DIVIDEND', 'SPECIAL_DIVIDEND'] },
          status: { notIn: ['REJECTED', 'CANCELLED'] },
        },
      }),
    ]);

    const market = action.market;
    const splits = related.filter((a) => RATIO_FAMILY.includes(a.actionType));
    const otherExDates = related.filter((a) => !RATIO_FAMILY.includes(a.actionType) && a.id !== action.id).map((a) => a.exDate ?? a.effectiveDate);
    const ledger = allRows.filter((r) => r.ticker === action.symbol);
    const rowsByClient = await this.importRowsAtBaseline(groupBy(ledger, (r) => r.clientId), db);
    const everyRow = groupBy(allRows, (r) => r.clientId);
    const alreadyIn = await this.splitsAlreadyHeld(splits, rowsByClient, db);

    // One entitlement per client. A second Holding row for the same client and
    // ticker would otherwise be paid the whole entitlement again.
    const anchor = new Map<string, number>();
    for (const h of current) anchor.set(h.clientId, (anchor.get(h.clientId) ?? 0) + h.quantity);

    const exDay = tradeDay(exDate, market);
    const entitled = (clientId: string): Eligibility => {
      const held = alreadyIn.get(clientId);
      const eligibility = sharesHeldOnEve({
        rows: rowsByClient.get(clientId) ?? [],
        ticker: action.symbol,
        exDate,
        market,
        splits: splits.filter((s) => !held?.has(s.id)).map(toSplitEvent),
        anchorQuantity: anchor.get(clientId) ?? 0,
      });
      // This client's file was dated after the split, so its quantities are in
      // post-split shares even for a dividend that came before it.
      for (const s of splits) {
        const m = toSplitEvent(s).multiplier;
        if (!held?.has(s.id) || !m || tradeDay(s.exDate ?? s.effectiveDate, market) < exDay) continue;
        eligibility.shares = normalize(eligibility.shares / m);
        eligibility.notes.push(`The holdings file already includes the later split, so shares are counted as ${normalize(eligibility.shares)} before it.`);
      }
      if (isDividend && typeof action.cashAmount === 'number' && eligibility.shares > 0) {
        const recorded = recordedDividend({
          rows: everyRow.get(clientId) ?? [],
          market,
          exDate,
          payDate: action.paymentDate ?? null,
          expected: settle(eligibility.shares, action.cashAmount).gross,
          otherExDates,
        });
        if (recorded) eligibility.recorded = recorded;
      }
      return eligibility;
    };

    const seen = new Set<string>();
    const result: AffectedHolding[] = current.map((h) => {
      const first = !seen.has(h.clientId);
      seen.add(h.clientId);
      return { ...h, entitlement: first ? entitled(h.clientId) : { shares: 0, status: 'OK', notes: [] } };
    });
    return [...result, ...(await this.formerHolders(action, [...rowsByClient.keys()].filter((id) => !seen.has(id)), entitled, db))];
  }

  /**
   * Attaches the lots a rename or merger moves. Only today's holders: a client
   * who sold out before the shares changed has nothing to move.
   */
  private async withTransferLots(
    action: EntitlementSubject,
    current: AffectedHolding[],
    db: TxClient | PrismaService,
  ): Promise<AffectedHolding[]> {
    const to = action.newSymbol?.trim().toUpperCase();
    const effectiveDate = action.effectiveDate ?? action.exDate;
    if (!effectiveDate) throw new BadRequestException(`${action.symbol} ${action.actionType} has no effective date.`);
    const clientIds = current.map((h) => h.clientId);
    const [rows, targets] = await Promise.all([
      db.transaction.findMany({ where: { ticker: action.symbol, clientId: { in: clientIds } }, orderBy: { date: 'asc' } }),
      to ? db.holding.findMany({ where: { ticker: to, clientId: { in: clientIds } }, select: { clientId: true } }) : Promise.resolve([]),
    ]);
    const rowsByClient = groupBy(rows, (r) => r.clientId);
    const holdsTarget = new Set(targets.map((t) => t.clientId));
    return current.map((h) => ({
      ...h,
      holdsTarget: holdsTarget.has(h.clientId),
      transfer: transferLots({
        type: action.actionType, symbol: action.symbol, rows: rowsByClient.get(h.clientId) ?? [],
        heldToday: h.quantity, effectiveDate, market: action.market,
      }),
    }));
  }

  /**
   * Attaches each holder's parent lots on the eve of the record date, and adds
   * the clients who held then but have sold out since: they still receive the
   * resulting company's shares. Read-only, like withEntitlements, and from the
   * same few indexed reads, so it can run inside the processing transaction.
   */
  private async withDemergerLots(
    action: EntitlementSubject,
    current: AffectedHolding[],
    db: TxClient | PrismaService,
  ): Promise<AffectedHolding[]> {
    const terms = demergerTermsOf(action as CorporateAction);
    const symbols = [terms.parentSymbol, parentSymbolAfter(terms), terms.resultingSymbol];

    const [ledger, renamedHoldings] = await Promise.all([
      db.transaction.findMany({
        where: { ticker: { in: [...new Set(symbols)] } },
        orderBy: { date: 'asc' },
        select: {
          clientId: true,
          ticker: true,
          type: true,
          quantity: true,
          price: true,
          amount: true,
          date: true,
          costBasis: true,
          acquisitionDate: true,
        },
      }),
      terms.renamedParentSymbol
        ? db.holding.findMany({
            where: { ticker: terms.renamedParentSymbol },
            select: { clientId: true, quantity: true },
          })
        : Promise.resolve([] as Array<{ clientId: string; quantity: number }>),
    ]);

    const rowsByClient = groupBy(ledger, (r) => r.clientId);
    const renamedHeld = new Map(renamedHoldings.map((h) => [h.clientId, h.quantity]));
    const heldToday = new Map<string, number>();
    for (const h of current) heldToday.set(h.clientId, (heldToday.get(h.clientId) ?? 0) + h.quantity);

    const eligibilityOf = (clientId: string, isHolder: boolean) => {
      const rows = rowsByClient.get(clientId) ?? [];
      return {
        ...parentLotsOnEve({
          rows,
          terms,
          market: action.market,
          heldToday: isHolder ? heldToday.get(clientId) ?? 0 : 0,
          heldTodayRenamed: renamedHeld.get(clientId) ?? 0,
        }),
        rows,
      };
    };

    const seen = new Set<string>();
    const result: AffectedHolding[] = [];
    for (const h of current) {
      if (seen.has(h.clientId)) continue; // one plan per client, never two
      seen.add(h.clientId);
      result.push({ ...h, demerger: eligibilityOf(h.clientId, true) });
    }

    const formerIds = [...rowsByClient.keys()].filter((id) => !seen.has(id));
    if (formerIds.length === 0) return result;

    const clients = await db.client.findMany({
      where: { id: { in: formerIds } },
      select: { id: true, name: true, currency: true },
    });
    for (const client of clients) {
      const demerger = eligibilityOf(client.id, false);
      // Rows in the resulting or renamed symbol alone, with no parent held on
      // the eve, are ordinary trades in those securities, not entitlements.
      if (demerger.status === 'OK' && demerger.shares <= 1e-9) continue;
      result.push({
        holdingId: '',
        clientId: client.id,
        clientName: client.name,
        clientCurrency: client.currency,
        ticker: terms.parentSymbol,
        company: action.company ?? terms.parentSymbol,
        quantity: 0,
        averageCost: 0,
        currentPrice: 0,
        marketValue: 0,
        sector: '',
        industry: '',
        country: '',
        exchange: '',
        demerger,
      });
    }
    return result;
  }

  /**
   * Attaches each holder's ex-date entitlement, and adds the clients who held
   * on the ex-date but have sold out since. They have no Holding row, but they
   * are owed the dividend. See dividend-entitlement.ts.
   *
   * Every figure comes from two indexed reads (the ticker's ledger rows and its
   * split actions), not a reconstruction per client. That is what makes doing
   * this inside the processing transaction affordable.
   */
  /**
   * The Review Center grid (PART 8).
   *
   * Read access IS ownership-scoped: a manager sees the affected-client counts
   * for their own book only. The action itself is not secret, but who holds
   * what is.
   */
  async list(
    actor: Actor,
    filters: {
      status?: CorporateActionStatus;
      actionType?: CorporateActionType;
      market?: Market;
      symbol?: string;
      from?: Date;
      to?: Date;
      limit?: number;
    } = {},
  ) {
    const where: Prisma.CorporateActionWhereInput = {};

    if (filters.status) where.status = filters.status;
    if (filters.actionType) where.actionType = filters.actionType;
    if (filters.market) where.market = filters.market;
    if (filters.symbol) where.symbol = filters.symbol.trim().toUpperCase();
    if (filters.from || filters.to) {
      where.effectiveDate = {
        ...(filters.from ? { gte: filters.from } : {}),
        ...(filters.to ? { lte: filters.to } : {}),
      };
    }

    const actions = await this.prisma.corporateAction.findMany({
      where,
      orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }],
      take: Math.min(filters.limit ?? 200, 500),
    });

    return Promise.all(actions.map((action) => this.decorate(action, actor)));
  }

  /**
   * Adds the affected-client and affected-share counts the grid shows.
   *
   * Counted within the actor's scope, so two managers looking at the same
   * split legitimately see different numbers — each sees their own exposure.
   */
  private async decorate(action: CorporateAction, actor: Actor) {
    const scope = relatedClientWhere(actor);

    const holdings = await this.prisma.holding.findMany({
      where: { ticker: action.symbol, ...scope },
      select: { quantity: true, clientId: true },
    });

    const ledgerCount = await this.prisma.corporateActionLedger.count({
      where: { corporateActionId: action.id, status: 'APPLIED' },
    });

    return {
      ...action,
      ratioLabel:
        action.oldRatio !== null && action.newRatio !== null
          ? formatRatioLabel(action.oldRatio, action.newRatio)
          : null,
      affectedClients: new Set(holdings.map((h) => h.clientId)).size,
      affectedShares: normalize(holdings.reduce((s, h) => s + h.quantity, 0)),
      processedClients: ledgerCount,
      sources: readSources(action.sources),
      // A FAILED run stores the engine's raw error here, and the blocked-client
      // error names every client that blocked it, across all managers' books.
      notes: isFirmWide(actor) ? action.notes : null,
      /** True when this actor sees the whole firm, so the UI can say so. */
      firmWideView: isFirmWide(actor),
    };
  }

  /** One action with its ledger and audit trail — the detail drawer. */
  async detail(id: string, actor: Actor) {
    const action = await this.findOrThrow(id);
    const [decorated, ledger, audit] = await Promise.all([
      this.decorate(action, actor),
      this.prisma.corporateActionLedger.findMany({
        where: { corporateActionId: id, ...(isFirmWide(actor) ? {} : { client: { ownerId: actor.id } }) },
        include: { client: { select: { name: true } } },
        orderBy: { createdAt: 'asc' },
      }),
      // Firm-wide entries whose failure reasons can name any manager's client,
      // so the trail is for admins only (as on GET :id/audit).
      isFirmWide(actor) ? this.audit.history(id) : Promise.resolve([]),
    ]);

    return { ...decorated, ledger, audit };
  }

  async findOrThrow(id: string): Promise<CorporateAction> {
    const action = await this.prisma.corporateAction.findUnique({ where: { id } });
    if (!action) throw new NotFoundException('Corporate action not found');
    return action;
  }

  // ══ Settings (PART 44) ════════════════════════════════════════════════════

  /**
   * Engine settings, read from the AppSetting singleton.
   *
   * Falls back to the schema defaults when the singleton row does not exist
   * yet — a fresh install must not fail to process because nobody has visited
   * the settings page.
   */
  async settings(): Promise<ProcessorSettings & {
    autoProcessEnabled: boolean;
    minimumConfidenceScore: number;
    notificationEnabled: boolean;
    processingHourUtc: number;
    sourcePriority: string[];
  }> {
    const row = await this.prisma.appSetting.findUnique({ where: { id: 'app' } });

    return {
      fractionalSharePolicy:
        (row?.caFractionalSharePolicy as ProcessorSettings['fractionalSharePolicy']) ?? 'RETAIN',
      cashInLieuPolicy:
        (row?.caCashInLieuPolicy as ProcessorSettings['cashInLieuPolicy']) ?? 'MARKET_PRICE',
      // Still returned for the settings API, but nothing reads it any more:
      // booking is always automatic (see CorporateActionScheduler).
      autoProcessEnabled: row?.caAutoProcessEnabled ?? false,
      minimumConfidenceScore: row?.caMinimumConfidenceScore ?? 90,
      notificationEnabled: row?.caNotificationEnabled ?? true,
      processingHourUtc: row?.caProcessingHourUtc ?? 2,
      sourcePriority: row?.caSourcePriority ?? ['company_ir', 'sec', 'exchange', 'fmp', 'finnhub'],
    };
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** A stored row as the source reference it would have recorded, for a row that recorded none. */
function rowAsSource(row: CorporateAction): SourceReference {
  const reference = toSourceReference({
    symbol: row.symbol,
    actionType: row.actionType,
    recordDate: row.recordDate,
    exDate: row.exDate,
    effectiveDate: row.effectiveDate,
    paymentDate: row.paymentDate,
    oldRatio: row.oldRatio,
    newRatio: row.newRatio,
    cashAmount: row.cashAmount,
    newSymbol: row.newSymbol,
    source: row.source,
    tier: tierForScore(row.confidenceScore),
    sourceUrl: row.sourceUrl,
    sourceReference: row.sourceReference,
  });
  return { ...reference, fetchedAt: row.createdAt.toISOString() };
}

/** The report with its symbol in the form Holding.ticker uses, so lookups and joins agree. */
function withCanonicalSymbol(incoming: NormalizedCorporateAction): NormalizedCorporateAction {
  const market = incoming.market ?? marketForSymbol(incoming.symbol);
  return { ...incoming, symbol: normalizeSymbol(incoming.symbol, market) };
}

/** Reads the sources Json column back into typed references. */
function readSources(value: unknown): SourceReference[] {
  return Array.isArray(value) ? (value as SourceReference[]) : [];
}

/**
 * The demerger half of reconciliation, run inside the transaction after every
 * write: each client's parent and resulting-company Holding must equal what
 * its ledger now REPLAYS to. That is the property that keeps the scheme from
 * being undone by the next lot edit or Transactions-page sync, which rebuild
 * a position from exactly these rows. Returns a description of the first
 * mismatch, or null.
 */
async function verifyDemergerHoldings(
  tx: TxClient,
  action: CorporateAction,
  changes: PlannedClientChange[],
): Promise<string | null> {
  const terms = demergerTermsOf(action);
  const tickers = [parentSymbolAfter(terms), terms.resultingSymbol];

  for (const change of changes) {
    if (change.transactions.length === 0) continue;
    const clientId = change.impact.clientId;

    for (const ticker of tickers) {
      const [rows, holding] = await Promise.all([
        tx.transaction.findMany({
          where: { clientId, ticker, type: { in: POSITION_MOVING_TYPES } },
          orderBy: { date: 'asc' },
        }),
        tx.holding.findFirst({ where: { clientId, ticker } }),
      ]);
      const replayed = replayPosition(rows);
      const held = holding?.quantity ?? 0;

      if (Math.abs(replayed.quantity - held) > 1e-6) {
        return `${change.impact.clientName} ${ticker}: ledger replays to ${replayed.quantity} shares, holding has ${held}.`;
      }
      if (holding && replayed.quantity > 0) {
        const replayedAverage = replayed.costBasis / replayed.quantity;
        if (Math.abs(replayedAverage - holding.averageCost) > 1e-4) {
          return (
            `${change.impact.clientName} ${ticker}: ledger replays to average cost ` +
            `${normalize(replayedAverage)}, holding has ${holding.averageCost}.`
          );
        }
      }
    }
  }
  return null;
}

/** The clients a plan cannot pay, with the reason for each, or null when there are none. */
function blockedClients(changes: PlannedClientChange[]): string | null {
  const blocked = changes.filter((c) => c.impact.status === 'BLOCKED');
  if (blocked.length === 0) return null;
  return (
    `${blocked.length} client(s) cannot be paid on the ledger as it stands: ` +
    blocked.map((c) => `${c.impact.clientName}: ${c.impact.note}`).join(' | ')
  );
}

/**
 * A split-type action as the entitlement check sees it. A split's multiplier
 * is newRatio/oldRatio (ratio.ts). A bonus uses its own convention, so a 1:1
 * bonus doubles the holding. A missing ratio still yields an event, because
 * the split still has to appear in the ledger; there is just no figure to
 * check the row against.
 */
function toSplitEvent(a: CorporateAction): SplitEvent {
  return { ticker: a.symbol, exDate: a.exDate ?? a.effectiveDate, multiplier: shareMultiplier(a.actionType, a.oldRatio, a.newRatio) };
}

/** A date range covering `days` either side, whichever midnight a date was stored at. */
function nearbyDays(date: Date, days: number): { gte: Date; lt: Date } {
  const { gte, lt } = sameDayRange(date);
  return { gte: new Date(gte.getTime() - days * 86_400_000), lt: new Date(lt.getTime() + days * 86_400_000) };
}

/** The scheduler and scripts sign as 'system:…'. Anyone else is a person. */
const isSystem = (id: string | null) => !!id?.startsWith('system:');
/** Whether a person has checked the stored figures. Feeds may not change them after that. */
export const verifiedByPerson = (a: Pick<CorporateAction, 'approvedBy'>): boolean => !!a.approvedBy && !isSystem(a.approvedBy);

/** Validation used to reject on its own, giving its error messages as the reason. */
function rejectedByMachine(a: CorporateAction): boolean {
  const findings = Array.isArray(a.validationErrors) ? (a.validationErrors as Array<{ severity?: string; message?: string }>) : [];
  const errors = findings.filter((f) => f.severity === 'ERROR').map((f) => f.message).join(' ');
  return !!errors && a.rejectionReason === errors;
}

/** Which corporate action wrote a ledger row. Rows from before the column existed name it in the reference. */
const writtenBy = (r: { corporateActionId?: string | null; reference?: string | null }): string | null =>
  r.corporateActionId ?? r.reference?.match(/^CA:([^:]+):/)?.[1] ?? null;

/** The same Indian security on its other exchange, which some broker files use. */
function otherListing(symbol: string): string | null {
  if (symbol.endsWith('.NS')) return symbol.replace(/\.NS$/, '.BO');
  if (symbol.endsWith('.BO')) return symbol.replace(/\.BO$/, '.NS');
  return null;
}

const EDIT_DATES = ['exDate', 'recordDate', 'paymentDate'] as const;
const EDIT_FIELDS = ['oldRatio', 'newRatio', 'cashAmount', 'currency', 'newCompany'] as const;

/** A reviewer's corrections as column values. */
export function applyEdits(action: CorporateAction, edits: ActionEdits): Partial<CorporateAction> {
  const out: Record<string, unknown> = {};
  for (const f of EDIT_DATES) if (edits[f] !== undefined) out[f] = edits[f] ? new Date(`${edits[f]!.slice(0, 10)}T00:00:00.000Z`) : null;
  for (const f of EDIT_FIELDS) if (edits[f] !== undefined) out[f] = edits[f];
  if (edits.newSymbol !== undefined) out.newSymbol = edits.newSymbol.trim() ? normalizeSymbol(edits.newSymbol, action.market) : null;
  if (edits.details) out.details = { ...((action.details ?? {}) as Record<string, unknown>), ...edits.details };
  if (Object.keys(out).length === 0) return {};
  const next = { ...action, ...out } as CorporateAction;
  // A split written the wrong way round is the commonest correction.
  if (next.actionType === 'STOCK_SPLIT' || next.actionType === 'REVERSE_SPLIT') {
    out.actionType = (next.newRatio ?? 1) < (next.oldRatio ?? 1) ? 'REVERSE_SPLIT' : 'STOCK_SPLIT';
  }
  const cash = CASH_TYPES.has(next.actionType);
  if (cash ? edits.paymentDate !== undefined || edits.exDate : edits.exDate) {
    out.effectiveDate = (cash ? next.paymentDate : null) ?? next.exDate ?? next.effectiveDate;
  }
  return out as Partial<CorporateAction>;
}

function groupBy<T>(rows: T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const list = out.get(k);
    if (list) list.push(row);
    else out.set(k, [row]);
  }
  return out;
}

/**
 * A transaction client that throws on any write.
 *
 * Handed to `plan()` during a preview so that a processor which tried to write
 * during a dry run fails immediately and loudly, rather than silently mutating
 * the book from a screen the user believes is read-only. Processors do not
 * currently use `tx` inside `plan()`, and this is what keeps that true.
 */
function readOnlyTx(): TxClient {
  const deny = () => {
    throw new Error('A corporate-action preview must not write to the database.');
  };

  const emptyRead = async (): Promise<unknown[]> => [];

  return new Proxy({} as TxClient, {
    get: () =>
      new Proxy(
        {},
        {
          get: (_t, method: string) =>
            method.startsWith('find') || method === 'count' || method === 'aggregate'
              ? emptyRead
              : deny,
        },
      ),
  });
}
