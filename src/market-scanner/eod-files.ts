import { inflateRawSync } from 'zlib';

/**
 * Parsers for the exchanges' end-of-day files, and the NSE/BSE merge.
 *
 * Pure functions over file contents, so every rule here is tested against real
 * lines without a network. Fetching is ExchangeFilesService's job.
 */

export type Exchange = 'NSE' | 'BSE';

/** One security's session, as stored in `daily_market_eod`. Prices are raw, never adjusted. */
export interface EodRow {
  isin: string;
  symbol: string;
  companyName: string;
  exchange: Exchange;
  /** NSE series (EQ, BE, SM, ST) or BSE group (A, B, X, M…). */
  series: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  turnoverInr: number;
  /** Share of volume marked for delivery. NSE only; null for trade-to-trade series. */
  deliveryPct: number | null;
  /** The same security's BSE symbol, which is what TradingView's embeds address. Null when not on BSE. */
  bseSymbol: string | null;
}

/** NSE's share series: main board, trade-to-trade, and the two Emerge (SME) boards. */
const NSE_EQUITY_SERIES = new Set(['EQ', 'BE', 'SM', 'ST']);

/**
 * Shares and fund units, by ISIN. The series alone is not enough: rights
 * entitlements (RELIANCE-RE) trade in BE and ST, and BSE files its debentures
 * and preference paper beside its shares. Characters 8–9 of an Indian company
 * ISIN are the security type, and 01 is equity (IN9 is a partly-paid or DVR share).
 */
export const isShareIsin = (isin: string) => /^IN[E9][A-Z0-9]{4}01[A-Z0-9]{3}$/.test(isin);
export const isFundIsin = (isin: string) => /^INF[A-Z0-9]{9}$/.test(isin);

const num = (s: string | undefined) => {
  const n = Number((s ?? '').trim());
  return Number.isFinite(n) ? n : 0;
};

interface UdiffRow {
  isin: string;
  symbol: string;
  series: string;
  name: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  turnover: number;
}

/**
 * A UDiFF bhavcopy, the one format both exchanges publish. Columns are found by
 * name because the layout has grown reserved columns before. Throws when the
 * text is not a bhavcopy: on a closed day BSE answers 200 with its home page.
 */
export function parseUdiff(csv: string): { date: string; rows: UdiffRow[] } {
  const lines = csv.replace(/^﻿/, '').split(/\r?\n/);
  const head = lines[0].split(',').map((h) => h.trim());
  const at = (name: string) => {
    const i = head.indexOf(name);
    if (i < 0) throw new Error(`Not a UDiFF bhavcopy: no ${name} column`);
    return i;
  };
  const c = {
    date: at('TradDt'),
    isin: at('ISIN'),
    symbol: at('TckrSymb'),
    series: at('SctySrs'),
    name: at('FinInstrmNm'),
    open: at('OpnPric'),
    high: at('HghPric'),
    low: at('LwPric'),
    close: at('ClsPric'),
    volume: at('TtlTradgVol'),
    turnover: at('TtlTrfVal'),
  };

  let date = '';
  const rows: UdiffRow[] = [];
  for (const line of lines.slice(1)) {
    if (!line.trim()) continue;
    const f = line.split(',');
    date ||= f[c.date].trim();
    rows.push({
      isin: f[c.isin].trim().toUpperCase(),
      symbol: f[c.symbol].trim().toUpperCase(),
      series: f[c.series].trim().toUpperCase(),
      name: f[c.name].trim(),
      open: num(f[c.open]),
      high: num(f[c.high]),
      low: num(f[c.low]),
      close: num(f[c.close]),
      volume: num(f[c.volume]),
      turnover: num(f[c.turnover]),
    });
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('Bhavcopy carries no trade date');
  return { date, rows };
}

/** NSE's deliverable-volume file (MTO): "symbol|series" → % of traded quantity delivered. */
export function parseDelivery(text: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    const f = line.split(',');
    if (f[0] !== '20' || f.length < 7) continue;
    out.set(`${f[2].trim().toUpperCase()}|${f[3].trim().toUpperCase()}`, num(f[6]));
  }
  return out;
}

/**
 * One row per ISIN, NSE first.
 *
 * "BSE-exclusive" is tested against every ISIN in NSE's file, not only the four
 * series kept: a share NSE has moved to its BZ (non-compliant) series still
 * trades there, and letting its BSE copy in would tag it BSE-only and put the
 * thinner exchange's volume into an NSE volume history.
 */
export function mergeExchanges(
  nse: UdiffRow[],
  bse: UdiffRow[],
  delivery: Map<string, number>,
): EodRow[] {
  const bseSymbols = new Map(bse.map((r) => [r.isin, r.symbol]));
  const onNse = new Set(nse.map((r) => r.isin));
  const out = new Map<string, EodRow>();

  const add = (r: UdiffRow, exchange: Exchange) => {
    if (!(r.close > 0 && r.high > 0 && r.low > 0 && r.volume > 0)) return;
    const prior = out.get(r.isin);
    // A share can print in two series on the day it moves between them; the busier one is the stock.
    if (prior && prior.volume >= r.volume) return;
    out.set(r.isin, {
      isin: r.isin,
      symbol: r.symbol,
      companyName: r.name,
      exchange,
      series: r.series,
      open: r.open || r.close,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
      turnoverInr: r.turnover,
      deliveryPct: exchange === 'NSE' ? (delivery.get(`${r.symbol}|${r.series}`) ?? null) : null,
      bseSymbol: bseSymbols.get(r.isin) ?? null,
    });
  };

  for (const r of nse) {
    if (NSE_EQUITY_SERIES.has(r.series) && (isShareIsin(r.isin) || isFundIsin(r.isin))) add(r, 'NSE');
  }
  for (const r of bse) {
    if (onNse.has(r.isin)) continue;
    // BSE lists closed-end fund units beside its ETFs; only the ETFs are traded instruments.
    const etf = isFundIsin(r.isin) && (r.series === 'E' || /ETF|BEES/.test(`${r.symbol} ${r.name}`.toUpperCase()));
    if (isShareIsin(r.isin) || etf) add(r, 'BSE');
  }
  return [...out.values()];
}

