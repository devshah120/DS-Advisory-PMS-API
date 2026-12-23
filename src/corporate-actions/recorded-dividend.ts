/**
 * Finds the dividend a client's ledger already holds, so the engine never pays
 * it a second time.
 *
 * A broker's statement lists the cash the client received; the engine works
 * out the same cash from the shares held on the ex-date. Whichever arrives
 * first, the other must recognise it. File Import already skips a dividend the
 * engine booked. This is the other direction.
 */
import type { Market } from '@prisma/client';
import { sumOf, toNumber } from '../common/decimal';
import { DayKey, tradeDay } from './dividend-entitlement';

export interface DividendRow {
  type: string;
  amount: number;
  date: Date;
  reference?: string | null;
  corporateActionId?: string | null;
}

/** A broker credits within days of the pay date. */
const PAY_DATE_DAYS = 5;
/** Without a pay date, how long after the ex-date cash can still be this dividend's. */
const LONGEST_WAIT_DAYS = 45;
/** Net of 30% withholding at one end, a rounding or a cess at the other. */
const NET_OF_TAX = 0.6;
const ROUNDING = 1.1;

const DAY_MS = 86_400_000;
const gap = (a: DayKey, b: DayKey) => Math.round((Date.parse(a) - Date.parse(b)) / DAY_MS);

/** Rows this engine wrote carry the action's id, or the run reference older ones used. */
export const isEngineRow = (r: Pick<DividendRow, 'reference' | 'corporateActionId'>): boolean =>
  !!r.corporateActionId || !!r.reference?.startsWith('CA:');

/** What to tell the reader about the row found, or null when the dividend is not in the ledger. */
export function recordedDividend(input: {
  /** One client's rows in the security, under every listing of it. */
  rows: readonly DividendRow[];
  market: Market;
  exDate: Date;
  payDate: Date | null;
  /** Gross cash the engine would book. */
  expected: number;
  /** Other ex-dates of the same security, so a row is matched to its own dividend. */
  otherExDates: readonly Date[];
}): string | null {
  const { market, expected } = input;
  const exDay = tradeDay(input.exDate, market);
  const payDay = input.payDate ? tradeDay(input.payDate, market) : null;
  const rows = input.rows
    .filter((r) => (r.type === 'DIVIDEND' || r.type === 'SPECIAL_DIVIDEND') && !isEngineRow(r) && r.amount)
    .map((r) => ({ day: tradeDay(r.date, market), amount: Math.abs(r.amount) }));
  const inBand = (amount: number) => expected > 0 && amount >= expected * NET_OF_TAX && amount <= expected * ROUNDING;

  // On the ex-date or beside the pay date it can only be this dividend. Two
  // rows are one dividend split across demat accounts, so they are added up.
  const dated = rows.filter((r) => Math.abs(gap(r.day, exDay)) <= 1 || (payDay !== null && Math.abs(gap(r.day, payDay)) <= PAY_DATE_DAYS));
  if (dated.length > 0) {
    const total = toNumber(sumOf(dated.map((r) => r.amount)));
    const matches = inBand(total) || dated.some((r) => inBand(r.amount));
    return matches
      ? `already in the ledger: ${total.toFixed(2)} on ${dated[0].day}`
      : `already in the ledger as ${total.toFixed(2)} on ${dated[0].day}, but ${expected.toFixed(2)} was expected. Check it against the broker's statement`;
  }
  if (payDay !== null) return null;

  // No pay date to go by: the row belongs to the latest ex-date before it, and
  // the amount has to fit as well.
  const others = input.otherExDates.map((d) => tradeDay(d, market)).filter((d) => d > exDay);
  const later = rows.find((r) => {
    const wait = gap(r.day, exDay);
    return wait > 1 && wait <= LONGEST_WAIT_DAYS && !others.some((d) => d <= r.day) && inBand(r.amount);
  });
  return later ? `already in the ledger: ${later.amount.toFixed(2)} on ${later.day}` : null;
}
