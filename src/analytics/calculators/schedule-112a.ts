import { RealizedGainRow } from './tax-lots';

/**
 * ITR Schedule 112A — long-term gains on listed equity, one line per lot.
 *
 * The columns are the Income Tax portal's, in its order, and each is derived
 * the way the schedule defines it:
 *
 *   Full value of consideration       = units × sale price
 *   Total FMV                         = units × FMV per unit on 31-01-2018
 *   Cost without indexation           = higher of (actual cost) and
 *                                       (lower of full value and total FMV)
 *                                       for units acquired before 1-Feb-2018;
 *                                       actual cost otherwise
 *   Total deductions                  = cost without indexation + expenditure
 *   Balance                           = full value − total deductions
 *
 * "Cost without indexation" is the lot engine's grandfathered basis: the
 * same max(actual, min(FMV, sale)) the engine applies per share, so the
 * schedule and the capital-gains statement cannot disagree.
 *
 * Only s.112A rows appear: long-term, Indian listed equity or equity-oriented
 * units. Gold, silver, debt and international ETFs are s.112 assets and are
 * reported elsewhere on the return.
 */

export interface Schedule112ARow {
  ticker: string;
  isin: string | null;
  name: string;
  acquiredOn: Date;
  soldOn: Date;
  quantity: number;
  salePricePerShare: number;
  fullValueOfConsideration: number;
  costWithoutIndexation: number;
  costOfAcquisition: number;
  /** Null (blank on the schedule) when acquired on or after 1-Feb-2018. */
  fmvPerShare: number | null;
  totalFmv: number | null;
  /**
   * Brokerage and charges on the sale, excluding STT. Always 0 today: the
   * ledger books trades at quantity × rate with charges excluded (see the
   * contract-note import), so there is no separate charge to deduct.
   */
  transferExpenditure: number;
  totalDeductions: number;
  balance: number;
  /** Acquired before 1-Feb-2018 but no FMV on file — costed at actual cost. */
  fmvRequired: boolean;
}

export interface Schedule112ATotals {
  quantity: number;
  fullValueOfConsideration: number;
  costWithoutIndexation: number;
  costOfAcquisition: number;
  totalFmv: number;
  transferExpenditure: number;
  totalDeductions: number;
  balance: number;
}

export function isSchedule112ARow(row: RealizedGainRow): boolean {
  return row.term === 'LONG' && row.taxCategory === 'EQUITY';
}

export function schedule112ARows(
  rows: RealizedGainRow[],
  describe: (ticker: string) => { isin: string | null; name: string },
): Schedule112ARow[] {
  return rows.filter(isSchedule112ARow).map((r) => {
    const { isin, name } = describe(r.ticker);
    const costOfAcquisition = r.originalCostPerShare * r.quantity;
    const transferExpenditure = 0;
    const totalDeductions = r.costBasis + transferExpenditure;
    return {
      ticker: r.ticker,
      isin,
      name,
      acquiredOn: r.acquiredOn,
      soldOn: r.soldOn,
      quantity: r.quantity,
      salePricePerShare: r.proceedsPerShare,
      fullValueOfConsideration: r.proceeds,
      costWithoutIndexation: r.costBasis,
      costOfAcquisition,
      fmvPerShare: r.fmvPerShare,
      totalFmv: r.fmvPerShare === null ? null : r.fmvPerShare * r.quantity,
      transferExpenditure,
      totalDeductions,
      balance: r.proceeds - totalDeductions,
      fmvRequired: r.fmvRequired,
    };
  });
}

export function schedule112ATotals(rows: Schedule112ARow[]): Schedule112ATotals {
  return rows.reduce<Schedule112ATotals>(
    (t, r) => ({
      quantity: t.quantity + r.quantity,
      fullValueOfConsideration: t.fullValueOfConsideration + r.fullValueOfConsideration,
      costWithoutIndexation: t.costWithoutIndexation + r.costWithoutIndexation,
      costOfAcquisition: t.costOfAcquisition + r.costOfAcquisition,
      totalFmv: t.totalFmv + (r.totalFmv ?? 0),
      transferExpenditure: t.transferExpenditure + r.transferExpenditure,
      totalDeductions: t.totalDeductions + r.totalDeductions,
      balance: t.balance + r.balance,
    }),
    {
      quantity: 0,
      fullValueOfConsideration: 0,
      costWithoutIndexation: 0,
      costOfAcquisition: 0,
      totalFmv: 0,
      transferExpenditure: 0,
      totalDeductions: 0,
      balance: 0,
    },
  );
}
