import * as XLSX from 'xlsx';
import { isMutualFundSymbol } from '../../common/asset-class';

/**
 * The rules of the Zerodha sync, free of I/O so each can be tested alone:
 * which day a reading belongs to, how many shares a holdings line stands for,
 * how fills become ledger trades, and how the book is compared.
 */

export const QTY_EPSILON = 1e-4;
const IST_OFFSET_MS = 330 * 60 * 1000;
const DAY_MS = 86_400_000;

/* ── Time ────────────────────────────────────────────────────────────────── */

const ist = (now: Date) => new Date(now.getTime() + IST_OFFSET_MS);

export const istToday = (now: Date) => ist(now).toISOString().slice(0, 10);

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

/**
 * The day Zerodha's books are on. Holdings roll to the new day during the
 * early morning, so a reading before 8 AM IST still describes yesterday.
 */
export function sessionDay(now: Date): string {
  const local = ist(now);
  const day = local.toISOString().slice(0, 10);
  return local.getUTCHours() < 8 ? addDays(day, -1) : day;
}

/** Zerodha ends every API session at 6 AM IST. */
export function tokenExpiry(now: Date): Date {
  const local = ist(now);
  const six = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), 6);
  return new Date((local.getTime() < six ? six : six + DAY_MS) - IST_OFFSET_MS);
}

/** No more equity fills for `day` can arrive: the closing session ends at 4 PM IST. */
export function dayIsClosed(day: string, now: Date): boolean {
  const today = istToday(now);
  return day < today || (day === today && ist(now).getUTCHours() >= 16);
}

/* ── Holdings ────────────────────────────────────────────────────────────── */

export interface KiteHolding {
  tradingsymbol: string;
  exchange: string;
  isin: string;
  quantity: number;
  t1_quantity?: number;
  used_quantity?: number;
  collateral_quantity?: number;
  average_price?: number;
  last_price?: number;
  mtf?: { quantity?: number; used_quantity?: number };
}

export interface KiteFundHolding {
  tradingsymbol: string;
  fund: string;
  quantity: number;
  pledged_quantity?: number;
  average_price?: number;
  last_price?: number;
}

