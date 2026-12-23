/**
 * Demergers — the arithmetic, kept pure so it can be tested without a database.
 *
 * A demerger (an Indian NCLT scheme of arrangement, for example) hands every
 * holder of the parent on the record date shares of a RESULTING company, and
 * splits the parent's cost of acquisition between the two in the proportion
 * the scheme notifies. The parent may also change its ticker at the same time:
 * HEG Ltd demerged its graphite business into a new HEG Limited (HEGRAPHITE)
 * and the old listing continued as HEG Advanced Materials (HEGAM).
 *
 * ── What gets written, per client ──────────────────────────────────────────
 *
 * One row per parent LOT, not one row per position, because the lots are what
 * a capital-gains statement is built from. With lots L1..Ln held on the eve of
 * the record date (quantity q, unit cost c, acquired on d):
 *
 *   DEMERGER_COST_ADJUSTMENT  parent   −Σq   costBasis −Σqc       closes the lots
 *   DEMERGER_COST_ADJUSTMENT  parent'  +q    costBasis  qc×P%     one per lot, acquired d
 *   DEMERGER_ALLOTMENT        child    +q×r  costBasis  qc×R%     one per lot, acquired d
 *
 * `parent'` is the renamed symbol when there is one, so the same rows that
 * apportion the cost also carry the position across the rename. Every row has
 * `amount: 0`: no money moved, so nothing here is a flow for XIRR or MWRR.
 *
 * ── Why acquisition dates are kept, not reset ──────────────────────────────
 *
 * Section 2(42A) read with s.49(2C)/(2D): the holding period of shares in the
 * resulting company includes the period the parent shares were held, and the
 * cost of both is the original cost apportioned. Dating the allotment on the
 * record date would reclassify long-term lots as short-term and tax them at
 * the higher rate.
 *
 * ── Why two cost figures per row ───────────────────────────────────────────
 *
 * `costBasis` is the lot's apportioned TAX cost (FIFO, from the trades). The
 * performance reconstruction carries a different basis for bulk-import clients
 * (their 30-June close), and stamping the tax cost into it would make their
 * reconstructed cost jump on the record date. So each positive row also
 * carries `costFactor`, its share of whatever basis the parent position had;
 * the factors of one client's rows sum to exactly 1. A replay that removed the
 * parent's basis on the closing row re-spreads that same figure by factor, and
 * total cost is conserved in every engine whatever basis it runs on.
 */
import type { CorporateAction, Market } from '@prisma/client';
import { replayLots, type LotLedgerRow } from '../analytics/calculators/tax-lots';
import { LOT_TRANSFER_TYPES, shareDelta } from '../analytics/calculators/flows';
import { dec, sumOf, toNumber } from '../common/decimal';
import { tradeDay } from './dividend-entitlement';
import { normalize } from './ratio';
import type { ValidationFinding } from './corporate-action.types';
import type { PlannedTransaction } from './processors/processor.interface';

/** Cost percentages must sum to 100 within this. 27.6 + 72.4 is exact; a typed 33.33 + 66.67 is too. */
const PCT_TOLERANCE = 1e-6;
const SHARE_EPSILON = 1e-9;

// ── Terms ───────────────────────────────────────────────────────────────────

export interface DemergerTerms {
  /** Canonical symbol of the parent before the scheme ('HEG.NS'). */
  parentSymbol: string;
  /** The parent's symbol after the scheme, or null when it kept its ticker. */
  renamedParentSymbol: string | null;
  renamedParentCompany: string | null;
  resultingSymbol: string;
  resultingCompany: string | null;
  /** Record date. Holders at the close of the session BEFORE it are entitled (T+1: ex-date = record date). */
  recordDate: Date;
  /** First session the resulting company traded. Until then it has no market price. */
  listingDate: Date | null;
  /** Resulting-company shares per parent share. */
  entitlementRatio: number;
  /** Percent of the parent's cost that stays with the parent. */
  parentCostPct: number;
  /** Percent of the parent's cost that moves to the resulting company. */
  resultingCostPct: number;
  /**
   * Cash the scheme's trustee paid per FRACTIONAL resulting share, once known.
   * Fractions are aggregated, sold in the market and the proceeds distributed,
   * usually weeks after listing. Null until the desk enters it.
   */
  fractionCashPerShare: number | null;
  /** When that cash was paid. Defaults to the listing date, else the record date. */
  fractionPaymentDate: Date | null;
}

