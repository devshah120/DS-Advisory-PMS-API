/**
 * The Event Center's demerger workflow: preview, execute, list, roll back,
 * amend. A thin layer over CorporateActionService. Every booking still goes
 * through the engine's own ingest → validate → approve → process path, with
 * its one transaction, its idempotency key and its reconciliation. This file
 * only translates the form's vocabulary into an action and back.
 */
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { CorporateAction, Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma/prisma.service';
import {
  Actor,
  clientWhere,
  isFirmWide,
  ownedWhere,
  relatedClientWhere,
} from '../common/ownership-scope';
import { Market, normalizeSymbol } from '../common/market-scope';
import { RequestContext } from './audit.service';
import { fingerprintOf } from './corporate-action.dedupe';
import { CorporateActionService } from './corporate-action.service';
import { NormalizedCorporateAction, ValidationFinding } from './corporate-action.types';
import { CorporateActionValidator } from './corporate-action.validator';
import { demergerTermsOf, parentSymbolAfter } from './demerger';
import { DemergerDto } from './dto/demerger.dto';

/** One client's line in a preview or a booked demerger. */
export interface DemergerClientLine {
  clientId: string;
  clientName: string;
  status: string;
  parentShares: number;
  parentAverageCostBefore: number;
  parentAverageCostAfter: number;
  resultingShares: number;
  resultingAverageCost: number;
  note: string | null;
  lots: Array<{
    ticker: string;
    type: string;
    quantity: number;
    costBasis: number;
    acquisitionDate: string | null;
  }>;
}

@Injectable()
export class DemergerService {
  constructor(
    private prisma: PrismaService,
    private engine: CorporateActionService,
    private validator: CorporateActionValidator,
  ) {}

  /** The form's fields as the engine's normalised action. */
  toAction(dto: DemergerDto): NormalizedCorporateAction {
    const market = dto.market as Market;
    const recordDate = day(dto.recordDate);
    return {
      symbol: normalizeSymbol(dto.parentTicker, market),
      company: dto.parentCompany?.trim() || null,
      market,
      actionType: 'DEMERGER',
      // Under T+1 the ex-date IS the record date, and the scheme takes effect
      // on holdings that day: holders at the previous close are entitled.
      recordDate,
      exDate: recordDate,
      effectiveDate: recordDate,
      newSymbol: normalizeSymbol(dto.resultingTicker, market),
      newCompany: dto.resultingCompany?.trim() || null,
      details: {
        entitlementRatio: dto.entitlementRatio,
        parentCostPct: dto.parentCostPct,
        resultingCostPct: dto.resultingCostPct,
        renamedParentSymbol: dto.renamedParentTicker?.trim()
          ? normalizeSymbol(dto.renamedParentTicker, market)
          : null,
        renamedParentCompany: dto.renamedParentCompany?.trim() || null,
        listingDate: dto.listingDate ? day(dto.listingDate).toISOString().slice(0, 10) : null,
        fractionCashPerShare: dto.fractionCashPerShare ?? null,
        fractionPaymentDate: dto.fractionPaymentDate
          ? day(dto.fractionPaymentDate).toISOString().slice(0, 10)
          : null,
        notes: dto.notes?.trim() || null,
      },
      // An NCLT order and the exchange circular that implements it are the
      // primary sources for a scheme, so a hand-keyed demerger enters at the
      // filing tier (confidence 100), above every data feed.
      source: 'manual:event-center',
      tier: 'REGULATORY_FILING',
      sourceUrl: dto.sourceUrl?.trim() || null,
      sourceReference: `DEMERGER:${normalizeSymbol(dto.parentTicker, market)}:${dto.recordDate.slice(0, 10)}`,
    };
  }

  /**
   * What executing would do, with nothing written: the validator's findings
   * and the lots of every affected client THIS ACTOR may see. The plan itself
   * is firm-wide (a scheme applies to every holder), but a manager previewing
   * it is shown only their own book's lines.
   */
  async preview(dto: DemergerDto, actor: Actor) {
    const draft = this.draftRow(this.toAction(dto));
    const validation = await this.validator.validate(draft);
    const existing = await this.engine.previewIngest(this.toAction(dto));
    const valid = validation.valid && !existing;

    const planned = valid ? await this.engine.planDraft(draft) : [];
    const visible = await this.visibleClientIds(actor, planned.map((c) => c.impact.clientId));
    const changes = visible ? planned.filter((c) => visible.has(c.impact.clientId)) : planned;
    return {
      valid,
      findings: [
        ...validation.findings,
        ...(existing
          ? [
              {
                code: 'DEMERGER_EXISTS',
                severity: 'ERROR',
                message:
                  `This demerger is already recorded (${existing.status.toLowerCase()}). ` +
                  'Amend it from the list instead of entering it twice.',
              } satisfies ValidationFinding,
            ]
          : []),
      ],
      existingId: existing?.id ?? null,
      blocked: changes.some((c) => c.impact.status === 'BLOCKED'),
      clients: changes.map((c) => this.lineFromPlan(c, draft)),
    };
  }

  /**
   * Stores, validates and (unless `execute` is false) books a demerger across
   * every client who held the parent on the record date.
   *
   * Refuses a second entry of the same scheme outright. The engine would
   * merge it into the first and its ledger key would stop a second booking
   * anyway, but a silent merge would also swallow any DIFFERENT terms typed
   * the second time. Changing terms is what amend() is for.
   */
  async create(dto: DemergerDto, actor: Actor, execute = true, request?: RequestContext) {
    const normalized = this.toAction(dto);
    const existing = await this.engine.previewIngest(normalized);
    if (existing) {
      throw new ConflictException(
        `A demerger of ${existing.symbol} with record date ${isoDay(existing.effectiveDate)} already ` +
          `exists (${existing.status}, id ${existing.id}). Amend that one instead.`,
      );
    }

    const { action } = await this.engine.ingest(normalized, actor);
    return this.validateAndBook(action.id, actor, execute, request);
  }

  /**
   * Changes a demerger's terms. A booked one is rolled back first, so the
   * clients' books are rebuilt from the corrected terms rather than adjusted
   * on top of the wrong ones. Same id, same ledger lines (re-claimed in place).
   */
  async amend(id: string, dto: DemergerDto, actor: Actor, request?: RequestContext) {
    const action = await this.find(id);

    if (action.status === 'PROCESSED' || action.status === 'FAILED') {
      await this.engine.rollback(id, actor, {
        reason: 'Amended from the Event Center',
        nextStatus: 'PENDING_VALIDATION',
        request,
      });
    }

    const next = this.toAction(dto);
    await this.prisma.corporateAction.update({
      where: { id },
      data: {
        symbol: next.symbol,
        company: next.company ?? null,
        market: next.market,
        recordDate: next.recordDate,
        exDate: next.exDate,
        effectiveDate: next.effectiveDate,
        newSymbol: next.newSymbol,
        newCompany: next.newCompany ?? null,
        details: next.details as Prisma.InputJsonValue,
        sourceUrl: next.sourceUrl ?? action.sourceUrl,
        fingerprint: fingerprintOf(next),
        status: 'PENDING_VALIDATION',
        rejectionReason: null,
      },
    });

    return this.validateAndBook(id, actor, true, request);
  }

  async rollback(id: string, actor: Actor, reason?: string, request?: RequestContext) {
    await this.find(id);
    const result = await this.engine.rollback(id, actor, { reason, request });
    return { ...result, demerger: await this.detail(id, actor) };
  }

  /**
   * Every demerger on record for a book that this actor may see, newest record
   * date first, with the lots of THEIR clients only.
   *
   * Processing is firm-wide, so one scheme's ledger holds every manager's
   * clients. Reading it unscoped put another manager's client names and share
   * counts in the Event Center row and its hover. A scoped actor therefore
   * gets only their own clients' lines, and a scheme that touches none of
   * their clients is left out entirely: see `visibleTo`.
   */
  async list(actor: Actor, market?: Market) {
    const actions = await this.prisma.corporateAction.findMany({
      where: { actionType: 'DEMERGER', ...(market ? { market } : {}) },
      orderBy: { effectiveDate: 'desc' },
    });
    const described = await Promise.all(actions.map((a) => this.describe(a, actor)));
    if (isFirmWide(actor)) return described;
    const keep = await Promise.all(described.map((d) => this.visibleTo(actor, d)));
    return described.filter((_, i) => keep[i]);
  }

  /** One demerger, scoped like `list`. NotFound (never Forbidden) when it is not this actor's. */
  async detail(id: string, actor: Actor) {
    const described = await this.describe(await this.find(id), actor);
    if (!isFirmWide(actor) && !(await this.visibleTo(actor, described))) {
      throw new NotFoundException(`Demerger ${id} not found`);
    }
    return described;
  }

  // ── internals ─────────────────────────────────────────────────────────────

  private async validateAndBook(id: string, actor: Actor, execute: boolean, request?: RequestContext) {
    const validation = await this.engine.validate(id, actor);
    if (!validation.valid) {
      return { demerger: await this.detail(id, actor), validation, processing: null, error: null };
    }
    if (!execute) {
      return { demerger: await this.detail(id, actor), validation, processing: null, error: null };
    }

    await this.engine.approve(id, actor, request);
    let processing: Awaited<ReturnType<CorporateActionService['process']>> | null = null;
    let error: string | null = null;
    try {
      processing = await this.engine.process(id, actor, request);
    } catch (e) {
      // The engine has already rolled back and marked the action FAILED with
      // the reason; the scheduler retries it daily once the ledger is fixed.
      error = (e as Error).message;
    }
    return { demerger: await this.detail(id, actor), validation, processing, error };
  }

  private async find(id: string): Promise<CorporateAction> {
    const action = await this.prisma.corporateAction.findUnique({ where: { id } });
    if (!action || action.actionType !== 'DEMERGER') {
      throw new NotFoundException(`Demerger ${id} not found`);
    }
    return action;
  }

  /**
   * Whether a scoped actor may see a scheme at all, given its already-scoped
   * client lines.
   *
   * A booked scheme is visible when it touched one of their clients. Before
   * booking there are no ledger lines for anyone, so the Event Center's usual
   * rule decides: the actor's clients hold the parent, or it is on their
   * watchlist. A booked scheme that touched none of their clients is another
   * manager's business, even if they bought the name afterwards.
   */
  private async visibleTo(
    actor: Actor,
    d: { status: string; market: Market; parentSymbol: string; clients: unknown[] },
  ): Promise<boolean> {
    if (d.clients.length > 0) return true;
    if (d.status === 'PROCESSED') return false;
    const [held, watched] = await Promise.all([
      this.prisma.holding.count({
        where: {
          ticker: d.parentSymbol,
          quantity: { not: 0 },
          client: { market: d.market, ...clientWhere(actor) },
        },
      }),
      this.prisma.watchlist.count({
        where: { ticker: d.parentSymbol, market: d.market, ...ownedWhere(actor) },
      }),
    ]);
    return held + watched > 0;
  }

  /** The subset of `ids` this actor may see; null means firm-wide (all of them). */
  private async visibleClientIds(actor: Actor, ids: string[]): Promise<Set<string> | null> {
    if (isFirmWide(actor)) return null;
    if (ids.length === 0) return new Set();
    const rows = await this.prisma.client.findMany({
      where: { id: { in: [...new Set(ids)] }, ...clientWhere(actor) },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  private async describe(action: CorporateAction, actor: Actor) {
    const terms = demergerTermsOf(action);
    // Both reads are scoped through the client relation: a firm-wide actor gets
    // `{}` (every client), a manager only their own book.
    const scope = relatedClientWhere(actor);
    const [ledger, rows] = await Promise.all([
      this.prisma.corporateActionLedger.findMany({
        where: { corporateActionId: action.id, ...scope },
        include: { client: { select: { name: true } } },
        orderBy: { createdAt: 'asc' },
      }),
      this.prisma.transaction.findMany({
        where: { corporateActionId: action.id, ...scope },
        orderBy: { createdAt: 'asc' },
        select: {
          clientId: true,
          ticker: true,
          type: true,
          quantity: true,
          costBasis: true,
          acquisitionDate: true,
        },
      }),
    ]);

    const clients: DemergerClientLine[] = ledger.map((line) => {
      const own = rows.filter((r) => r.clientId === line.clientId);
      const allotted = own.filter((r) => r.type === 'DEMERGER_ALLOTMENT');
      const allottedShares = allotted.reduce((s, r) => s + (r.quantity ?? 0), 0);
      const resultingCost = allotted.reduce((s, r) => s + (r.costBasis ?? 0), 0);
      // A fraction sold for cash is allotted then sold: the shares still held
      // exclude it, and the average cost per share is unchanged by the sale.
      const fractionSold = own.filter((r) => r.type === 'SELL').reduce((s, r) => s + (r.quantity ?? 0), 0);
      const resultingShares = allottedShares - fractionSold;
      return {
        clientId: line.clientId,
        clientName: line.client.name,
        status: line.status,
        parentShares: line.quantityBefore,
        parentAverageCostBefore: line.averageCostBefore,
        parentAverageCostAfter: line.averageCostAfter,
        resultingShares,
        resultingAverageCost: allottedShares > 0 ? resultingCost / allottedShares : 0,
        note: line.errorMessage,
        lots: own
          .filter((r) => (r.quantity ?? 0) > 0 && r.type !== 'SELL')
          .map((r) => ({
            ticker: r.ticker ?? '',
            type: r.type,
            quantity: r.quantity ?? 0,
            costBasis: r.costBasis ?? 0,
            acquisitionDate: r.acquisitionDate ? isoDay(r.acquisitionDate) : null,
          })),
      };
    });

    return {
      id: action.id,
      status: action.status,
      market: action.market,
      parentSymbol: terms.parentSymbol,
      parentCompany: action.company,
      renamedParentSymbol: terms.renamedParentSymbol,
      renamedParentCompany: terms.renamedParentCompany,
      parentSymbolAfter: parentSymbolAfter(terms),
      resultingSymbol: terms.resultingSymbol,
      resultingCompany: terms.resultingCompany,
      recordDate: isoDay(terms.recordDate),
      listingDate: terms.listingDate ? isoDay(terms.listingDate) : null,
      entitlementRatio: terms.entitlementRatio,
      parentCostPct: terms.parentCostPct,
      resultingCostPct: terms.resultingCostPct,
      fractionCashPerShare: terms.fractionCashPerShare,
      fractionPaymentDate: terms.fractionPaymentDate ? isoDay(terms.fractionPaymentDate) : null,
      sourceUrl: action.sourceUrl,
      processingDate: action.processingDate,
      // The failure reason for a FAILED run, or the rollback note. Admin-only:
      // a FAILED run stores the engine's raw error, which can name the client
      // it failed on, and only an admin can act on it anyway.
      notes: isFirmWide(actor) ? action.notes : null,
      validation: (action.validationErrors ?? []) as unknown as ValidationFinding[],
      clients,
    };
  }

  private lineFromPlan(
    change: Awaited<ReturnType<CorporateActionService['planDraft']>>[number],
    draft: CorporateAction,
  ): DemergerClientLine {
    const terms = demergerTermsOf(draft);
    const allotted = change.transactions.filter((t) => t.type === 'DEMERGER_ALLOTMENT');
    const allottedShares = allotted.reduce((s, t) => s + (t.quantity ?? 0), 0);
    const resultingCost = allotted.reduce((s, t) => s + (t.costBasis ?? 0), 0);
    const fractionSold = change.transactions
      .filter((t) => t.type === 'SELL')
      .reduce((s, t) => s + (t.quantity ?? 0), 0);
    const resultingShares = allottedShares - fractionSold;
    const parentShares = change.transactions
      .filter((t) => t.type === 'DEMERGER_COST_ADJUSTMENT' && (t.quantity ?? 0) > 0)
      .reduce((s, t) => s + (t.quantity ?? 0), 0);
    return {
      clientId: change.impact.clientId,
      clientName: change.impact.clientName,
      status: change.impact.status,
      parentShares: parentShares || change.impact.quantityBefore,
      parentAverageCostBefore: change.impact.averageCostBefore,
      parentAverageCostAfter: change.impact.averageCostAfter,
      resultingShares,
      resultingAverageCost: allottedShares > 0 ? resultingCost / allottedShares : 0,
      note: change.impact.note ?? null,
      lots: change.transactions
        .filter((t) => (t.quantity ?? 0) > 0 && t.type !== 'SELL')
        .map((t) => ({
          ticker: t.ticker ?? (t.type === 'DEMERGER_ALLOTMENT' ? terms.resultingSymbol : terms.parentSymbol),
          type: t.type as string,
          quantity: t.quantity ?? 0,
          costBasis: t.costBasis ?? 0,
          acquisitionDate: t.acquisitionDate ? isoDay(t.acquisitionDate) : null,
        })),
    };
  }

  /** An unsaved action row, shaped exactly as `ingest` would store it. */
  private draftRow(n: NormalizedCorporateAction): CorporateAction {
    const now = new Date();
    return {
      id: 'draft',
      securityId: null,
      symbol: n.symbol,
      company: n.company ?? null,
      market: n.market ?? 'INDIA',
      actionType: n.actionType,
      announcementDate: null,
      declarationDate: null,
      recordDate: n.recordDate ?? null,
      exDate: n.exDate ?? null,
      effectiveDate: n.effectiveDate,
      paymentDate: null,
      processingDate: null,
      oldRatio: null,
      newRatio: null,
      cashAmount: null,
      currency: null,
      newSecurityId: null,
      newSymbol: n.newSymbol ?? null,
      newCompany: n.newCompany ?? null,
      details: (n.details ?? null) as Prisma.JsonValue,
      source: n.source,
      sourceUrl: n.sourceUrl ?? null,
      sourceReference: n.sourceReference ?? null,
      sources: null,
      status: 'DETECTED',
      confidenceScore: 100,
      hasConflict: false,
      conflicts: null,
      fingerprint: fingerprintOf(n),
      validationErrors: null,
      validatedAt: null,
      createdAt: now,
      updatedAt: now,
      createdBy: null,
      approvedBy: null,
      approvedAt: null,
      rejectionReason: null,
      notes: null,
    };
  }
}

function day(value: string): Date {
  const d = new Date(value.length <= 10 ? `${value}T00:00:00.000Z` : value);
  if (Number.isNaN(d.getTime())) throw new BadRequestException(`Invalid date: ${value}`);
  // Date-only, at UTC midnight, the way the engine stamps every action date.
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}
