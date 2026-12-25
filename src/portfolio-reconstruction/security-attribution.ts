import { CashFlow } from '../analytics/calculators/xirr';
import {
  LedgerEntry,
  rowsBetweenValuations,
  valuationCutoff,
  valuedWindowFlows,
} from '../analytics/calculators/flows';
import { positionWindowReturn } from '../watchlist/client-portfolio-watchlist.service';

/**
 * Security-level attribution over one reporting window: what each holding
 * made or lost, and how much of the book's return that was.
 *
 * ── Gain ──────────────────────────────────────────────────────────────────
 * Per security, over the window:
 *
 *     Net Gain = (Closing − Opening) − Net Purchases + Income
 *
 * where Net Purchases is buys less sale proceeds and Income is the dividends
 * received. Both come from the SAME rule the book's own return is solved on
 * (`valuedWindowFlows`, transactional method, valuation-bounded), applied to
 * each security's rows. That rule is linear in the rows (same-day netting only
 * sums), so partitioning the ledger by symbol partitions the book's flows
 * exactly: the securities' gains plus the ticker-less rows (fees charged to the
 * account rather than to a trade) add up to the sheet's Net Gain to the paisa.
 * `residual` reports any difference, and the spec pins it at zero.
 *
 * Every security that touched the window is included, not just the ones held
 * at its close: a name sold at a loss in the middle of the quarter is a
 * detractor of that quarter, and leaving it out is how a contribution table
 * stops adding up.
 *
 * ── Contribution ──────────────────────────────────────────────────────────
 * Contribution = Net Gain ÷ the book's capital base, where the base is the
 * Modified Dietz one: holdings at the open plus each flow weighted by the share
 * of the window it was invested for. With no flows that is opening weight ×
 * return, so a 10% position that rose 10% contributed 1%; with flows, fresh
 * capital widens the base instead of reading as performance. This is the
 * watchlist's contribution method (ClientPortfolioWatchlistService.attribute),
 * extended to any window and to sold-out names.
 *
 * Avg Weight is the security's own Dietz capital over the book's, i.e. its
 * time-weighted share of the capital at work over the window. Period Return is
 * the position's money-weighted return over the span it was held, the same
 * figure the client watchlist shows (`positionWindowReturn`).
 *
 * ── Bridge ────────────────────────────────────────────────────────────────
 * The same Net Gain split by where it came from instead of by security:
 *
 *     Net Gain = Change in Unrealized P&L + Realized P&L + Income − Fees
 *                + Adjustments
 *
 * Realized P&L is sale proceeds less the average cost of what was sold, read
 * off each symbol's cost at the two valuations. A cost that moved with nothing
 * sold (a basis corrected between two snapshots) is an adjustment, not a
 * realized gain.
 */

/** Types counted as income received rather than as a sale. */
const INCOME_TYPES = new Set(['DIVIDEND', 'SPECIAL_DIVIDEND']);

/** Types that give up shares for cash, and so realize a gain or a loss. */
const DISPOSAL_TYPES = new Set(['SELL', 'DELISTING_SETTLEMENT', 'CASH_IN_LIEU']);

/** Types that carry cost from one symbol to another with no money changing hands. */
const COST_TRANSFER_TYPES = new Set([
  'DEMERGER_COST_ADJUSTMENT',
  'DEMERGER_ALLOTMENT',
  'TICKER_CHANGE',
  'MERGER',
  'ACQUISITION',
]);

export interface AttributionPosition {
  ticker: string;
  marketValue: number;
  /** Total cost. The bridge is withheld when any position lacks it. */
  costBasisTotal?: number;
  sector?: string | null;
}

export type AttributionLedgerRow = LedgerEntry & { ticker: string | null };

