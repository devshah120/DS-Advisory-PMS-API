import { RealizedGainRow, istDayKey } from './tax-lots';

/**
 * Estimated Indian tax on one financial year's realized gains — the figure
 * behind the "Estimated Tax Liability" tile.
 *
 * Pure: the year's gain rows in, a working out. It is an ESTIMATE in two
 * stated senses, and the output says so rather than implying a final figure:
 *
 *   1. It stops before surcharge and the 4% health & education cess, both of
 *      which depend on the client's total income, which this system does not
 *      hold.
 *   2. Income taxed at the client's SLAB rate — short-term gains on non-equity
 *      units and foreign shares, and intraday (speculative) profit — is
 *      totalled but not taxed, for the same reason.
 *
 * What it does do is the part a CA would otherwise rebuild by hand: put each
 * gain under its section, apply the set-off rules, take the s.112A exemption,
 * and price what is left at the rate in force on the day of each sale.
 *
 * SET-OFF (s.70 / s.74)
 *
 *   • A long-term loss may be set off ONLY against long-term gains.
 *   • A short-term loss may be set off against short- OR long-term gains.
 *   • A speculative (intraday) loss may be set off only against speculative
 *     income, so it never enters the capital-gains pools at all.
 *
 * Within those limits the law lets the taxpayer choose the order, and this
 * sets losses against the gains taxed at the HIGHEST rate first: slab-rate
 * income (assumed to be the highest, as it is for most clients of a PMS),
 * then 20%, then 12.5%. Among long-term pools at the same rate, s.112 gains
 * absorb losses before s.112A gains, because a s.112A gain has the ₹1.25 lakh
 * exemption to fall back on and an s.112 gain does not.
 */

export type TaxHead = 'STCG_111A' | 'STCG_SLAB' | 'LTCG_112A' | 'LTCG_112';

const HEAD_META: Record<TaxHead, { section: string; label: string; term: 'SHORT' | 'LONG' }> = {
  STCG_111A: { section: 's.111A', label: 'Short-term gains on listed equity', term: 'SHORT' },
  STCG_SLAB: { section: 'Slab', label: 'Short-term gains taxed at slab rate', term: 'SHORT' },
  LTCG_112A: { section: 's.112A', label: 'Long-term gains on listed equity', term: 'LONG' },
  LTCG_112: { section: 's.112', label: 'Long-term gains on other assets', term: 'LONG' },
};

export interface TaxHeadLine {
  head: TaxHead;
  section: string;
  label: string;
  /** The rate on the sales in this line; null when it depends on the client (slab). */
  rate: number | null;
  /** Gross gains before set-off. */
  gains: number;
  /** Losses set off against this line. */
  setOff: number;
  /** The s.112A exemption taken against this line. */
  exemption: number;
  /** gains − setOff − exemption. */
  taxable: number;
  /** taxable × rate; null when the rate is the client's slab. */
  tax: number | null;
}

export interface IndianTaxEstimate {
  fiscalYear: number;
  lines: TaxHeadLine[];
  /** ₹1,25,000 from FY 2024-25; ₹1,00,000 before. */
  exemptionLimit: number;
  exemptionUsed: number;
  /** Σ tax over the lines with a known rate. Before surcharge and cess. */
  estimatedTax: number;
  /** Delivery gains left at slab rate after set-off, plus intraday profit. */
  slabIncome: number;
  speculative: {
    /** Net intraday P&L for the year. */
    net: number;
    /** Positive net — speculative business income, taxed at slab. */
    taxableAtSlab: number;
    /** Negative net, carried forward against future speculative income only. */
    lossCarriedForward: number;
  };
  /** Capital losses not absorbed this year — carried forward up to eight years. */
  carryForward: { shortTermLoss: number; longTermLoss: number };
}

/** The Finance (No. 2) Act 2024 rates apply to transfers on or after this day. */
export const RATE_CHANGE_DAY = '2024-07-23';

function rateFor(head: TaxHead, saleDay: string): number | null {
  const current = saleDay >= RATE_CHANGE_DAY;
  switch (head) {
    case 'STCG_111A':
      return current ? 0.2 : 0.15;
    case 'LTCG_112A':
      return current ? 0.125 : 0.1;
    case 'LTCG_112':
      // Before the change, s.112 meant 20% WITH indexation, which needs a cost
      // inflation index this system does not hold. Left unpriced, not guessed.
      return current ? 0.125 : null;
    case 'STCG_SLAB':
      return null;
  }
}

/** The s.112A exemption for a financial year (named for its ending year, so 2025 = FY 2024-25). */
export function exemptionLimitFor(fiscalYear: number): number {
  return fiscalYear >= 2025 ? 125_000 : 100_000;
}

