import type { Market } from '@prisma/client';
import { sumOf, toNumber } from '../../common/decimal';
import { nativeCurrencyOf } from '../../common/trade-currency';
import type { NormalizedCorporateAction, SourceTier } from '../corporate-action.types';

export type DistributionType = 'recurring' | 'special' | 'supplemental' | 'irregular' | 'unknown';

/** One dividend as a source lists it. A company may pay two with one ex-date. */
export interface DividendReport {
  symbol: string;
  company?: string | null;
  exDate: Date;
  recordDate?: Date | null;
  paymentDate?: Date | null;
  declarationDate?: Date | null;
  amount: number;
  currency?: string | null;
  distributionType?: DistributionType;
  /** Payments a year. */
  frequency?: number | null;
  /** Why a person should look at the figure. */
  review?: string | null;
  raw?: string | null;
  reference?: string | null;
}

/**
 * One action per security and ex-date, paying the total.
 *
 * NSE lists a final and a special dividend as two entries; Yahoo gives their
 * sum. Kept apart they would look like two sources disagreeing, or be paid
 * twice. The parts stay in `details.components`.
 */
export function combineDividends(
  reports: readonly DividendReport[],
  from: { source: string; tier: SourceTier; market: (symbol: string) => Market; url?: (symbol: string) => string | null },
): NormalizedCorporateAction[] {
  const groups = new Map<string, DividendReport[]>();
  for (const r of reports) {
    if (!(r.amount > 0)) continue;
    const key = `${r.symbol}|${r.exDate.toISOString().slice(0, 10)}`;
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }
  return [...groups.values()].map((parts) => {
    const first = parts[0];
    const market = from.market(first.symbol);
    const currency = first.currency ?? nativeCurrencyOf(first.symbol);
    const kinds = parts.map((p) => p.distributionType ?? 'unknown');
    const special = kinds.includes('special');
    // Anything unusual in the total makes the total unusual.
    const distributionType = special ? 'special' : kinds.find((k) => k === 'supplemental' || k === 'irregular') ?? (kinds.includes('recurring') ? 'recurring' : 'unknown');
    const mixed = parts.some((p) => (p.currency ?? currency) !== currency);
    const paymentDate = parts.find((p) => p.paymentDate)?.paymentDate ?? null;
    const review = parts.map((p) => p.review).filter(Boolean).join('. ') || (mixed ? 'Paid in more than one currency' : null);
    return {
      symbol: first.symbol,
      company: first.company ?? null,
      market,
      actionType: special ? 'SPECIAL_DIVIDEND' : 'DIVIDEND',
      exDate: first.exDate,
      recordDate: parts.find((p) => p.recordDate)?.recordDate ?? null,
      declarationDate: parts.find((p) => p.declarationDate)?.declarationDate ?? null,
      paymentDate,
      effectiveDate: paymentDate ?? first.exDate,
      cashAmount: toNumber(sumOf(parts.map((p) => p.amount))),
      currency,
      details: {
        distributionType,
        ...(first.frequency ? { frequency: first.frequency } : {}),
        ...(parts.length > 1 ? { components: parts.map((p) => ({ amount: p.amount, type: p.distributionType ?? 'unknown' })) } : {}),
        ...(first.raw ? { rawPurpose: [...new Set(parts.map((p) => p.raw))].join(' | ') } : {}),
        ...(review ? { needsReview: review } : {}),
      },
      source: from.source,
      tier: from.tier,
      sourceUrl: from.url?.(first.symbol) ?? null,
      sourceReference: first.reference ?? `${first.symbol}:${first.exDate.toISOString().slice(0, 10)}`,
    };
  });
}

/** 'YYYY-MM-DD' at UTC midnight, or null for a blank, 'None' or anything else. */
export function isoDate(value: unknown): Date | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(value)) return null;
  const d = new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
  return Number.isNaN(d.getTime()) ? null : d;
}

export const positive = (value: unknown): number | null => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : null;
};