/** The parent's symbol from the record date on: the renamed one, or itself. */
export function parentSymbolAfter(terms: Pick<DemergerTerms, 'parentSymbol' | 'renamedParentSymbol'>): string {
  return terms.renamedParentSymbol ?? terms.parentSymbol;
}

/**
 * Reads a stored DEMERGER action's terms. The parent symbol is `symbol`, the
 * resulting company `newSymbol`, and everything specific to a demerger sits in
 * `details`, which is where the schema puts type-specific fields.
 */
export function demergerTermsOf(
  action: Pick<
    CorporateAction,
    'symbol' | 'newSymbol' | 'newCompany' | 'recordDate' | 'exDate' | 'effectiveDate' | 'details'
  >,
): DemergerTerms {
  const d = (action.details ?? {}) as Record<string, unknown>;
  return {
    parentSymbol: action.symbol,
    renamedParentSymbol: stringOrNull(d.renamedParentSymbol)?.toUpperCase() ?? null,
    renamedParentCompany: stringOrNull(d.renamedParentCompany),
    resultingSymbol: (action.newSymbol ?? '').trim().toUpperCase(),
    resultingCompany: action.newCompany ?? null,
    recordDate: action.recordDate ?? action.exDate ?? action.effectiveDate,
    listingDate: dateOrNull(d.listingDate),
    entitlementRatio: numberOr(d.entitlementRatio, NaN),
    parentCostPct: numberOr(d.parentCostPct, NaN),
    resultingCostPct: numberOr(d.resultingCostPct, NaN),
    fractionCashPerShare: typeof d.fractionCashPerShare === 'number' ? d.fractionCashPerShare : null,
    fractionPaymentDate: dateOrNull(d.fractionPaymentDate),
  };
}

/** The day the fractional cash is booked on. */
export function fractionPaymentDateOf(terms: DemergerTerms): Date {
  return terms.fractionPaymentDate ?? terms.listingDate ?? terms.recordDate;
}

/** Every rule a demerger's terms must meet before a single row is written. */
export function checkDemergerTerms(terms: DemergerTerms): ValidationFinding[] {
  const findings: ValidationFinding[] = [];
  const error = (code: string, field: string, message: string) =>
    findings.push({ code, severity: 'ERROR', field, message });

  if (!terms.resultingSymbol) {
    error('DEMERGER_RESULTING_MISSING', 'newSymbol', 'A demerger needs the resulting company’s symbol.');
  }
  const symbols = [terms.parentSymbol, terms.resultingSymbol, terms.renamedParentSymbol].filter(
    (s): s is string => !!s,
  );
  if (new Set(symbols).size !== symbols.length) {
    error(
      'DEMERGER_SYMBOLS_COLLIDE',
      'newSymbol',
      `Parent, renamed parent and resulting symbols must all differ (${symbols.join(', ')}).`,
    );
  }

  if (!(terms.entitlementRatio > 0) || !Number.isFinite(terms.entitlementRatio)) {
    error(
      'DEMERGER_RATIO_INVALID',
      'details.entitlementRatio',
      'Entitlement ratio must be a positive number of resulting shares per parent share.',
    );
  }

  const pctOk = (p: number) => Number.isFinite(p) && p >= 0 && p <= 100;
  if (!pctOk(terms.parentCostPct) || !pctOk(terms.resultingCostPct)) {
    error(
      'DEMERGER_COST_PCT_INVALID',
      'details.parentCostPct',
      'Parent and resulting cost percentages must each be between 0 and 100.',
    );
  } else if (Math.abs(terms.parentCostPct + terms.resultingCostPct - 100) > PCT_TOLERANCE) {
    error(
      'DEMERGER_COST_PCT_SUM',
      'details.parentCostPct',
      `Cost apportionment must total 100%; ${terms.parentCostPct} + ${terms.resultingCostPct} = ` +
        `${normalize(terms.parentCostPct + terms.resultingCostPct)}.`,
    );
  }

  if (terms.listingDate && terms.listingDate < terms.recordDate) {
    error(
      'DEMERGER_LISTING_BEFORE_RECORD',
      'details.listingDate',
      'The resulting company cannot list before the record date that created its shares.',
    );
  }
  if (terms.fractionCashPerShare !== null) {
    const paid = fractionPaymentDateOf(terms);
    if (!(terms.fractionCashPerShare >= 0) || !Number.isFinite(terms.fractionCashPerShare)) {
      error('DEMERGER_FRACTION_CASH_INVALID', 'details.fractionCashPerShare', 'Cash per fractional share must be zero or more.');
    }
    if (paid < terms.recordDate) {
      error('DEMERGER_FRACTION_PAID_EARLY', 'details.fractionPaymentDate', 'Fractional cash cannot be paid before the record date.');
    }
    if (paid.getTime() > Date.now()) {
      error(
        'DEMERGER_FRACTION_PAID_FUTURE',
        'details.fractionPaymentDate',
        'Fractional cash is booked when it is received; the payment date is in the future.',
      );
    }
  }

  if (!terms.listingDate) {
    findings.push({
      code: 'DEMERGER_LISTING_UNKNOWN',
      severity: 'WARNING',
      field: 'details.listingDate',
      message:
        'No listing date yet: the resulting company is valued at its apportioned cost until one is entered.',
    });
  }

  return findings;
}