export interface BrokerHolding {
  symbol: string;
  isin: string | null;
  name: string | null;
  /** Shares owned at the open of the day, before that day's trades. */
  quantity: number;
  avgPrice: number | null;
  price: number | null;
  pledged: number;
  isFund: boolean;
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/**
 * Shares owned when the day opened.
 *
 * Kite splits one position over several fields. `quantity` is only the settled,
 * free part: shares bought yesterday (t1), pledged (collateral) and bought on
 * margin (mtf) are counted elsewhere, and shares sold today move to `used`.
 * Comparing the open with Orbit360's previous close keeps today's trades out of the
 * comparison, so a trade waiting to be booked is never reported as a mismatch.
 */
export function ownedAtOpen(h: KiteHolding): number {
  return (
    n(h.quantity) +
    n(h.used_quantity) +
    n(h.t1_quantity) +
    n(h.collateral_quantity) +
    n(h.mtf?.quantity) +
    n(h.mtf?.used_quantity)
  );
}

/** One line per security; a stock held on both exchanges comes as two. */
export function toBrokerHoldings(stocks: KiteHolding[], funds: KiteFundHolding[]): BrokerHolding[] {
  const out = new Map<string, BrokerHolding>();
  const add = (h: BrokerHolding) => {
    if (h.quantity <= QTY_EPSILON) return;
    const key = h.isin ?? h.symbol;
    const cur = out.get(key);
    if (!cur) {
      out.set(key, h);
      return;
    }
    const total = cur.quantity + h.quantity;
    if (cur.avgPrice !== null && h.avgPrice !== null) {
      cur.avgPrice = (cur.avgPrice * cur.quantity + h.avgPrice * h.quantity) / total;
    }
    cur.quantity = total;
    cur.pledged += h.pledged;
  };
  for (const h of stocks) {
    add({
      symbol: h.tradingsymbol,
      isin: h.isin?.trim().toUpperCase() || null,
      name: null,
      quantity: ownedAtOpen(h),
      avgPrice: n(h.average_price) || null,
      price: n(h.last_price) || null,
      pledged: n(h.collateral_quantity),
      isFund: false,
    });
  }
  for (const f of funds) {
    const isin = f.tradingsymbol?.trim().toUpperCase();
    add({
      symbol: isin,
      isin: isin || null,
      name: f.fund ?? null,
      // Unlike a pledged share, Kite's docs do not say where a pledged unit is
      // counted. `quantity` is the folio's holding.
      quantity: n(f.quantity),
      avgPrice: n(f.average_price) || null,
      price: n(f.last_price) || null,
      pledged: n(f.pledged_quantity),
      isFund: true,
    });
  }
  return [...out.values()];
}

/* ── Fills ───────────────────────────────────────────────────────────────── */

export type Side = 'BUY' | 'SELL';

export interface FillInput {
  day: string;
  exchange: string;
  tradingSymbol: string;
  isin: string | null;
  side: Side;
  quantity: number;
  price: number;
  product: string | null;
  tradeId: string;
  orderId: string | null;
  time: string | null;
}

export interface KiteTrade {
  trade_id: string | number;
  order_id?: string | number;
  exchange: string;
  tradingsymbol: string;
  transaction_type: string;
  product?: string;
  average_price: number;
  quantity?: number;
  /** The documentation's table calls it `filled`; its sample calls it `quantity`. */
  filled?: number;
  fill_timestamp?: string;
  exchange_timestamp?: string;
}

/** Shares and ETFs only. Futures, options, currency and commodities are not in an Orbit360 book. */
const CASH_EXCHANGES = new Set(['NSE', 'BSE']);

export function fromKiteTrades(trades: KiteTrade[], fallbackDay: string): { fills: FillInput[]; otherSegments: number } {
  const fills: FillInput[] = [];
  let otherSegments = 0;
  for (const t of trades) {
    const side = String(t.transaction_type).toUpperCase();
    const quantity = n(t.quantity) || n(t.filled);
    if (!CASH_EXCHANGES.has(t.exchange)) {
      otherSegments += 1;
      continue;
    }
    if ((side !== 'BUY' && side !== 'SELL') || quantity <= 0 || !(t.average_price > 0)) continue;
    const stamp = [t.fill_timestamp, t.exchange_timestamp].find((s) => /^\d{4}-\d{2}-\d{2}/.test(s ?? '')) ?? null;
    fills.push({
      day: stamp ? stamp.slice(0, 10) : fallbackDay,
      exchange: t.exchange,
      tradingSymbol: t.tradingsymbol.toUpperCase(),
      isin: null,
      side,
      quantity,
      price: t.average_price,
      product: t.product ?? null,
      tradeId: String(t.trade_id),
      orderId: t.order_id !== undefined ? String(t.order_id) : null,
      time: stamp && stamp.length >= 19 ? stamp.slice(11, 19) : null,
    });
  }
  return { fills, otherSegments };
}

/** Leading zeros dropped: a spreadsheet turns the trade ID into a number. */
export const fillId = (clientId: string, f: FillInput) =>
  `${clientId}:${f.day}:${f.exchange}:${f.tradeId.replace(/^0+(?=.)/, '')}:${f.side}`;

/** RELIANCE-BE is RELIANCE in another series. Emerge names keep -SM/-ST, as Orbit360's symbols do. */
export const stripSeries = (symbol: string) => symbol.toUpperCase().replace(/-(EQ|BE|BZ|BL|IL)$/, '');

/** The symbol with every series gone, to line up the API and the tradebook. */
export const bareSymbol = (symbol: string) => stripSeries(symbol).replace(/-(SM|ST)$/, '');

/* ── Tradebook file ──────────────────────────────────────────────────────── */

export interface Tradebook {
  fills: FillInput[];
  /** The Zerodha ID the file says it belongs to, when it says. */
  userId: string | null;
  otherSegments: number;
  /** 1-based file lines that could not be read. */
  unreadable: number[];
}

const norm = (v: unknown) => String(v ?? '').toLowerCase().replace(/[^a-z]/g, '');

const USER_ID = /^[A-Z]{1,3}[A-Z0-9]{3,7}$/;

function readNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v ?? '').replace(/[,₹\s]/g, '');
  return /^\d*\.?\d+$/.test(s) ? Number(s) : null;
}

function validDay(y: number, m: number, d: number): string | null {
  const date = new Date(Date.UTC(y, m - 1, d));
  if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d || y < 2000) return null;
  return date.toISOString().slice(0, 10);
}

/**
 * Console lets each client choose how its reports print dates, so 04/09/2026
 * can mean two days. The file settles it when any row has a number above 12.
 * A file that never does is read day first, the Indian order.
 */
