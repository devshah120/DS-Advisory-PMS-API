import { shareDelta } from './flows';
import { LotLedgerRow, istDayKey, replayLots } from './tax-lots';

/**
 * ITR Schedule FA, Table A3 — foreign equity held at any time in a calendar
 * year, one line per security, in rupees.
 *
 * Pure: the client's ledger, the year's daily closes, and an FX lookup in; the
 * table and its workings out. The service supplies the data; every rule about
 * what the table means lives here.
 *
 * WHAT EACH COLUMN IS
 *
 *   Date of acquiring interest — the earliest acquisition date among the lots
 *     held at any point in the year.
 *   Initial value — what those lots cost, each converted at the SBI TT buying
 *     rate on its own acquisition date. A lot bought in 2023 and one bought in
 *     2026 are converted at their own rates, never at one blended rate.
 *   Peak value — the highest end-of-day value in the year: shares held at the
 *     close × that session's close × that day's rate. Measured on every
 *     trading day, so a peak in March is found even when the position was
 *     sold in June.
 *   Closing balance — shares held on 31-December × the last close of the year
 *     × the 31-December rate. Zero when the position was fully sold.
 *   Gross amount paid / credited — dividends received in the year, GROSS of
 *     any withholding, each at its pay-date rate.
 *   Gross proceeds — sale consideration received in the year, each sale at
 *     its own date's rate.
 *
 * QUANTITY AND PRICE MUST AGREE
 *
 * Closes are RAW session closes (PriceBar.close / MarketService rawClose),
 * never Yahoo's split-adjusted series: the ledger quantity on a pre-split day
 * is the pre-split count, and multiplying it by a split-adjusted price would
 * understate every peak before the split by the split ratio.
 */

export const SCHEDULE_FA_COUNTRY = 'United States of America';
export const SCHEDULE_FA_COUNTRY_CODE = '2';

export interface FxQuote {
  rate: number;
  /** The card the rate came from — the event day, or the last one before it. */
  rateDate: string;
}

/** One session's close. In DOLLARS: the ledger is a US book's, so its amounts are too. */
export interface DailyCloseRaw {
  /** YYYY-MM-DD, the exchange's trading day. */
  date: string;
  close: number;
}

export interface ScheduleFaInput {
  calendarYear: number;
  ledger: LotLedgerRow[];
  /** ticker → raw daily closes covering the year (any order). */
  closes: Map<string, DailyCloseRaw[]>;
  /** SBI TT buying rate for an IST calendar day, with prior-day fallback. */
  fx: (day: string) => FxQuote | null;
  /** ticker → company or fund name. */
  names: Map<string, string>;
  /**
   * ticker → country, for a security listed outside the US (7203.T). Its
   * country code is left blank for the CA to fill in.
   */
  countries?: Map<string, string>;
  /**
   * The client's dividend withholding percent, if one is set. Dividend rows
   * are booked NET of it, and Schedule FA wants the gross.
   */
  withholdingPercent?: number | null;
  /** The last IST day with settled data (yesterday or earlier). Caps an open year. */
  asOfDay: string;
  /** Acquisitions on or before this IST day are bulk-import dates, not real ones. */
  syntheticOnOrBefore?: string;
}

export type ScheduleFaWorkingKind = 'INITIAL' | 'PEAK' | 'CLOSING' | 'DIVIDEND' | 'PROCEEDS';

/** One converted figure behind a table cell, so a CA can trace it. */
export interface ScheduleFaWorking {
  ticker: string;
  kind: ScheduleFaWorkingKind;
  date: string;
  quantity: number | null;
  /** Per-share USD price (cost, close or sale price); null for dividends. */
  price: number | null;
  usd: number;
  rate: number | null;
  rateDate: string | null;
  inr: number | null;
}

export interface ScheduleFaRow {
  ticker: string;
  countryName: string;
  countryCode: string;
  entityName: string;
  /** IST day of the earliest lot held in the year. */
  acquiredOn: string | null;
  initialValueUsd: number;
  initialValueInr: number;
  peakValueUsd: number | null;
  peakValueInr: number | null;
  peakDate: string | null;
  closingQuantity: number;
  closingValueUsd: number;
  closingValueInr: number;
  dividendsUsd: number;
  dividendsInr: number;
  proceedsUsd: number;
  proceedsInr: number;
  flags: {
    /** An event had no SBI rate on or before its day — its INR figure is missing. */
    missingFx: boolean;
    /** Held in the year but no close was found — peak or closing could not be valued. */
    missingPrices: boolean;
    /** A rate came from a card more than 7 days before the event. */
    staleFx: boolean;
    /** The acquisition date is the bulk-import date, not a real trade date. */
    syntheticAcquisition: boolean;
  };
}