/* ── Splits and bonuses ─────────────────────────────────────────────────── */

export interface PriceAction {
  symbol: string;
  /** YYYY-MM-DD. */
  exDate: string;
  kind: 'SHARES' | 'DEMERGER' | 'RIGHTS';
  /** Shares after ÷ shares before: 5 for a 10→2 split, 2 for a 1:1 bonus. 1 for the other kinds. */
  multiple: number;
  purpose: string;
}

const SPLIT = /FV\s*SPLT\s*FRM\s*R[SE]\s*([\d.]+)\s*TO\s*(?:R[SE])?\s*([\d.]+)/;
/** "BONUS 5:1" is five new for one held. "BONUS NCRPS 4:1" issues preference paper and is not a match. */
const BONUS = /BONUS\s*(\d+)\s*:\s*(\d+)/;

const RIGHTS = /(^|[^A-Z])RI?GH?TS?([^A-Z]|$)/;

/** The actions in NSE's `bc` file that change what one share is worth. Dividends are ignored. */
export function parsePriceActions(csv: string): PriceAction[] {
  const out = new Map<string, PriceAction>();
  for (const line of csv.split(/\r?\n/).slice(1)) {
    const f = line.split(',');
    if (f.length < 10) continue;
    const symbol = f[1].trim().toUpperCase();
    const exDate = f[6].trim();
    const purpose = f.slice(9).join(',').trim().toUpperCase();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(exDate)) continue;

    const split = SPLIT.exec(purpose);
    const bonus = BONUS.exec(purpose);
    const from = Number(split?.[1]);
    const to = Number(split?.[2]);
    const multiple =
      (split && from > 0 && to > 0 ? from / to : 1) *
      (bonus && Number(bonus[2]) > 0 ? (Number(bonus[1]) + Number(bonus[2])) / Number(bonus[2]) : 1);

    const kind: PriceAction['kind'] | null =
      multiple !== 1 ? 'SHARES' : /DEMERGER/.test(purpose) ? 'DEMERGER' : RIGHTS.test(purpose) ? 'RIGHTS' : null;
    if (!kind) continue;
    // Listed once per series (SM, ST, SQ…), so keyed to collapse the repeats.
    out.set(`${symbol}|${exDate}|${purpose}`, {
      symbol,
      exDate,
      kind,
      multiple,
      purpose,
    });
  }
  return [...out.values()];
}

/* ── Market capitalisation ──────────────────────────────────────────────── */

/**
 * NSE's `mcap` file: symbol → market capitalisation in rupees (issued shares ×
 * close). NSE updates the share count on a split's or bonus's ex-date, so the
 * figure needs no restating. ETFs are not in it. The file ends with
 * total lines that put "Total" where the symbol goes (also a real ticker) and
 * leave the series blank.
 */
export function parseMarketCaps(csv: string): Map<string, number> {
  const lines = csv.split(/\r?\n/);
  const head = lines[0].split(',').map((h) => h.trim());
  const symbol = head.indexOf('Symbol');
  const series = head.indexOf('Series');
  const cap = head.findIndex((h) => h.startsWith('Market Cap'));
  if (symbol < 0 || series < 0 || cap < 0) throw new Error('Not an NSE market capitalisation file');
  const out = new Map<string, number>();
  for (const line of lines.slice(1)) {
    const f = line.split(',');
    const key = (f[symbol] ?? '').trim().toUpperCase();
    const value = num(f[cap]);
    if ((f[series] ?? '').trim() && value > 0) out.set(key, value);
  }
  return out;
}

/* ── Zip ────────────────────────────────────────────────────────────────── */

/**
 * The first entry of a zip whose name matches, as text. NSE ships a bhavcopy as
 * a one-file archive and the daily report as a dozen; reading either through
 * the central directory takes a few lines, so no zip package is pulled in.
 */
export function readZipEntry(zip: Buffer, name: RegExp): string {
  const end = zip.lastIndexOf(Buffer.from('PK\x05\x06', 'latin1'));
  if (end < 0) throw new Error('Not a zip archive');
  const count = zip.readUInt16LE(end + 10);
  let p = zip.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    const method = zip.readUInt16LE(p + 10);
    const size = zip.readUInt32LE(p + 20);
    const nameLen = zip.readUInt16LE(p + 28);
    const local = zip.readUInt32LE(p + 42);
    if (name.test(zip.toString('utf8', p + 46, p + 46 + nameLen))) {
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
      const body = zip.subarray(start, start + size);
      if (method !== 0 && method !== 8) throw new Error(`Unsupported zip method ${method}`);
      return (method === 8 ? inflateRawSync(body) : body).toString('utf8');
    }
    p += 46 + nameLen + zip.readUInt16LE(p + 30) + zip.readUInt16LE(p + 32);
  }
  throw new Error(`No entry matching ${name} in the archive`);
}