/** Which head a delivery gain row is reported under. */
export function taxHeadOf(row: RealizedGainRow): TaxHead {
  const long = row.term === 'LONG';
  if (row.taxCategory === 'EQUITY') return long ? 'LTCG_112A' : 'STCG_111A';
  return long ? 'LTCG_112' : 'STCG_SLAB';
}

/** Highest rate first; an unknown (slab) rate counts as the highest. */
const rateRank = (rate: number | null) => (rate === null ? Number.POSITIVE_INFINITY : rate);

function absorb(lines: TaxHeadLine[], loss: number): number {
  let remaining = loss;
  for (const line of lines) {
    if (remaining <= 0) break;
    const room = line.gains - line.setOff;
    const used = Math.min(room, remaining);
    if (used > 0) {
      line.setOff += used;
      remaining -= used;
    }
  }
  return remaining;
}

export function estimateIndianTax(rows: RealizedGainRow[], fiscalYear: number): IndianTaxEstimate {
  const byKey = new Map<string, TaxHeadLine>();
  let shortTermLoss = 0;
  let longTermLoss = 0;
  let speculativeNet = 0;

  for (const row of rows) {
    if (row.term === 'INTRADAY') {
      speculativeNet += row.gain;
      continue;
    }

    const head = taxHeadOf(row);
    if (row.gain < 0) {
      if (HEAD_META[head].term === 'LONG') longTermLoss += -row.gain;
      else shortTermLoss += -row.gain;
      continue;
    }

    const rate = rateFor(head, istDayKey(row.soldOn));
    const key = `${head}:${rate}`;
    let line = byKey.get(key);
    if (!line) {
      line = {
        head,
        section: HEAD_META[head].section,
        label: HEAD_META[head].label,
        rate,
        gains: 0,
        setOff: 0,
        exemption: 0,
        taxable: 0,
        tax: null,
      };
      byKey.set(key, line);
    }
    line.gains += row.gain;
  }

  const lines = [...byKey.values()];
  const longOrder = lines
    .filter((l) => HEAD_META[l.head].term === 'LONG')
    .sort(
      (a, b) =>
        rateRank(b.rate) - rateRank(a.rate) ||
        // s.112 before s.112A at the same rate: only s.112A has the exemption.
        (a.head === 'LTCG_112' ? -1 : 0) - (b.head === 'LTCG_112' ? -1 : 0),
    );
  const shortOrder = lines
    .filter((l) => HEAD_META[l.head].term === 'SHORT')
    .sort((a, b) => rateRank(b.rate) - rateRank(a.rate));

  // Long-term losses first, since they have only one place to go; short-term
  // losses then take short-term gains before reaching into what is left.
  const longLeft = absorb(longOrder, longTermLoss);
  const shortLeft = absorb([...shortOrder, ...longOrder], shortTermLoss);

  const exemptionLimit = exemptionLimitFor(fiscalYear);
  let exemptionLeft = exemptionLimit;
  for (const line of longOrder.filter((l) => l.head === 'LTCG_112A').sort((a, b) => rateRank(b.rate) - rateRank(a.rate))) {
    const room = line.gains - line.setOff;
    const used = Math.min(room, exemptionLeft);
    line.exemption = Math.max(0, used);
    exemptionLeft -= line.exemption;
  }

  let estimatedTax = 0;
  let slabIncome = 0;
  for (const line of lines) {
    line.taxable = Math.max(0, line.gains - line.setOff - line.exemption);
    line.tax = line.rate === null ? null : line.taxable * line.rate;
    if (line.tax !== null) estimatedTax += line.tax;
    if (line.head === 'STCG_SLAB') slabIncome += line.taxable;
  }

  const taxableAtSlab = Math.max(0, speculativeNet);
  slabIncome += taxableAtSlab;

  const ORDER: TaxHead[] = ['STCG_111A', 'STCG_SLAB', 'LTCG_112A', 'LTCG_112'];
  lines.sort(
    (a, b) => ORDER.indexOf(a.head) - ORDER.indexOf(b.head) || rateRank(b.rate) - rateRank(a.rate),
  );

  return {
    fiscalYear,
    lines,
    exemptionLimit,
    exemptionUsed: exemptionLimit - exemptionLeft,
    estimatedTax,
    slabIncome,
    speculative: {
      net: speculativeNet,
      taxableAtSlab,
      lossCarriedForward: Math.max(0, -speculativeNet),
    },
    carryForward: { shortTermLoss: shortLeft, longTermLoss: longLeft },
  };
}