export interface ScheduleFaTotals {
  initialValueInr: number;
  closingValueInr: number;
  dividendsInr: number;
  proceedsInr: number;
}

export interface ScheduleFaResult {
  calendarYear: number;
  periodStart: string;
  periodEnd: string;
  /** The year has not ended: closing figures are as of `periodEnd`, not 31-Dec. */
  provisional: boolean;
  rows: ScheduleFaRow[];
  totals: ScheduleFaTotals;
  workings: ScheduleFaWorking[];
}

const EPS = 1e-9;
const STALE_FX_DAYS = 7;
const DIVIDEND_TYPES = new Set(['DIVIDEND', 'SPECIAL_DIVIDEND']);
const PROCEEDS_TYPES = new Set(['SELL', 'DELISTING_SETTLEMENT', 'CASH_IN_LIEU']);

const dayNumber = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

/** shareDelta, plus TRANSFER — which the lot engine opens a lot for. */
function quantityDelta(row: LotLedgerRow): number {
  if (row.type === 'TRANSFER') return row.quantity ?? 0;
  return shareDelta(row);
}

export function buildScheduleFa(input: ScheduleFaInput): ScheduleFaResult {
  const { calendarYear, ledger, closes, fx, names, asOfDay } = input;
  const periodStart = `${calendarYear}-01-01`;
  const yearEnd = `${calendarYear}-12-31`;
  const periodEnd = asOfDay < yearEnd ? asOfDay : yearEnd;
  const provisional = periodEnd < yearEnd;

  const result: ScheduleFaResult = {
    calendarYear,
    periodStart,
    periodEnd,
    provisional,
    rows: [],
    totals: { initialValueInr: 0, closingValueInr: 0, dividendsInr: 0, proceedsInr: 0 },
    workings: [],
  };
  if (periodEnd < periodStart) return result;

  const inWindow = (day: string) => day >= periodStart && day <= periodEnd;
  const rows = ledger
    .filter((r) => r.ticker && istDayKey(r.date) <= periodEnd)
    .sort((a, b) => a.date.getTime() - b.date.getTime());

  // The FIFO replay through the year's end gives the lots held in the year:
  // those still open, plus every portion sold during it. A lot split by a
  // sale comes back as two portions (the part sold, the part kept); they are
  // one purchase, so they are merged back by date and unit cost.
  const { gains, openLots } = replayLots(rows, { market: 'US' });
  const pieces = [
    ...gains
      .filter((g) => istDayKey(g.soldOn) >= periodStart)
      .map((g) => ({
        ticker: g.ticker,
        quantity: g.quantity,
        unitCost: g.originalCostPerShare,
        acquiredOn: g.acquiredOn,
      })),
    ...openLots.map((l) => ({
      ticker: l.ticker,
      quantity: l.quantity,
      unitCost: l.unitCost,
      acquiredOn: l.acquiredOn,
    })),
  ];
  const merged = new Map<string, (typeof pieces)[number]>();
  for (const p of pieces) {
    const key = `${p.ticker}|${p.acquiredOn.getTime()}|${p.unitCost.toPrecision(12)}`;
    const held = merged.get(key);
    if (held) held.quantity += p.quantity;
    else merged.set(key, { ...p });
  }
  const portions = [...merged.values()];

  const tickers = new Set<string>(portions.map((p) => p.ticker));
  for (const r of rows) {
    if (DIVIDEND_TYPES.has(r.type) && inWindow(istDayKey(r.date))) tickers.add(r.ticker!);
  }

  const w = input.withholdingPercent ?? 0;
  const grossUp = w > 0 && w < 100 ? 1 / (1 - w / 100) : 1;

  for (const ticker of [...tickers].sort()) {
    const flags = { missingFx: false, missingPrices: false, staleFx: false, syntheticAcquisition: false };

    /** Converts one USD figure dated `day`, recording the working. */
    const convert = (
      kind: ScheduleFaWorkingKind,
      day: string,
      usd: number,
      quantity: number | null,
      price: number | null,
    ): number | null => {
      const quote = fx(day);
      const inr = quote ? usd * quote.rate : null;
      if (!quote) flags.missingFx = true;
      else if (dayNumber(day) - dayNumber(quote.rateDate) > STALE_FX_DAYS) flags.staleFx = true;
      result.workings.push({
        ticker,
        kind,
        date: day,
        quantity,
        price,
        usd,
        rate: quote?.rate ?? null,
        rateDate: quote?.rateDate ?? null,
        inr,
      });
      return inr;
    };

    // Initial value and date of acquiring interest.
    const held = portions
      .filter((p) => p.ticker === ticker)
      .sort((a, b) => a.acquiredOn.getTime() - b.acquiredOn.getTime());
    let initialValueUsd = 0;
    let initialValueInr = 0;
    for (const p of held) {
      const day = istDayKey(p.acquiredOn);
      const usd = p.quantity * p.unitCost;
      initialValueUsd += usd;
      initialValueInr += convert('INITIAL', day, usd, p.quantity, p.unitCost) ?? 0;
    }
    const acquiredOn = held.length ? istDayKey(held[0].acquiredOn) : null;
    if (acquiredOn && input.syntheticOnOrBefore && acquiredOn <= input.syntheticOnOrBefore) {
      flags.syntheticAcquisition = true;
    }

    // End-of-day quantity on any day: the sum of every share-moving row up to it.
    const moves = rows
      .filter((r) => r.ticker === ticker)
      .map((r) => ({ day: istDayKey(r.date), delta: quantityDelta(r) }))
      .filter((m) => m.delta !== 0)
      .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
    let moveIdx = 0;
    let qty = 0;
    const advanceTo = (day: string) => {
      while (moveIdx < moves.length && moves[moveIdx].day <= day) {
        qty += moves[moveIdx].delta;
        moveIdx += 1;
      }
      return qty > EPS ? qty : 0;
    };

    // Peak: every trading day of the year, valued at that day's close and rate.
    const series = (closes.get(ticker) ?? [])
      .filter((c) => c.date >= periodStart && c.date <= periodEnd && c.close > 0)
      .sort((a, b) => (a.date < b.date ? -1 : 1));
    let peak: { usd: number; inr: number; date: string; qty: number; close: number } | null = null;
    let heldOnAnyClose = false;
    for (const bar of series) {
      const q = advanceTo(bar.date);
      if (q <= 0) continue;
      heldOnAnyClose = true;
      const quote = fx(bar.date);
      if (!quote) {
        flags.missingFx = true;
        continue;
      }
      const usd = q * bar.close;
      const inr = usd * quote.rate;
      if (!peak || inr > peak.inr) peak = { usd, inr, date: bar.date, qty: q, close: bar.close };
    }
    if (peak) convert('PEAK', peak.date, peak.usd, peak.qty, peak.close);

    // Closing balance on the last day of the year (or of the data, if open).
    const closingQuantity = advanceTo(periodEnd);
    let closingValueUsd = 0;
    let closingValueInr = 0;
    if (closingQuantity > 0) {
      const last = [...series].reverse().find((c) => c.date <= periodEnd);
      if (!last) {
        flags.missingPrices = true;
      } else {
        closingValueUsd = closingQuantity * last.close;
        closingValueInr =
          convert('CLOSING', periodEnd, closingValueUsd, closingQuantity, last.close) ?? 0;
      }
    }

    // A position held into the year with no close at all is unvalued, not zero.
    const heldInYear = held.length > 0;
    if (heldInYear && !heldOnAnyClose && series.length === 0) flags.missingPrices = true;

    // Dividends (gross) and sale proceeds, each at its own date's rate.
    let dividendsUsd = 0;
    let dividendsInr = 0;
    let proceedsUsd = 0;
    let proceedsInr = 0;
    for (const r of rows) {
      if (r.ticker !== ticker) continue;
      const day = istDayKey(r.date);
      if (!inWindow(day)) continue;
      if (DIVIDEND_TYPES.has(r.type)) {
        const usd = Math.abs(r.amount) * grossUp;
        dividendsUsd += usd;
        dividendsInr += convert('DIVIDEND', day, usd, null, null) ?? 0;
      } else if (PROCEEDS_TYPES.has(r.type)) {
        const usd = Math.abs(r.amount);
        const q = r.quantity ? Math.abs(r.quantity) : null;
        proceedsUsd += usd;
        proceedsInr += convert('PROCEEDS', day, usd, q, q ? usd / q : null) ?? 0;
      }
    }

    result.rows.push({
      ticker,
      countryName: input.countries?.get(ticker) ?? SCHEDULE_FA_COUNTRY,
      countryCode: input.countries?.has(ticker) ? '' : SCHEDULE_FA_COUNTRY_CODE,
      entityName: names.get(ticker) ?? ticker,
      acquiredOn,
      initialValueUsd,
      initialValueInr,
      peakValueUsd: peak?.usd ?? null,
      peakValueInr: peak?.inr ?? null,
      peakDate: peak?.date ?? null,
      closingQuantity,
      closingValueUsd,
      closingValueInr,
      dividendsUsd,
      dividendsInr,
      proceedsUsd,
      proceedsInr,
      flags,
    });
  }

  for (const r of result.rows) {
    result.totals.initialValueInr += r.initialValueInr;
    result.totals.closingValueInr += r.closingValueInr;
    result.totals.dividendsInr += r.dividendsInr;
    result.totals.proceedsInr += r.proceedsInr;
  }

  return result;
}