/** One account's side of the window. A client is one account; a household, one per member. */
export interface AttributionAccount {
  opening: ReadonlyArray<AttributionPosition>;
  closing: ReadonlyArray<AttributionPosition>;
  openingHoldingsValue: number;
  closingHoldingsValue: number;
  /** Every row that might fall in the window; the valuation bounds are applied here. */
  ledger: ReadonlyArray<AttributionLedgerRow>;
  /** See isBulkImportClient: decides whether a 1-July BUY is an import artifact. */
  isHouseBaseline: boolean;
  /**
   * Set for a household member that joined mid-window (FamilyPerformanceService
   * `lateEntrantDate`). Its holdings arrive as capital on this date, exactly as
   * the household's flow series books them, so they carry no gain here either.
   */
  entryDate?: Date;
}

export interface SecurityAttributionRow {
  symbol: string;
  sector: string | null;
  openingValue: number;
  closingValue: number;
  /** Buys − sale proceeds inside the window (income excluded). */
  netPurchases: number;
  /** Dividends received inside the window. */
  income: number;
  /** (Closing − Opening) − Net Purchases + Income. */
  gain: number;
  /** Time-weighted share of the book's capital (fraction). Null when not positive. */
  avgWeight: number | null;
  /** Money-weighted return over the span held (fraction). Null when there is nothing to measure. */
  returnPct: number | null;
  /** Gain ÷ the book's capital base (fraction). Null when the base is not positive. */
  contribution: number | null;
  /** Held at the open and at the close, bought in the window, or sold out of it. */
  status: 'held' | 'bought' | 'sold';
}

/** The window's Net Gain by source. The parts add up to `netGain` exactly. */
export interface GainBridge {
  /** Unrealized P&L at the close less unrealized P&L at the open. */
  unrealizedChange: number;
  /** Sale proceeds less the average cost of the shares sold. */
  realized: number;
  /** Dividends received. */
  income: number;
  /** Fees and charges, as a positive amount. */
  fees: number;
  /** What the four above leave: cost restated between the two valuations. */
  adjustments: number;
  netGain: number;
}

export interface SecurityAttribution {
  from: Date;
  to: Date;
  periodDays: number;
  /** Modified Dietz capital base; null when it is not positive (nothing at work). */
  capitalBase: number | null;
  /** Closing − opening − net flows for the whole book: the sheet's Net Gain. */
  portfolioGain: number;
  /** Σ securities' gains. */
  securitiesGain: number;
  /** Gain from rows booked without a symbol (account-level fees and charges). */
  unattributedGain: number;
  /** portfolioGain − securitiesGain − unattributedGain. Zero when the books tie. */
  residual: number;
  /** portfolioGain by source. Null when a valuation carries no cost. */
  bridge: GainBridge | null;
  /** portfolioGain ÷ capitalBase: the sum of every contribution. */
  totalContribution: number | null;
  /** Every security that touched the window, by gain, highest first. */
  rows: SecurityAttributionRow[];
  /** Up to five securities with a positive gain, largest first. */
  top: SecurityAttributionRow[];
  /** Up to five securities with a negative gain, largest loss first. */
  bottom: SecurityAttributionRow[];
}

const sumAmounts = (flows: ReadonlyArray<CashFlow>) => flows.reduce((s, f) => s + f.amount, 0);

