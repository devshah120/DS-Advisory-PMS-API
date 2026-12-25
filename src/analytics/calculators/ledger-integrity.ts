import {
  INCEPTION_DATE,
  RebaseLedgerEntry,
  isBulkImportClient,
  isImportArtifact,
  shareDelta,
} from './flows';

/**
 * Two questions an account's return depends on, answered from its own records:
 * when did its money arrive, and does the ledger account for what it holds?
 *
 * Both are pure functions over the same three inputs (the ledger, the stored
 * 30-June baseline and the holdings), so the Clients list and the Performance
 * sheet reach one answer for one account. They used to be asked separately,
 * and an account five days old read "n/a" on one screen and -73.42% on the other.
 */

const DAY_MS = 86_400_000;
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** The stored opening position, when the account has one. */
export interface StoredBaseline {
  baselineDate: Date;
  holdings: ReadonlyArray<{ ticker: string; quantity: number; averageCost: number }>;
}

export interface HeldPosition {
  ticker: string;
  quantity: number;
  averageCost: number;
  currentPrice?: number;
}

/**
 * The calendar day a ledger row was traded on.
 *
 * Indian trades are stored at IST midnight, 18:30 UTC on the day before, and
 * everything else at UTC midnight or an actual timestamp. Only the exact
 * 18:30:00.000 stamp is read as IST, so a US trade logged in the evening keeps
 * its own date.
 */
export function tradeDay(d: Date): Date {
  const istMidnight =
    d.getUTCHours() === 18 && d.getUTCMinutes() === 30 && d.getUTCSeconds() === 0 && d.getUTCMilliseconds() === 0;
  return istMidnight ? new Date(utcDay(d).getTime() + DAY_MS) : utcDay(d);
}

/**
 * Shares per ticker as the records alone explain them, at the end of `through`
 * (or with every row entered). The same opening book, date bound and
 * import-artifact rule as PortfolioReconstructionService.
 */
function recordedShares(
  ledger: ReadonlyArray<RebaseLedgerEntry>,
  baseline: StoredBaseline | null | undefined,
  through?: Date,
): Map<string, number> {
  const bulkImport = isBulkImportClient({ baselineDate: baseline?.baselineDate });
  const end = through ? utcDay(through).getTime() + DAY_MS : Infinity;
  const shares = new Map<string, number>();
  for (const h of baseline?.holdings ?? []) shares.set(h.ticker, (shares.get(h.ticker) ?? 0) + h.quantity);
  for (const r of ledger) {
    if (!r.ticker || r.date.getTime() >= end) continue;
    if (baseline && r.date <= baseline.baselineDate) continue;
    if (isImportArtifact(r, bulkImport)) continue;
    const delta = shareDelta(r);
    if (delta !== 0) shares.set(r.ticker, (shares.get(r.ticker) ?? 0) + delta);
  }
  return shares;
}

/* ── Funded inception ───────────────────────────────────────────────────── */

export interface FundedInception {
  /** The day the money arrived: 30-Jun-2026 for a book already held then, else the first trade. */
  fundedOn: Date;
  /**
   * The valuation the account's history opens on. The 30-June close for a book
   * held then; otherwise the close before the first trade, so the first day's
   * own move is inside the window.
   */
  floor: Date;
  /** True when the account held positions at the house's 30-June opening. */
  heldAtHouseOpen: boolean;
}

/**
 * When this account's capital arrived, or null when none has.
 *
 * Read from the money rather than from `Client.inceptionDate`. That field is
 * the mandate's typed start and drives the first fee; an account opened in June
 * and funded in December has a June mandate and no history before December.
 */
export function fundedInception(
  ledger: ReadonlyArray<RebaseLedgerEntry>,
  baseline?: StoredBaseline | null,
): FundedInception | null {
  // An opening position imported as of a later date: history starts there.
  if (baseline && baseline.baselineDate > INCEPTION_DATE && baseline.holdings.some((h) => h.quantity > 0)) {
    const day = utcDay(baseline.baselineDate);
    return { fundedOn: day, floor: day, heldAtHouseOpen: false };
  }

  const opening = recordedShares(ledger, baseline, INCEPTION_DATE);
  if ([...opening.values()].some((q) => q > 0)) {
    return { fundedOn: INCEPTION_DATE, floor: INCEPTION_DATE, heldAtHouseOpen: true };
  }

  const bulkImport = isBulkImportClient({ baselineDate: baseline?.baselineDate });
  const firstDay = INCEPTION_DATE.getTime() + DAY_MS;
  let first: Date | null = null;
  for (const r of ledger) {
    // Money arrives with the first shares bought, not with a fee or a dividend.
    if (r.date.getTime() < firstDay || r.amount === 0 || shareDelta(r) <= 0) continue;
    if (isImportArtifact(r, bulkImport)) continue;
    if (first === null || r.date < first) first = r.date;
  }
  if (first === null) return null;
  return {
    fundedOn: tradeDay(first),
    floor: new Date(Math.max(utcDay(first).getTime() - DAY_MS, INCEPTION_DATE.getTime())),
    heldAtHouseOpen: false,
  };
}