// ── Eligibility: the parent's lots on the eve of the record date ────────────

export interface EveLot {
  quantity: number;
  unitCost: number;
  acquiredOn: Date;
}

export interface DemergerEligibility {
  /** Open FIFO lots at the close before the record date, oldest first. */
  lots: EveLot[];
  /** Σ lots.quantity. */
  shares: number;
  /** BLOCKED when the ledger cannot support the lots; nothing may be written for anyone. */
  status: 'OK' | 'BLOCKED';
  notes: string[];
}

/** The subset of a Transaction row the eligibility check reads. */
export interface DemergerLedgerRow extends LotLedgerRow {
  ticker: string | null;
}

/**
 * Reconstructs one client's parent lots as they stood when the stock went ex,
 * and refuses (BLOCKED) wherever the ledger cannot back them.
 *
 * Measured on trade days, exactly like dividend entitlement: a lot bought on a
 * trade day before the record date is in; one bought ON it is not.
 */
export function parentLotsOnEve(input: {
  /** The client's ledger rows. Other tickers are ignored. */
  rows: readonly DemergerLedgerRow[];
  terms: DemergerTerms;
  market: Market;
  /**
   * Shares the client holds in the parent TODAY (0 for a former holder), or
   * undefined when the client has no Holding row. Used to prove the ledger and
   * the holding agree; a position whose ledger does not add up to its holding
   * is never rebuilt, because a rebuild would write the ledger's wrong figure.
   */
  heldToday?: number;
  /** Shares the client holds today under the renamed symbol, which must be zero before the rename. */
  heldTodayRenamed?: number;
}): DemergerEligibility {
  const { terms, market } = input;
  const exDay = tradeDay(terms.recordDate, market);
  const parentRows = input.rows.filter(
    (r) => r.ticker === terms.parentSymbol && !LOT_TRANSFER_TYPES.has(r.type),
  );

  const notes: string[] = [];
  let blocked = false;
  const block = (note: string) => {
    blocked = true;
    notes.push(note);
  };

  const before = parentRows.filter((r) => tradeDay(r.date, market) < exDay);
  const replay = replayLots(before as LotLedgerRow[], { market });
  const lots: EveLot[] = replay.openLots
    .filter((l) => l.ticker === terms.parentSymbol && l.quantity > SHARE_EPSILON)
    .map((l) => ({ quantity: l.quantity, unitCost: l.unitCost, acquiredOn: l.acquiredOn }));
  const shares = normalize(lots.reduce((s, l) => s + l.quantity, 0));

  if (replay.unmatchedSales.length > 0) {
    const sold = normalize(replay.unmatchedSales.reduce((s, u) => s + u.quantity, 0));
    block(
      `Before the record date the ledger sells ${sold} more ${terms.parentSymbol} shares than it ever ` +
        'bought, so the open lots cannot be reconstructed. Fix the missing purchase first.',
    );
  }

  const sameDay = parentRows.filter((r) => tradeDay(r.date, market) === exDay && r.quantity);
  if (sameDay.length > 0) {
    block(
      `${sameDay.length} ${terms.parentSymbol} trade(s) are dated on the record date itself (${exDay}). ` +
        'Whether they are cum- or ex-entitlement cannot be told from the ledger; book the demerger by hand.',
    );
  }

  const after = parentRows.filter((r) => tradeDay(r.date, market) > exDay && r.quantity);
  if (terms.renamedParentSymbol && after.length > 0) {
    block(
      `${after.length} ${terms.parentSymbol} trade(s) after the record date are keyed to the OLD symbol. ` +
        `They belong to ${terms.renamedParentSymbol}; correct their ticker, then re-run.`,
    );
  }

  if (input.heldToday !== undefined) {
    // Today's holding must equal the eve's lots plus every trade since — the
    // same anchoring rule dividend entitlement uses, enforced strictly here
    // because this action rebuilds the position rather than paying cash on it.
    const since = after.reduce((s, r) => s + shareDelta(r), 0);
    const expected = normalize(shares + since);
    if (Math.abs(expected - input.heldToday) > 1e-6) {
      block(
        `The ledger accounts for ${expected} ${terms.parentSymbol} shares but the holding is ` +
          `${input.heldToday}. The position's ledger has drifted from its holding; reconcile it first.`,
      );
    }
  }

  if (terms.renamedParentSymbol && (input.heldTodayRenamed ?? 0) > SHARE_EPSILON) {
    block(
      `The client already holds ${terms.renamedParentSymbol} as a separate position; merge it into ` +
        `${terms.parentSymbol} before the rename can be applied.`,
    );
  }

  return { lots, shares, status: blocked ? 'BLOCKED' : 'OK', notes };
}