export function attributeSecurities(input: {
  from: Date;
  to: Date;
  accounts: ReadonlyArray<AttributionAccount>;
  now?: Date;
  /** How many contributors and detractors to list. */
  limit?: number;
}): SecurityAttribution {
  const { from, to, accounts } = input;
  const now = input.now ?? new Date();
  const limit = input.limit ?? 5;

  const openedThrough = valuationCutoff(from, now);
  const closedThrough = valuationCutoff(to, now);
  /**
   * Flows are time-weighted over the span the BOOK had capital at work: from
   * the window's open when it had an opening value, from its first flow when
   * it was funded inside the window. The same rule the headline de-annualizes
   * by (capitalStartDate). Weighting from the window's open instead shrinks a
   * mid-window-funded book's base towards zero: on live data a book with a
   * -2.08% period MWRR summed to -44% of contributions.
   */
  let span = 0;
  let capitalFrom = from;
  const invested = (f: CashFlow) =>
    span > 0 ? Math.min(1, (to.getTime() - f.date.getTime()) / span) : 1;
  const dietz = (opening: number, flows: ReadonlyArray<CashFlow>) =>
    opening - flows.reduce((s, f) => s + f.amount * invested(f), 0);

  const windowFlows = (rows: ReadonlyArray<AttributionLedgerRow>, isHouseBaseline: boolean) =>
    valuedWindowFlows([...rows], 'TRANSACTIONAL', from, to, undefined, isHouseBaseline, now);

  interface Acc {
    symbol: string;
    sector: string | null;
    opening: number;
    closing: number;
    flows: CashFlow[];
    income: number;
    /** The parts a money-weighted return can be solved on (late entrants excluded). */
    measuredOpening: number;
    measuredClosing: number;
    ledgers: Array<{ rows: LedgerEntry[]; isHouseBaseline: boolean }>;
  }
  const bySymbol = new Map<string, Acc>();
  const acc = (symbol: string): Acc => {
    let a = bySymbol.get(symbol);
    if (!a) {
      a = {
        symbol,
        sector: null,
        opening: 0,
        closing: 0,
        flows: [],
        income: 0,
        measuredOpening: 0,
        measuredClosing: 0,
        ledgers: [],
      };
      bySymbol.set(symbol, a);
    }
    return a;
  };

  let bookOpening = 0;
  let bookClosing = 0;
  const bookFlows: CashFlow[] = [];
  const unattributedFlows: CashFlow[] = [];

  let costed = true;
  let unrealizedChange = 0;
  let realized = 0;
  let income = 0;
  let fees = 0;

  for (const account of accounts) {
    bookOpening += account.openingHoldingsValue;
    bookClosing += account.closingHoldingsValue;

    const late = account.entryDate !== undefined;

    for (const p of account.opening) {
      const a = acc(p.ticker);
      a.opening += p.marketValue;
      if (!late) a.measuredOpening += p.marketValue;
      a.sector ??= p.sector || null;
    }
    for (const p of account.closing) {
      const a = acc(p.ticker);
      a.closing += p.marketValue;
      a.sector = p.sector || a.sector;
      if (late) {
        // Arrives as capital on its entry date, as in the household series.
        const arrival = { date: account.entryDate!, amount: -p.marketValue };
        a.flows.push(arrival);
        bookFlows.push(arrival);
      } else {
        a.measuredClosing += p.marketValue;
      }
    }

    // A late entrant arrives at its closing value, so its holdings add no gain.
    const costChange = new Map<string, number>();
    const restate = (positions: ReadonlyArray<AttributionPosition>, sign: 1 | -1) => {
      for (const p of positions) {
        if (p.costBasisTotal === undefined) {
          costed = false;
          continue;
        }
        unrealizedChange += sign * (p.marketValue - p.costBasisTotal);
        costChange.set(p.ticker, (costChange.get(p.ticker) ?? 0) + sign * p.costBasisTotal);
      }
    };
    if (!late) {
      restate(account.closing, 1);
      restate(account.opening, -1);
    }

    const byTicker = new Map<string | null, AttributionLedgerRow[]>();
    for (const r of account.ledger) {
      const key = r.ticker || null;
      const list = byTicker.get(key) ?? [];
      list.push(r);
      byTicker.set(key, list);
    }

    // Cost only balances across all the symbols a scheme touched, so they are read together.
    const schemes = { sold: false, gain: 0 };

    for (const [ticker, rows] of byTicker) {
      const flows = windowFlows(rows, account.isHouseBaseline);
      bookFlows.push(...flows);
      const inWindow = rowsBetweenValuations(rows, to, openedThrough, closedThrough);
      const paid = (match: (type: string) => boolean) =>
        inWindow.filter((r) => match(r.type)).reduce((s, r) => s + Math.abs(r.amount), 0);
      const received = paid((type) => INCOME_TYPES.has(type));
      const charged = paid((type) => type === 'FEES');
      income += received;
      fees += charged;
      if (ticker === null) {
        unattributedFlows.push(...flows);
        continue;
      }
      if (inWindow.length === 0 && !bySymbol.has(ticker)) continue;

      // Sales less purchases, plus the change in cost: proceeds less the cost of what was sold.
      const soldGain = sumAmounts(flows) - received + charged + (costChange.get(ticker) ?? 0);
      const sold = inWindow.some((r) => DISPOSAL_TYPES.has(r.type));
      if (inWindow.some((r) => COST_TRANSFER_TYPES.has(r.type))) {
        schemes.gain += soldGain;
        schemes.sold ||= sold;
      } else if (sold) {
        realized += soldGain;
      }

      const a = acc(ticker);
      a.flows.push(...flows);
      a.income += received;
      if (!late) a.ledgers.push({ rows, isHouseBaseline: account.isHouseBaseline });
    }
    if (schemes.sold) realized += schemes.gain;
  }

  if (bookOpening <= 0) {
    const first = bookFlows
      .filter((f) => f.amount !== 0)
      .reduce<Date | null>((min, f) => (min === null || f.date < min ? f.date : min), null);
    if (first && first > from) capitalFrom = first;
  }
  span = to.getTime() - capitalFrom.getTime();

  const bookBase = dietz(bookOpening, bookFlows);
  const capitalBase = bookBase > 0 ? bookBase : null;
  const portfolioGain = bookClosing - bookOpening + sumAmounts(bookFlows);
  const unattributedGain = sumAmounts(unattributedFlows);

  const rows: SecurityAttributionRow[] = [...bySymbol.values()].map((a) => {
    const netFlows = -sumAmounts(a.flows);
    const gain = a.closing - a.opening - netFlows;
    const ownBase = dietz(a.opening, a.flows);

    const measured =
      a.measuredOpening > 0 || a.ledgers.length > 0
        ? positionWindowReturn({
            from,
            to,
            openingValue: a.measuredOpening,
            closingValue: a.measuredClosing,
            ledgers: a.ledgers,
            openedThrough,
            closedThrough,
          })
        : null;

    return {
      symbol: a.symbol,
      sector: a.sector,
      openingValue: a.opening,
      closingValue: a.closing,
      netPurchases: netFlows + a.income,
      income: a.income,
      gain,
      avgWeight: capitalBase !== null && ownBase > 0 ? ownBase / capitalBase : null,
      returnPct: measured?.returnPct != null ? measured.returnPct / 100 : null,
      contribution: capitalBase !== null ? gain / capitalBase : null,
      status: a.opening > 0 && a.closing > 0 ? 'held' : a.closing > 0 ? 'bought' : 'sold',
    };
  });

  // Drop symbols with nothing in them at all (a zero-value row in a snapshot).
  const material = rows
    .filter((r) => r.openingValue !== 0 || r.closingValue !== 0 || r.gain !== 0 || r.netPurchases !== 0)
    .sort((a, b) => b.gain - a.gain || a.symbol.localeCompare(b.symbol));

  const securitiesGain = material.reduce((s, r) => s + r.gain, 0);

  return {
    from,
    to,
    periodDays: Math.max(1, Math.round((to.getTime() - from.getTime()) / 86_400_000)),
    capitalBase,
    portfolioGain,
    securitiesGain,
    unattributedGain,
    residual: portfolioGain - securitiesGain - unattributedGain,
    bridge: costed
      ? {
          unrealizedChange,
          realized,
          income,
          fees,
          adjustments: portfolioGain - unrealizedChange - realized - income + fees,
          netGain: portfolioGain,
        }
      : null,
    totalContribution: capitalBase !== null ? portfolioGain / capitalBase : null,
    rows: material,
    top: material.filter((r) => r.gain > 0).slice(0, limit),
    bottom: material
      .filter((r) => r.gain < 0)
      .reverse()
      .slice(0, limit),
  };
}