/** Several accounts measured as one start when the first of them was funded. */
export function earliestFunding(all: ReadonlyArray<FundedInception | null>): FundedInception | null {
  return all.reduce<FundedInception | null>(
    (min, f) => (f && (!min || f.fundedOn < min.fundedOn) ? f : min),
    null,
  );
}

/* ── Integrity ──────────────────────────────────────────────────────────── */

export interface LedgerIntegrity {
  /** Quantity × average cost of everything held. */
  holdingsCost: number;
  /** Cost of the shares the records and the holdings disagree about, either way round. */
  unexplainedCost: number;
}

/**
 * How much of what the account holds its own records cannot explain.
 *
 * Measured in shares and priced at cost, because that is where the damage is
 * done: a position with no recorded purchase is in the closing value with no
 * money having paid for it, and a recorded purchase that is no longer held has
 * money in with nothing to show for it. Either makes the return meaningless,
 * one hugely positive and the other a loss nobody took.
 */
export function ledgerIntegrity(
  ledger: ReadonlyArray<RebaseLedgerEntry>,
  holdings: ReadonlyArray<HeldPosition>,
  baseline?: StoredBaseline | null,
): LedgerIntegrity {
  const recorded = recordedShares(ledger, baseline);
  const held = new Map<string, number>();
  const unitCost = new Map<string, number>();

  const bought = new Map<string, { quantity: number; cost: number }>();
  for (const r of ledger) {
    if (r.type !== 'BUY' || !r.ticker || !r.quantity) continue;
    const b = bought.get(r.ticker) ?? { quantity: 0, cost: 0 };
    b.quantity += r.quantity;
    b.cost += Math.abs(r.amount);
    bought.set(r.ticker, b);
  }
  for (const [ticker, b] of bought) unitCost.set(ticker, b.cost / b.quantity);
  for (const h of baseline?.holdings ?? []) if (h.averageCost > 0) unitCost.set(h.ticker, h.averageCost);

  let holdingsCost = 0;
  for (const h of holdings) {
    held.set(h.ticker, (held.get(h.ticker) ?? 0) + h.quantity);
    holdingsCost += h.quantity * h.averageCost;
    const unit = h.averageCost > 0 ? h.averageCost : h.currentPrice;
    if (unit) unitCost.set(h.ticker, unit);
  }

  let unexplainedCost = 0;
  for (const ticker of new Set([...recorded.keys(), ...held.keys()])) {
    const gap = Math.abs((held.get(ticker) ?? 0) - (recorded.get(ticker) ?? 0));
    unexplainedCost += gap * (unitCost.get(ticker) ?? 0);
  }
  return { holdingsCost, unexplainedCost };
}

/**
 * Share of the book's cost that may be unexplained before its return is
 * withheld. A fractional share or a rounding difference passes; at 1% the
 * return can be out by about a percentage point, which is no longer a figure
 * to publish.
 */
export const INTEGRITY_TOLERANCE = 0.01;

export function isLedgerIncomplete(i: LedgerIntegrity | null | undefined): boolean {
  if (!i || i.unexplainedCost < 1) return false;
  return i.unexplainedCost > INTEGRITY_TOLERANCE * i.holdingsCost;
}

/** Accounts measured as one. `factor` converts each account's currency when they differ. */
export function combineIntegrity(
  parts: ReadonlyArray<{ integrity?: LedgerIntegrity | null; factor?: number }>,
): LedgerIntegrity {
  return parts.reduce<LedgerIntegrity>(
    (sum, { integrity, factor = 1 }) => ({
      holdingsCost: sum.holdingsCost + (integrity?.holdingsCost ?? 0) * factor,
      unexplainedCost: sum.unexplainedCost + (integrity?.unexplainedCost ?? 0) * factor,
    }),
    { holdingsCost: 0, unexplainedCost: 0 },
  );
}