// ── The rows ────────────────────────────────────────────────────────────────

export type FractionalPolicy = 'RETAIN' | 'CASH_IN_LIEU' | 'ROUND_DOWN';

export interface DemergerClientPlan {
  transactions: PlannedTransaction[];
  /** Parent shares carried across (unchanged count). */
  parentShares: number;
  /** Resulting-company shares allotted. */
  resultingShares: number;
  /** Resulting-company entitlement that could not be issued as whole shares. */
  fractionalShares: number;
  /** Cash received for that fraction, when the trustee's rate is entered. 0 otherwise. */
  fractionCash: number;
  /** FIFO cost of the parent lots on the eve. */
  eveCost: number;
  /** Cost left with the parent after the scheme. */
  parentCost: number;
  /** Cost moved to the resulting company. */
  resultingCost: number;
}

/**
 * The rows for one client. Pure: lots and terms in, rows out.
 *
 * Throws if the arithmetic does not conserve cost, which can only mean a bug
 * here. A demerger must never create or destroy basis.
 */
export function planDemergerRows(input: {
  clientId: string;
  terms: DemergerTerms;
  lots: readonly EveLot[];
  /** Stamped on every row: the action's effective date (the record date). */
  date: Date;
  reference: string;
  fractionalPolicy: FractionalPolicy;
}): DemergerClientPlan {
  const { clientId, terms, date, reference } = input;
  const lots = input.lots.filter((l) => l.quantity > SHARE_EPSILON);
  const parentAfter = parentSymbolAfter(terms);
  const pp = dec(terms.parentCostPct).div(100);
  const rp = dec(terms.resultingCostPct).div(100);
  const costOf = (l: EveLot) => dec(l.quantity).mul(l.unitCost);

  const eveShares = toNumber(sumOf(lots.map((l) => l.quantity)));
  const eveCost = toNumber(lots.reduce((s, l) => s.add(costOf(l)), dec(0)));

  // Resulting shares per lot, before any rounding.
  const raw = lots.map((l) => toNumber(dec(l.quantity).mul(terms.entitlementRatio)));
  const rawTotal = toNumber(sumOf(raw));
  const wholeTotal = Math.floor(rawTotal + SHARE_EPSILON);
  const fractionalShares = normalize(rawTotal - wholeTotal);

  /**
   * Fractions. Once the trustee's cash per fractional share is known, the
   * entitlement is recorded as it happened: the fraction is ALLOTTED with
   * its lot (so it carries its apportioned cost and original date) and then
   * SOLD at that cash rate on the payment date. FIFO then reports the gain on
   * it like any other disposal, from the original acquisition date, and the
   * cash enters XIRR as the real money it is. Until then the policy applies:
   * RETAIN keeps the fraction, anything else issues whole shares only and
   * leaves the fraction's basis on them.
   */
  const sellFraction = terms.fractionCashPerShare !== null && fractionalShares > SHARE_EPSILON;
  const keepRaw = sellFraction || input.fractionalPolicy === 'RETAIN';
  const issuedTotal = keepRaw ? rawTotal : wholeTotal;

  // Rounding is a CLIENT-level matter (the scheme aggregates fractions across
  // a holder's whole entitlement), so the shortfall is taken off the newest
  // lots, leaving the oldest — the ones most likely to be sold first — whole.
  const issued = [...raw];
  let shortfall = rawTotal - issuedTotal;
  for (let i = issued.length - 1; i >= 0 && shortfall > SHARE_EPSILON; i--) {
    const cut = Math.min(shortfall, issued[i]);
    issued[i] -= cut;
    shortfall -= cut;
  }

  const ratioLabel = trim(terms.entitlementRatio);
  const transactions: PlannedTransaction[] = [];

  if (eveShares > SHARE_EPSILON) {
    transactions.push({
      clientId,
      ticker: terms.parentSymbol,
      type: 'DEMERGER_COST_ADJUSTMENT',
      quantity: -eveShares,
      price: null,
      amount: 0,
      date,
      costBasis: -eveCost,
      costFactor: null,
      acquisitionDate: null,
      description:
        `Demerger of ${terms.resultingSymbol} from ${terms.parentSymbol}: ${trim(eveShares)} shares ` +
        `(${lots.length} lot${lots.length === 1 ? '' : 's'}, cost ${trim(eveCost)}) closed for cost apportionment` +
        (terms.renamedParentSymbol ? ` and re-listed as ${terms.renamedParentSymbol}` : ''),
      reference,
    });
  }

  lots.forEach((lot, i) => {
    const lotCost = costOf(lot);
    const share = eveShares > 0 ? lot.quantity / eveShares : 0;
    const acquired = lot.acquiredOn.toISOString().slice(0, 10);

    transactions.push({
      clientId,
      ticker: parentAfter,
      type: 'DEMERGER_COST_ADJUSTMENT',
      quantity: lot.quantity,
      price: null,
      amount: 0,
      date,
      costBasis: toNumber(lotCost.mul(pp)),
      costFactor: pp.toNumber() * share,
      acquisitionDate: lot.acquiredOn,
      description:
        `Demerger cost apportionment: ${trim(lot.quantity)} ${parentAfter} acquired ${acquired} — ` +
        `${terms.parentCostPct}% of cost ${trim(lot.unitCost)} = ${trim(toNumber(pp.mul(lot.unitCost)))}/share`,
      reference,
    });

    if (issued[i] > SHARE_EPSILON) {
      transactions.push({
        clientId,
        ticker: terms.resultingSymbol,
        type: 'DEMERGER_ALLOTMENT',
        quantity: normalize(issued[i]),
        price: null,
        amount: 0,
        date,
        costBasis: toNumber(lotCost.mul(rp)),
        costFactor: rp.toNumber() * share,
        acquisitionDate: lot.acquiredOn,
        description:
          `Demerger allotment: ${trim(issued[i])} ${terms.resultingSymbol} for ${trim(lot.quantity)} ` +
          `${terms.parentSymbol} acquired ${acquired} (${ratioLabel}:1) — ${terms.resultingCostPct}% ` +
          `of cost, ${trim(toNumber(lotCost.mul(rp)))}; holding period from ${acquired}`,
        reference,
      });
    }
  });

  if (sellFraction) {
    const cash = toNumber(dec(fractionalShares).mul(terms.fractionCashPerShare!));
    transactions.push({
      clientId,
      ticker: terms.resultingSymbol,
      type: 'SELL',
      quantity: fractionalShares,
      price: terms.fractionCashPerShare,
      amount: cash,
      date: fractionPaymentDateOf(terms),
      costBasis: null,
      costFactor: null,
      acquisitionDate: null,
      description:
        `Cash in lieu of ${trim(fractionalShares)} fractional ${terms.resultingSymbol} from the ` +
        `${terms.parentSymbol} demerger, sold by the scheme trustee at ${trim(terms.fractionCashPerShare!)}/share`,
      reference,
    });
  }

  const parentCost = toNumber(lots.reduce((s, l) => s.add(costOf(l).mul(pp)), dec(0)));
  const resultingCost = toNumber(lots.reduce((s, l) => s.add(costOf(l).mul(rp)), dec(0)));

  const tolerance = Math.max(1e-6, eveCost * 1e-9);
  if (Math.abs(parentCost + resultingCost - eveCost) > tolerance) {
    throw new Error(
      `Demerger cost not conserved for client ${clientId}: ${parentCost} + ${resultingCost} ≠ ${eveCost}.`,
    );
  }
  const factorTotal = transactions.reduce((s, t) => s + (t.costFactor ?? 0), 0);
  if (lots.length > 0 && Math.abs(factorTotal - 1) > 1e-9) {
    throw new Error(`Demerger cost factors for client ${clientId} sum to ${factorTotal}, not 1.`);
  }

  return {
    transactions,
    parentShares: eveShares,
    // Shares HELD afterwards: a fraction sold for cash is no longer held.
    resultingShares: normalize(issued.reduce((s, q) => s + q, 0) - (sellFraction ? fractionalShares : 0)),
    fractionalShares,
    fractionCash: sellFraction ? normalize(fractionalShares * terms.fractionCashPerShare!) : 0,
    eveCost,
    parentCost,
    resultingCost,
  };
}

