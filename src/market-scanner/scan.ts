import type { EodRow, Exchange, PriceAction } from './eod-files';
import { isFundIsin } from './eod-files';

/**
 * 52-week highs and lows and average volumes, computed in one pass over the
 * stored sessions, oldest first.
 *
 * THE STORED PRICES ARE RAW, AND RAW PRICES CANNOT BE COMPARED ACROSS A SPLIT.
 * After a 10→2 split every pre-split high is five times too big and every
 * pre-split volume five times too small, so the stock would sit on the 52-week
 * low list for a year and open with a false volume shock. The exchanges do not
 * help: the bhavcopy's "previous close" is unadjusted and NSE states that its
 * own 52-week file is too. So history is restated here, at each ex-date, into
 * the share as it trades today.
 *
 * A face-value split also gives the share a NEW ISIN. Keyed by ISIN alone its
 * history would begin again at one session, so a new ISIN on the same symbol
 * from the same issuer continues the old one's history.
 */

export const WINDOW_SESSIONS = 252;
export const LOOKBACKS = [5, 10, 20] as const;
/** A listing younger than this has no meaningful high or low yet. */
export const MIN_SESSIONS_FOR_EXTREMES = 20;

export interface ScanRow {
  isin: string;
  symbol: string;
  /** Symbol as the rest of the app holds it: RELIANCE.NS, AIMTRON-SM.NS, INDOSMC.BO. */
  ticker: string;
  name: string;
  exchange: Exchange;
  series: string;
  kind: 'STOCK' | 'ETF';
  bseSymbol: string | null;
  /** Other symbols the share has traded under in the window; a holding may still carry one. */
  formerSymbols: string[];
  /** Not in the price files: MarketScannerService fills it in after the scan. Null for an ETF, or when unknown. */
  marketCapInr: number | null;
  close: number;
  /** Against the previous traded close, restated for a split on the day. Null on a first day. */
  dayChangePct: number | null;
  high52: number;
  high52Date: string;
  low52: number;
  low52Date: string;
  isHigh: boolean;
  isLow: boolean;
  /** Close against the 52-week high; zero or negative. */
  pctFromHigh: number;
  /** Close against the 52-week low; zero or positive. */
  pctFromLow: number;
  volume: number;
  avgVol5: number | null;
  avgVol10: number | null;
  avgVol20: number | null;
  turnoverInr: number;
  deliveryPct: number | null;
  /** Sessions since the share first appeared in the window, at most WINDOW_SESSIONS. */
  sessions: number;
  /** The latest restatement inside the window, e.g. "FVSPLT FRM RS 10 TO RS 2". */
  adjustment: { date: string; label: string } | null;
}

interface Chain {
  isin: string;
  symbols: string[];
  row: EodRow;
  bseSymbol: string | null;
  firstIdx: number;
  lastIdx: number;
  lastDate: string;
  lastNseIdx: number;
  /** When the current exchange's volume history began. */
  exchangeSince: number;
  prevClose: number | null;
  close: number;
  high52: number;
  high52Date: string;
  low52: number;
  low52Date: string;
  volumes: Array<{ idx: number; volume: number }>;
  adjustment: { date: string; label: string } | null;
}

const MAX_LOOKBACK = Math.max(...LOOKBACKS);
/** Price equality after restating a paisa-rounded figure. */
const EPS = 1e-6;
/** Face-value changes that occur: 10→5, 5→2, 10→2, 10→1. */
const FACE_VALUE_MULTIPLES = [2, 2.5, 5, 10];
/** Bonus issues common enough to recognise from the price alone: 1:2, 1:1, 2:1, 3:1, 4:1, 5:1, 10:1. */
const BONUS_MULTIPLES = [1.5, 2, 3, 4, 5, 6, 11];

const nearest = (multiples: number[], observed: number) =>
  multiples.reduce((a, b) => (Math.abs(Math.log(b / observed)) < Math.abs(Math.log(a / observed)) ? b : a));

const exchangeKey = (exchange: Exchange, symbol: string) => `${exchange}|${symbol}`;

/** Same company, judged by the ISIN's issuer part (an AMC's, for a fund unit). */
const sameIssuer = (a: string, b: string) => {
  const n = isFundIsin(a) ? 6 : 7;
  return a.slice(0, n) === b.slice(0, n);
};

export class MarketScan {
  private idx = -1;
  private date = '';
  private readonly byIsin = new Map<string, Chain>();
  private readonly bySymbol = new Map<string, Chain>();
  private readonly actions = new Map<string, PriceAction[]>();