function dayReader(values: unknown[]): (v: unknown) => string | null {
  const pairs = values
    .map((v) => /^(\d{1,2})[-/.](\d{1,2})[-/.]\d{4}/.exec(String(v ?? '').trim()))
    .filter((m): m is RegExpExecArray => !!m);
  const monthFirst = pairs.some((m) => Number(m[2]) > 12) && !pairs.some((m) => Number(m[1]) > 12);
  return (v) => {
    if (typeof v === 'number') {
      const p = XLSX.SSF.parse_date_code(v);
      return p ? validDay(p.y, p.m, p.d) : null;
    }
    const s = String(v ?? '').trim();
    const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    if (iso) return validDay(Number(iso[1]), Number(iso[2]), Number(iso[3]));
    const m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/.exec(s);
    if (!m) return null;
    const [a, b, y] = [Number(m[1]), Number(m[2]), Number(m[3])];
    return monthFirst ? validDay(y, a, b) : validDay(y, b, a);
  };
}

export class TradebookError extends Error {}

/** Reads the equity tradebook Zerodha Console exports, as .csv or .xlsx. */
export function parseTradebook(file: Buffer, fileName: string): Tradebook {
  let book: XLSX.WorkBook;
  try {
    // raw: a CSV cell stays the text it is, or XLSX would guess at the dates.
    book = XLSX.read(file, { type: 'buffer', raw: true });
  } catch {
    throw new TradebookError('The file could not be opened. Upload the .csv or .xlsx tradebook from Zerodha Console.');
  }

  for (const name of book.SheetNames) {
    const grid: unknown[][] = XLSX.utils.sheet_to_json(book.Sheets[name], { header: 1, raw: true, defval: '', blankrows: true });
    const head = grid.slice(0, 60).findIndex((r) => {
      const h = r.map(norm);
      return ['symbol', 'tradedate', 'tradetype', 'quantity', 'price', 'tradeid'].every((k) => h.includes(k));
    });
    if (head < 0) continue;

    const headers = grid[head].map(norm);
    const col = (k: string) => headers.indexOf(k);
    const at = (r: unknown[], k: string) => (col(k) >= 0 ? r[col(k)] : '');
    const body = grid.slice(head + 1);
    const toDay = dayReader(body.map((r) => at(r, 'tradedate')));

    let userId: string | null = null;
    for (const r of grid.slice(0, head)) {
      const i = r.findIndex((c) => norm(c) === 'clientid');
      const v = i >= 0 ? r.slice(i + 1).map((c) => String(c).trim().toUpperCase()).find((c) => USER_ID.test(c)) : undefined;
      if (v) userId = v;
    }
    userId ??= /tradebook[-_ ]([A-Za-z0-9]+)[-_ ]/i.exec(fileName)?.[1]?.toUpperCase() ?? null;
    if (userId && !USER_ID.test(userId)) userId = null;

    const fills: FillInput[] = [];
    const unreadable: number[] = [];
    let otherSegments = 0;
    body.forEach((r, i) => {
      const symbol = String(at(r, 'symbol')).trim().toUpperCase();
      if (!symbol && !String(at(r, 'tradeid')).trim()) return;
      const exchange = String(at(r, 'exchange') || 'NSE').trim().toUpperCase();
      const segment = String(at(r, 'segment') || 'EQ').trim().toUpperCase();
      if (segment !== 'EQ' || !CASH_EXCHANGES.has(exchange)) {
        otherSegments += 1;
        return;
      }
      const side = String(at(r, 'tradetype')).trim().toUpperCase();
      const day = toDay(at(r, 'tradedate'));
      const quantity = readNumber(at(r, 'quantity'));
      const price = readNumber(at(r, 'price'));
      const tradeId = String(at(r, 'tradeid')).trim();
      if (!symbol || !day || !quantity || !price || !tradeId || (side !== 'BUY' && side !== 'SELL')) {
        unreadable.push(head + i + 2);
        return;
      }
      const series = String(at(r, 'series')).trim().toUpperCase();
      const isin = String(at(r, 'isin')).trim().toUpperCase();
      fills.push({
        day,
        exchange,
        tradingSymbol: (series === 'SM' || series === 'ST') && !/-(SM|ST)$/.test(symbol) ? `${symbol}-${series}` : symbol,
        isin: /^[A-Z]{2}[A-Z0-9]{9}\d$/.test(isin) ? isin : null,
        side,
        quantity,
        price,
        product: null,
        tradeId,
        orderId: String(at(r, 'orderid')).trim() || null,
        time: /(\d{2}:\d{2}:\d{2})/.exec(String(at(r, 'orderexecutiontime')))?.[1] ?? null,
      });
    });
    return { fills, userId, otherSegments, unreadable };
  }
  throw new TradebookError(
    'This is not a Zerodha tradebook. In Console open Reports, then Tradebook, choose Equity and the dates, and download the CSV.',
  );
}