// ── Valuation bridge ────────────────────────────────────────────────────────

/** Resulting symbol → first listed trading day ('YYYY-MM-DD'), for every booked demerger. */
export type PreListingWindows = Map<string, string>;

/**
 * Loads the window in which each demerged company existed in clients' books
 * but had no market price. Only PROCESSED actions count: an unbooked demerger
 * has put no shares anywhere. A demerger with no listing date yet is open-ended
 * (the resulting company has not listed), represented as '9999-12-31'.
 */
export async function loadPreListingWindows(db: {
  corporateAction: {
    findMany(args: unknown): Promise<Array<{ newSymbol: string | null; details: unknown }>>;
  };
}): Promise<PreListingWindows> {
  const rows = await db.corporateAction.findMany({
    where: { actionType: 'DEMERGER', status: 'PROCESSED', newSymbol: { not: null } },
    select: { newSymbol: true, details: true },
  });

  const windows: PreListingWindows = new Map();
  for (const r of rows) {
    if (!r.newSymbol) continue;
    const listing = dateOrNull((r.details as Record<string, unknown> | null)?.listingDate);
    windows.set(r.newSymbol.trim().toUpperCase(), listing ? isoDay(listing) : '9999-12-31');
  }
  return windows;
}

/** True when `symbol` is a demerged company that had not yet listed on `asOf`'s day. */
export function isPreListing(windows: PreListingWindows, symbol: string, asOf: Date): boolean {
  const listing = windows.get(symbol.trim().toUpperCase());
  return listing !== undefined && isoDay(asOf) < listing;
}

// ── helpers ─────────────────────────────────────────────────────────────────

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function stringOrNull(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

function numberOr(v: unknown, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function dateOrNull(v: unknown): Date | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
  if (typeof v !== 'string' || !v) return null;
  const d = new Date(v.length <= 10 ? `${v}T00:00:00.000Z` : v);
  return Number.isNaN(d.getTime()) ? null : d;
}

function trim(n: number): string {
  return Number.isInteger(n) ? String(n) : String(normalize(n));
}