  /** `actions` may arrive in any order and repeat; they are matched to ex-dates by symbol. */
  constructor(actions: PriceAction[]) {
    const seen = new Set<string>();
    for (const a of actions) {
      const key = `${a.symbol}|${a.exDate}|${a.purpose}`;
      if (seen.has(key)) continue;
      seen.add(key);
      this.actions.set(a.symbol, [...(this.actions.get(a.symbol) ?? []), a]);
    }
  }

  addSession(date: string, rows: EodRow[]): void {
    if (date <= this.date) throw new Error(`Sessions must be added in order: ${date} after ${this.date}`);
    this.idx += 1;
    this.date = date;
    for (const row of rows) this.addRow(row);
  }

  private addRow(row: EodRow): void {
    const key = exchangeKey(row.exchange, row.symbol);
    let chain = this.byIsin.get(row.isin);
    if (!chain) {
      const namesake = this.bySymbol.get(key);
      if (namesake && sameIssuer(namesake.isin, row.isin)) chain = namesake;
    }

    if (!chain) {
      chain = {
        isin: row.isin,
        symbols: [row.symbol],
        row,
        bseSymbol: row.bseSymbol,
        firstIdx: this.idx,
        lastIdx: this.idx,
        lastDate: this.date,
        lastNseIdx: row.exchange === 'NSE' ? this.idx : -Infinity,
        exchangeSince: this.idx,
        prevClose: null,
        close: row.close,
        high52: row.high,
        high52Date: this.date,
        low52: row.low,
        low52Date: this.date,
        volumes: [{ idx: this.idx, volume: row.volume }],
        adjustment: null,
      };
      this.byIsin.set(row.isin, chain);
      this.bySymbol.set(key, chain);
      return;
    }

    // An NSE share that did not trade there today, but did on BSE. It is still
    // an NSE share, and BSE's handful of prints is not its volume.
    if (row.exchange === 'BSE' && this.idx - chain.lastNseIdx <= MAX_LOOKBACK) return;

    this.restate(chain, row);

    if (row.exchange !== chain.row.exchange) {
      // Two exchanges' volumes are not one series: the averages start over.
      chain.exchangeSince = this.idx;
      chain.volumes = [];
    }
    chain.prevClose = chain.close;
    chain.close = row.close;
    chain.isin = row.isin;
    chain.row = row;
    chain.lastIdx = this.idx;
    chain.lastDate = this.date;
    if (row.exchange === 'NSE') chain.lastNseIdx = this.idx;
    if (row.bseSymbol) chain.bseSymbol = row.bseSymbol;
    if (!chain.symbols.includes(row.symbol)) chain.symbols.push(row.symbol);
    if (row.high >= chain.high52 * (1 - EPS)) {
      chain.high52 = Math.max(row.high, chain.high52);
      chain.high52Date = this.date;
    }
    if (row.low <= chain.low52 * (1 + EPS)) {
      chain.low52 = Math.min(row.low, chain.low52);
      chain.low52Date = this.date;
    }
    chain.volumes.push({ idx: this.idx, volume: row.volume });
    while (chain.volumes.length && chain.volumes[0].idx < this.idx - MAX_LOOKBACK) chain.volumes.shift();
    this.byIsin.set(row.isin, chain);
    this.bySymbol.set(key, chain);
  }

  /** Converts the chain's history into today's share when one changed since the last trade. */
  private restate(chain: Chain, row: EodRow): void {
    const event = this.eventFor(chain, row);
    if (!event) return;
    chain.close *= event.price;
    chain.high52 *= event.price;
    chain.low52 *= event.price;
    for (const v of chain.volumes) v.volume *= event.shares;
    chain.adjustment = { date: this.date, label: event.label };
  }

