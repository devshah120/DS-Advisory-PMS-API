import { growthFactor, growthToClose, movedOn } from './growth';
import { LedgerIntegrity, isLedgerIncomplete } from './ledger-integrity';
import { CashFlow, capitalStartDate, periodMwrr, xirr } from './xirr';

/**
 * XIRR as every screen may show it.
 *
 * `xirr()` answers a question about numbers; this decides whether the answer
 * is fit to print. The Clients list, the client and household Performance
 * sheets, the review pack and the Global view all go through here, so none can
 * annualize an account another has refused to.
 */

/** Calendar days of funded history below which an annual rate is not quoted. */
export const MIN_XIRR_DAYS = 30;

export type XirrGap = 'SHORT_HISTORY' | 'INCOMPLETE_LEDGER' | 'NO_CAPITAL' | 'NO_SOLUTION';

export const XIRR_GAP_NOTE: Record<XirrGap, string> = {
  SHORT_HISTORY: `Requires ≥ ${MIN_XIRR_DAYS} days of history; showing simple return instead`,
  INCOMPLETE_LEDGER: 'Incomplete cash ledger',
  NO_CAPITAL: 'No capital recorded in this period',
  NO_SOLUTION: 'The cash flows have no solution',
};

export interface MeasuredXirr {
  /** XIRR per annum (fraction), or null with `gap` saying why. */
  annualized: number | null;
  /** The money-weighted return over the span itself, not annualized (fraction). */
  periodReturn: number | null;
  gap: XirrGap | null;
  /** `gap` in words, for a tooltip. */
  note: string | null;
  /** Calendar days from the money arriving to the close. */
  fundedDays: number | null;
  /** The solver's own explanation, when it had no answer. */
  solverReason?: string;
}

/**
 * `flows` ends with the terminal value on `to`, as buildFlows and the window
 * engines construct it.
 */
export function measureXirr(
  flows: ReadonlyArray<CashFlow>,
  to: Date,
  opts: {
    /** The opening valuation's date, when the first flow is one. */
    openedOn?: Date;
    /** The day the account's money first arrived (see fundedInception). */
    fundedOn?: Date | null;
    integrity?: LedgerIntegrity | null;
  } = {},
): MeasuredXirr {
  // A row the live book already holds but dated ahead is priced into the close.
  const series = flows.map((f) => (f.date > to ? { ...f, date: to } : f));
  const interior = series.slice(0, -1);
  const terminal = series.length ? series[series.length - 1].amount : 0;

  const incomplete = isLedgerIncomplete(opts.integrity);
  const capitalFrom = capitalStartDate(interior);
  if (!capitalFrom) {
    // Positions with no money recorded behind them are a gap in the ledger, not an empty account.
    const gap: XirrGap = incomplete ? 'INCOMPLETE_LEDGER' : 'NO_CAPITAL';
    return { annualized: null, periodReturn: null, gap, note: XIRR_GAP_NOTE[gap], fundedDays: null };
  }
  const since = opts.fundedOn && opts.fundedOn > capitalFrom ? opts.fundedOn : capitalFrom;
  const fundedDays = Math.max(0, Math.round((to.getTime() - since.getTime()) / 86_400_000));

  const solved = xirr(series);
  const rate = solved.status === 'ok' ? solved.rate : null;

  const growth = movedOn(interior, to)
    ? growthToClose(interior, terminal, to, opts.openedOn)
    : rate === null
      ? growthFactor(interior, terminal, to)
      : null;
  const periodReturn = growth !== null ? growth - 1 : rate !== null ? periodMwrr(rate, capitalFrom, to) : null;

  const gap: XirrGap | null = incomplete
    ? 'INCOMPLETE_LEDGER'
    : fundedDays < MIN_XIRR_DAYS
      ? 'SHORT_HISTORY'
      : rate === null
        ? 'NO_SOLUTION'
        : null;

  return {
    annualized: gap === null ? rate : null,
    periodReturn,
    gap,
    note: gap ? XIRR_GAP_NOTE[gap] : null,
    fundedDays,
    solverReason: periodReturn === null && solved.status === 'no-solution' ? solved.reason : undefined,
  };
}