/* ── Fills → trades ──────────────────────────────────────────────────────── */

export interface StoredFill {
  id: string;
  day: string;
  exchange: string;
  tradingSymbol: string;
  isin: string | null;
  ticker: string | null;
  side: string;
  quantity: number;
  price: number;
  product: string | null;
  time: string | null;
  source: string;
  state: string;
  reference: string | null;
  lastError: string | null;
}

export interface LedgerTrade {
  ticker: string | null;
  type: string;
  quantity: number | null;
  /** IST calendar day. */
  day: string;
}

export type TradeStatus =
  /** On the ledger with the same day, side, symbol and quantity. */
  | 'ON_LEDGER'
  /** Not on the ledger; can be booked. */
  | 'READY'
  /** Today's trade; more fills may still arrive. */
  | 'MARKET_OPEN'
  | 'NEEDS_SYMBOL'
  /** The ledger has this day, side and symbol with another quantity. */
  | 'DIFFERS'
  /** The same trade sits on the ledger a few days away. */
  | 'POSSIBLE_DUPLICATE'
  /** Bought and sold in full the same day. */
  | 'INTRADAY'
  /** The date is one the ledger replay would ignore. */
  | 'BLOCKED'
  | 'IGNORED';

export interface BrokerTrade {
  /** "<day>|<symbol>|<side>" */
  key: string;
  day: string;
  side: Side;
  ticker: string | null;
  symbol: string;
  isin: string | null;
  quantity: number;
  price: number;
  amount: number;
  fills: number;
  status: TradeStatus;
  /** Why it is not simply ready, in words for the page. */
  note: string | null;
  ledgerQuantity: number;
  source: 'API' | 'TRADEBOOK' | 'MIXED';
  /** What booking would write: the fills not booked yet. */
  open: { ids: string[]; quantity: number; amount: number };
  batches: number;
  firstTime: string;
  lastTime: string;
  lastError: string | null;
}

const near = (a: number, b: number) => Math.abs(a - b) < QTY_EPSILON;
const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((s, x) => s + f(x), 0);
const money = (v: number) => Math.round(v * 100) / 100;

/** How far apart a hand-entered date and the real one are still the same trade. */
const DUPLICATE_WINDOW_DAYS = 5;

/**
 * Folds fills into one trade per day, side and security, which is how the
 * ledger records them, and decides what each needs.
 *
 * The ledger itself is the evidence of what is booked, not a flag of ours. A
 * trade typed in by hand, imported from a contract note, or written just before
 * a crash all read as ON_LEDGER, so a repeat sync cannot double a position.
 */