  private eventFor(chain: Chain, row: EodRow): { price: number; shares: number; label: string } | null {
    const ratio = row.open / chain.close;
    let rights = false;

    if (row.exchange === 'NSE') {
      const declared = [...new Set([row.symbol, ...chain.symbols])]
        .flatMap((s) => this.actions.get(s) ?? [])
        .filter((a) => a.exDate > chain.lastDate && a.exDate <= this.date);
      const multiple = declared.reduce((m, a) => m * a.multiple, 1);
      // The price has to agree. An ex-date that was postponed is still in the
      // file under its first date, and applying it then would corrupt the year.
      if (multiple !== 1 && Math.abs(Math.log(ratio * multiple)) < 0.35) {
        return { price: 1 / multiple, shares: multiple, label: declared.map((a) => a.purpose).join('; ') };
      }
      // A demerger has no ratio: the special opening session sets the parent's
      // new price. The share count is unchanged, so volumes are left alone.
      if (declared.some((a) => a.kind === 'DEMERGER') && ratio < 1) {
        return { price: ratio, shares: 1, label: 'DEMERGER' };
      }
      rights = declared.some((a) => a.kind === 'RIGHTS');
    }

    // Nothing declared: always so on BSE, whose actions have no public file.
    // Price bands keep a share within 20% of its last close, so a whole day
    // traded beyond that is a restatement, not a move.
    const newIsin = row.isin !== chain.isin;
    const gapDown = row.high < chain.close * 0.75;
    const gapUp = row.low > chain.close * 1.5;

    if (newIsin && (gapDown || gapUp)) {
      const observed = gapDown ? 1 / ratio : ratio;
      const m = nearest(FACE_VALUE_MULTIPLES, observed);
      if (Math.abs(Math.log(m / observed)) < 0.35) {
        return gapDown
          ? { price: 1 / m, shares: m, label: `SPLIT ${m}:1` }
          : { price: m, shares: 1 / m, label: `CONSOLIDATION 1:${m}` };
      }
    }
    // After a long suspension a share can reopen anywhere, so the gap is real.
    if (gapDown && this.idx - chain.lastIdx <= 5) {
      const m = nearest(BONUS_MULTIPLES, 1 / ratio);
      // A deeply discounted rights issue drops the price the same way, but
      // nobody holds more shares for it, so only the price is restated.
      if (!rights && Math.abs(Math.log(m * ratio)) < 0.08) {
        return { price: 1 / m, shares: m, label: `BONUS OR SPLIT, ${m} FOR 1` };
      }
      return { price: ratio, shares: 1, label: rights ? 'RIGHTS ISSUE' : 'EX-DATE PRICE RESET' };
    }
    return null;
  }

  /** Every security that traded in the last session added. */
  results(): ScanRow[] {
    const out: ScanRow[] = [];
    for (const c of new Set(this.byIsin.values())) {
      if (c.lastIdx !== this.idx) continue;
      const sessions = this.idx - c.firstIdx + 1;
      const seasoned = sessions >= MIN_SESSIONS_FOR_EXTREMES;
      const { row } = c;
      out.push({
        isin: row.isin,
        symbol: row.symbol,
        ticker: appTicker(row),
        name: row.companyName,
        exchange: row.exchange,
        series: row.series,
        kind: isFundIsin(row.isin) ? 'ETF' : 'STOCK',
        bseSymbol: c.bseSymbol,
        formerSymbols: c.symbols.filter((s) => s !== row.symbol),
        marketCapInr: null,
        close: row.close,
        dayChangePct: c.prevClose ? (row.close / c.prevClose - 1) * 100 : null,
        high52: c.high52,
        high52Date: c.high52Date,
        low52: c.low52,
        low52Date: c.low52Date,
        isHigh: seasoned && c.high52Date === this.date,
        isLow: seasoned && c.low52Date === this.date,
        pctFromHigh: (row.close / c.high52 - 1) * 100,
        pctFromLow: (row.close / c.low52 - 1) * 100,
        volume: row.volume,
        avgVol5: this.averageVolume(c, 5),
        avgVol10: this.averageVolume(c, 10),
        avgVol20: this.averageVolume(c, 20),
        turnoverInr: row.turnoverInr,
        deliveryPct: row.deliveryPct,
        sessions,
        adjustment: c.adjustment,
      });
    }
    return out;
  }

  /**
   * Mean over the `n` market sessions before today. A session the share did not
   * trade counts as zero volume. Null until it has been listed for `n` of them.
   */
  private averageVolume(c: Chain, n: number): number | null {
    if (c.exchangeSince > this.idx - n) return null;
    const total = c.volumes
      .filter((v) => v.idx >= this.idx - n && v.idx < this.idx)
      .reduce((s, v) => s + v.volume, 0);
    return total > 0 ? total / n : null;
  }
}

export function appTicker(row: Pick<EodRow, 'symbol' | 'exchange' | 'series'>): string {
  if (row.exchange === 'BSE') return `${row.symbol}.BO`;
  return row.series === 'SM' || row.series === 'ST' ? `${row.symbol}-${row.series}.NS` : `${row.symbol}.NS`;
}