export function buildTrades(
  fills: StoredFill[],
  ledger: LedgerTrade[],
  now: Date,
  blocked: (day: string, side: Side) => string | null,
): BrokerTrade[] {
  const groups = new Map<string, StoredFill[]>();
  for (const f of fills) {
    // An intraday-product trade never reaches the demat.
    if (f.product === 'MIS') continue;
    const key = `${f.day}|${f.ticker ?? bareSymbol(f.tradingSymbol)}|${f.side}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }

  const onLedger = new Map<string, number>();
  for (const t of ledger) {
    if (!t.ticker || (t.type !== 'BUY' && t.type !== 'SELL')) continue;
    const key = `${t.day}|${t.ticker.toUpperCase()}|${t.type}`;
    onLedger.set(key, (onLedger.get(key) ?? 0) + Math.abs(t.quantity ?? 0));
  }

  const trades: BrokerTrade[] = [];
  for (const [key, all] of groups) {
    const ignored = all.every((f) => f.state === 'IGNORED');
    const live = ignored ? all : all.filter((f) => f.state !== 'IGNORED');
    const [first] = live;
    const side = first.side as Side;
    const quantity = sum(live, (f) => f.quantity);
    const amount = sum(live, (f) => f.quantity * f.price);
    const bookedFills = live.filter((f) => f.state === 'BOOKED');
    const open = live.filter((f) => f.state === 'NEW');
    const ledgerQuantity = onLedger.get(key) ?? 0;
    const sources = new Set(live.map((f) => f.source));
    const times = live.map((f) => f.time ?? '').sort();

    let status: TradeStatus = 'READY';
    let note: string | null = null;
    if (ignored) status = 'IGNORED';
    else if (!first.ticker) {
      status = 'NEEDS_SYMBOL';
      note = `No NSE or BSE listing found for ${first.tradingSymbol}.`;
    } else if (near(ledgerQuantity, quantity)) status = 'ON_LEDGER';
    else if (!near(ledgerQuantity, sum(bookedFills, (f) => f.quantity)) || open.length === 0) {
      status = 'DIFFERS';
      note = `The ledger has ${ledgerQuantity} for this day, Zerodha has ${quantity}. Correct it on the Transactions page.`;
    } else if (!dayIsClosed(first.day, now)) {
      status = 'MARKET_OPEN';
      note = 'Can be booked after 4 PM, once the day is complete.';
    } else {
      note = blocked(first.day, side);
      if (note) status = 'BLOCKED';
    }

    trades.push({
      key,
      day: first.day,
      side,
      ticker: first.ticker,
      symbol: first.tradingSymbol,
      isin: live.find((f) => f.isin)?.isin ?? null,
      quantity,
      price: amount / quantity,
      amount: money(amount),
      fills: live.length,
      status,
      note,
      ledgerQuantity,
      source: sources.size > 1 ? 'MIXED' : ([...sources][0] as 'API' | 'TRADEBOOK'),
      open: {
        ids: open.map((f) => f.id),
        quantity: sum(open, (f) => f.quantity),
        amount: money(sum(open, (f) => f.quantity * f.price)),
      },
      batches: new Set(bookedFills.map((f) => f.reference)).size,
      firstTime: times[0],
      lastTime: times[times.length - 1],
      lastError: status === 'ON_LEDGER' ? null : (open.find((f) => f.lastError)?.lastError ?? null),
    });
  }

  // Ledger trades no Zerodha trade accounts for: each may be a trade entered
  // under the wrong date, and is claimed by one trade only.
  const byKey = new Map(trades.map((t) => [t.key, t]));
  const spare = [...onLedger]
    .filter(([key]) => !byKey.has(key))
    .map(([key, quantity]) => {
      const [day, ticker, type] = key.split('|');
      return { day, ticker, type, quantity };
    });

  for (const t of trades) {
    if (t.status !== 'READY' || t.batches > 0) continue;
    const other = byKey.get(`${t.day}|${t.ticker}|${t.side === 'BUY' ? 'SELL' : 'BUY'}`);
    if (other && near(other.quantity, t.quantity) && other.ledgerQuantity === 0) {
      t.status = 'INTRADAY';
      t.note = 'Bought and sold in full the same day. Book both sides only if the client report should show it.';
      continue;
    }
    const i = spare.findIndex(
      (l) =>
        l.ticker === t.ticker &&
        l.type === t.side &&
        near(l.quantity, t.quantity) &&
        Math.abs(Date.parse(l.day) - Date.parse(t.day)) <= DUPLICATE_WINDOW_DAYS * DAY_MS,
    );
    if (i >= 0) {
      t.status = 'POSSIBLE_DUPLICATE';
      t.note = `The ledger has the same trade dated ${spare[i].day}. Correct that date, or book this if they are two trades.`;
      spare.splice(i, 1);
    }
  }

  return trades.sort((a, b) => b.day.localeCompare(a.day) || a.symbol.localeCompare(b.symbol) || a.side.localeCompare(b.side));
}

/**
 * The order to book in. Within a day a purchase goes by its first fill and a
 * sale by its last, so a sale never runs before the shares it needs.
 */
export function bookingOrder(a: BrokerTrade, b: BrokerTrade): number {
  const at = (t: BrokerTrade) => (t.side === 'BUY' ? t.firstTime : t.lastTime);
  return a.day.localeCompare(b.day) || at(a).localeCompare(at(b)) || a.side.localeCompare(b.side);
}

/* ── Holdings comparison ─────────────────────────────────────────────────── */

export type HoldingStatus = 'MATCHED' | 'QUANTITY' | 'ONLY_ZERODHA' | 'ONLY_GGC';

export interface ReconcileRow {
  symbol: string;
  isin: string | null;
  company: string;
  zerodha: number;
  ggc: number;
  /** Zerodha − Orbit360. */
  diff: number;
  /** diff at Orbit360's close; null when unpriced. */
  value: number | null;
  status: HoldingStatus;
  /** The unbooked Zerodha trades of earlier days add up to exactly this gap. */
  explainedByTrades: boolean;
  pledged: number;
}

export interface ReconcileReport {
  /** The close the two books are compared at, YYYY-MM-DD. */
  asOf: string;
  checkedAt: string;
  rows: ReconcileRow[];
  matched: number;
  mismatched: number;
  /** Mismatches no waiting trade accounts for. */
  unexplained: number;
  /** Value of what both books cover, at Orbit360's closes and each side's own quantities. */
  ggcValue: number;
  zerodhaValue: number;
  /** Orbit360 funds Zerodha does not report: held with the fund house, so not compared. */
  fundsElsewhere: number;
}

export interface BookSide {
  positions: Array<{ ticker: string; company: string; isin: string | null; quantity: number; closingPrice: number }>;
  symbolByIsin: Record<string, string>;
  quotes: Record<string, { price: number | null; company: string }>;
}

export function reconcileHoldings(
  asOf: string,
  now: Date,
  book: BookSide,
  holdings: BrokerHolding[],
  trades: BrokerTrade[],
): ReconcileReport {
  const positions = book.positions.filter((p) => p.quantity > QTY_EPSILON);
  const bySymbol = new Map(positions.map((p) => [p.ticker.toUpperCase(), p]));
  const byIsin = new Map(positions.filter((p) => p.isin).map((p) => [p.isin!, p]));

  // What the trades still waiting would do to each position by that close.
  const waiting = new Map<string, number>();
  for (const t of trades) {
    if (t.day > asOf || !t.ticker || t.status === 'ON_LEDGER' || t.status === 'IGNORED' || t.status === 'DIFFERS') continue;
    waiting.set(t.ticker, (waiting.get(t.ticker) ?? 0) + (t.side === 'BUY' ? 1 : -1) * t.open.quantity);
  }

  const rows: ReconcileRow[] = [];
  const seen = new Set<string>();
  let ggcValue = 0;
  let zerodhaValue = 0;
  const push = (r: Omit<ReconcileRow, 'diff' | 'value' | 'status' | 'explainedByTrades'>, price: number | null) => {
    const diff = r.zerodha - r.ggc;
    const status: HoldingStatus = near(diff, 0)
      ? 'MATCHED'
      : r.ggc <= QTY_EPSILON
        ? 'ONLY_ZERODHA'
        : r.zerodha <= QTY_EPSILON
          ? 'ONLY_GGC'
          : 'QUANTITY';
    if (price !== null) {
      ggcValue += r.ggc * price;
      zerodhaValue += r.zerodha * price;
    }
    rows.push({
      ...r,
      diff: status === 'MATCHED' ? 0 : diff,
      value: status === 'MATCHED' ? 0 : price === null ? null : diff * price,
      status,
      explainedByTrades: status !== 'MATCHED' && near(waiting.get(r.symbol) ?? 0, diff),
    });
  };

  for (const h of holdings) {
    const symbol = (h.isin && book.symbolByIsin[h.isin]) || null;
    const p = (h.isin && byIsin.get(h.isin)) || (symbol && bySymbol.get(symbol.toUpperCase())) || undefined;
    if (p) seen.add(p.ticker);
    const name = p?.ticker ?? symbol ?? h.symbol;
    const quote = book.quotes[name];
    push(
      {
        symbol: name,
        isin: h.isin,
        company: p?.company ?? h.name ?? quote?.company ?? h.symbol,
        zerodha: h.quantity,
        ggc: p?.quantity ?? 0,
        pledged: h.pledged,
      },
      p ? p.closingPrice : (quote?.price ?? h.price),
    );
  }

  let fundsElsewhere = 0;
  for (const p of positions) {
    if (seen.has(p.ticker)) continue;
    if (isMutualFundSymbol(p.ticker)) {
      fundsElsewhere += 1;
      continue;
    }
    push({ symbol: p.ticker, isin: p.isin, company: p.company, zerodha: 0, ggc: p.quantity, pledged: 0 }, p.closingPrice);
  }

  rows.sort(
    (a, b) =>
      Number(a.status === 'MATCHED') - Number(b.status === 'MATCHED') ||
      Math.abs(b.value ?? 0) - Math.abs(a.value ?? 0) ||
      a.symbol.localeCompare(b.symbol),
  );
  const mismatched = rows.filter((r) => r.status !== 'MATCHED');
  return {
    asOf,
    checkedAt: now.toISOString(),
    rows,
    matched: rows.length - mismatched.length,
    mismatched: mismatched.length,
    unexplained: mismatched.filter((r) => !r.explainedByTrades).length,
    ggcValue,
    zerodhaValue,
    fundsElsewhere,
  };
}

