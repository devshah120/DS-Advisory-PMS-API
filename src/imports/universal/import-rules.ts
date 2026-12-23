import { createHash } from 'crypto';
import { displaySymbol } from '../../common/market-scope';
import { isMutualFundSymbol } from '../../common/asset-class';
import { istDay } from '../../holdings/ledger-replay';

/**
 * The decisions behind a file import's preview, with no database or network:
 * which rows are already on the ledger, which the opening position already
 * contains, and which Orbit360 cannot book at all.
 */

export type ImportAction =
  | 'BUY'
  | 'SELL'
  | 'DIVIDEND'
  | 'REINVEST'
  | 'BONUS'
  | 'SPLIT'
  | 'INTEREST'
  | 'FEE'
  | 'TAX'
  | 'TRANSFER_IN'
  | 'TRANSFER_OUT';

export const IMPORT_ACTIONS: ImportAction[] = [
  'BUY', 'SELL', 'DIVIDEND', 'REINVEST', 'BONUS', 'SPLIT', 'INTEREST', 'FEE', 'TAX', 'TRANSFER_IN', 'TRANSFER_OUT',
];

/** Actions a confirmed row can be written as. The rest have no ledger type every engine reads the same way. */
export const BOOKABLE_ACTIONS: ReadonlySet<ImportAction> = new Set(['BUY', 'SELL', 'DIVIDEND', 'REINVEST', 'BONUS', 'FEE'] as ImportAction[]);

export const NOT_BOOKED_REASON: Partial<Record<ImportAction, string>> = {
  SPLIT: 'Splits are booked automatically from corporate actions. Check the Stock Splits desk.',
  INTEREST: 'Orbit360 has no ledger entry for interest.',
  TAX: 'Orbit360 has no ledger entry for tax withheld.',
  TRANSFER_IN: 'A transfer has no cost, so returns and tax lots cannot read it. Map this action to Buy to book it at a price.',
  TRANSFER_OUT: 'A transfer has no proceeds, so returns and tax lots cannot read it. Map this action to Sell to book it at a price.',
};

export interface LedgerRow {
  ticker: string | null;
  type: string;
  quantity: number | null;
  amount: number;
  date: Date;
  reference: string | null;
}

export interface CandidateRow {
  key: string;
  action: ImportAction;
  symbol: string;
  quantity: number | null;
  amount: number | null;
  /** YYYY-MM-DD */
  date: string;
  tradeId: string | null;
  reference: string;
}

/** RELIANCE.NS and RELIANCE.BO are the same shares. */
export const bareTicker = (t: string | null | undefined) => displaySymbol((t ?? '').toUpperCase());

/* ── References ──────────────────────────────────────────────────────────── */

export const IMPORT_REFERENCE = /^IMP-[0-9a-f]{20}(-D)?( .{1,80})?$/;

/**
 * A row's identity, whatever file it arrives in: the same trade in this
 * month's export and next month's gets the same reference, so it books once.
 * The broker's own trade number is appended for people reading the ledger.
 */
export function importReference(row: {
  symbol: string;
  action: string;
  date: string;
  quantity: number | null;
  amount: number | null;
  tradeId?: string | null;
  seq: number;
}): string {
  const tradeId = row.tradeId?.replace(/\s+/g, ' ').trim() || null;
  const key = [
    row.symbol.toUpperCase(),
    row.action,
    row.date,
    row.quantity === null ? '' : row.quantity.toFixed(6),
    // With a trade number the amount can be left out, so a corrected charge is still the same trade.
    tradeId ?? (row.amount === null ? '' : row.amount.toFixed(2)),
    row.seq,
  ].join('|');
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 20);
  return `IMP-${hash}${tradeId ? ` ${tradeId.slice(0, 80)}` : ''}`;
}

/** Occurrence numbers for rows that are otherwise identical, in file order. */
export function sequence<T>(rows: T[], keyOf: (row: T) => string): number[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const k = keyOf(r);
    const n = seen.get(k) ?? 0;
    seen.set(k, n + 1);
    return n;
  });
}

/* ── Duplicates ──────────────────────────────────────────────────────────── */

export interface Duplicate {
  reason: string;
  /** The very row, booked from an earlier file. It cannot be booked again. */
  exact: boolean;
}

const DAY_MS = 86_400_000;
const daysApart = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / DAY_MS;
const pretty = (day: string) => {
  const [y, m, d] = day.split('-');
  return `${Number(d)} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]} ${y}`;
};
/** Statements round fund units to three places; shares are exact. */
const sameQuantity = (a: number, b: number, symbol: string) => Math.abs(a - b) < (isMutualFundSymbol(symbol) ? 0.0015 : 1e-6);

/**
 * Which of one client's rows the ledger already holds.
 *
 * A ledger row is matched to one file row at most, so a file with two
 * identical fills against one booked trade still offers the second. Trades
 * booked in a different grain also match: the day's fills of a stock that add
 * up to what the ledger holds for that day are the same trades.
 */
export function findDuplicates(rows: CandidateRow[], ledger: LedgerRow[]): Map<string, Duplicate> {
  const out = new Map<string, Duplicate>();
  const refs = new Set(ledger.map((l) => l.reference).filter((r): r is string => !!r));
  const pool = ledger.map((l) => ({ ...l, day: istDay(l.date), bare: bareTicker(l.ticker), used: false }));

  for (const r of rows) {
    if (!refs.has(r.reference) && !refs.has(`${r.reference}-D`)) continue;
    out.set(r.key, { reason: 'Already imported from an earlier file', exact: true });
    const own = pool.find((l) => !l.used && l.reference === r.reference);
    if (own) own.used = true;
  }

  const open = () => rows.filter((r) => !out.has(r.key));

  for (const r of open()) {
    if (!r.tradeId || r.tradeId.length < 5) continue;
    const id = r.tradeId.toUpperCase();
    const hit = pool.find(
      (l) => !l.used && l.bare === bareTicker(r.symbol) && (l.reference ?? '').toUpperCase().split(/[\s|/:,#]+/).includes(id) &&
        l.quantity !== null && r.quantity !== null && sameQuantity(Math.abs(l.quantity), r.quantity, r.symbol),
    );
    if (hit) {
      hit.used = true;
      out.set(r.key, { reason: `Trade ${r.tradeId} is already on the ledger`, exact: false });
    }
  }

  // Trades, one to one.
  const side = (a: ImportAction) => (a === 'BUY' || a === 'REINVEST' ? 'BUY' : a === 'SELL' ? 'SELL' : null);
  for (const r of open()) {
    const s = side(r.action);
    if (!s || r.quantity === null) continue;
    const hit = pool.find(
      (l) => !l.used && l.type === s && l.bare === bareTicker(r.symbol) && l.day === r.date && sameQuantity(Math.abs(l.quantity ?? 0), r.quantity!, r.symbol),
    );
    if (hit) {
      hit.used = true;
      out.set(r.key, { reason: `The ledger has the same ${s.toLowerCase()} on ${pretty(r.date)}`, exact: false });
    }
  }

  // Trades, a day's total against a day's total.
  const groups = new Map<string, CandidateRow[]>();
  for (const r of open()) {
    const s = side(r.action);
    if (!s || r.quantity === null) continue;
    const k = `${s}|${bareTicker(r.symbol)}|${r.date}`;
    groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  for (const [k, group] of groups) {
    const [s, bare, day] = k.split('|');
    const booked = pool.filter((l) => !l.used && l.type === s && l.bare === bare && l.day === day);
    if (booked.length === 0) continue;
    const total = (list: Array<{ quantity: number | null }>) => list.reduce((sum, x) => sum + Math.abs(x.quantity ?? 0), 0);
    if (!sameQuantity(total(group), total(booked), group[0].symbol)) continue;
    booked.forEach((l) => (l.used = true));
    group.forEach((r) => out.set(r.key, { reason: `These fills add up to the ${s.toLowerCase()} already booked on ${pretty(day)}`, exact: false }));
  }

  // Dividends. Corporate actions book them on the payment date net of tax, and
  // brokers credit them days later, sometimes gross. The closest date wins.
  for (const r of open()) {
    if (r.action !== 'DIVIDEND' || !r.amount) continue;
    const hit = pool
      .filter((l) => {
        if (l.used || (l.type !== 'DIVIDEND' && l.type !== 'SPECIAL_DIVIDEND') || l.bare !== bareTicker(r.symbol)) return false;
        const ratio = Math.abs(l.amount) / r.amount!;
        return daysApart(l.day, r.date) <= 35 && ratio > 0.65 && ratio < 1.55;
      })
      .sort((a, b) => daysApart(a.day, r.date) - daysApart(b.day, r.date))[0];
    if (hit) {
      hit.used = true;
      out.set(r.key, { reason: `A dividend of ${Math.abs(hit.amount).toFixed(2)} is already booked on ${pretty(hit.day)}`, exact: false });
    }
  }

  for (const r of open()) {
    if (r.action === 'FEE') {
      const hit = pool.find((l) => !l.used && l.type === 'FEES' && l.day === r.date && Math.abs(Math.abs(l.amount) - (r.amount ?? 0)) < 0.01);
      if (hit) {
        hit.used = true;
        out.set(r.key, { reason: `The ledger has the same fee on ${pretty(r.date)}`, exact: false });
      }
    } else if (r.action === 'BONUS') {
      const hit = pool.find((l) => (l.type === 'BONUS' || l.type === 'SPLIT') && l.bare === bareTicker(r.symbol) && daysApart(l.day, r.date) <= 20);
      if (hit) out.set(r.key, { reason: `A ${hit.type.toLowerCase()} is already booked on ${pretty(hit.day)}`, exact: false });
    }
  }
  return out;
}

/* ── Sales with nothing behind them ──────────────────────────────────────── */

/**
 * Sales that would exceed the holding at that point, walking the rows in
 * booking order from today's stored quantities. The usual cause is a file that
 * starts after the shares were bought.
 */
export function oversold(rows: CandidateRow[], held: Map<string, number>): Map<string, number> {
  const quantity = new Map([...held].map(([t, q]) => [bareTicker(t), q]));
  const out = new Map<string, number>();
  for (const r of rows) {
    if (r.quantity === null) continue;
    const t = bareTicker(r.symbol);
    const have = quantity.get(t) ?? 0;
    if (r.action === 'BUY' || r.action === 'REINVEST' || r.action === 'BONUS') quantity.set(t, have + r.quantity);
    else if (r.action === 'SELL') {
      if (r.quantity > have + 1e-6) out.set(r.key, have);
      else quantity.set(t, have - r.quantity);
    }
  }
  return out;
}

/* ── Accounts ────────────────────────────────────────────────────────────── */

export interface AccountClient {
  id: string;
  name: string;
  accountNumber: string;
  zerodhaUserId?: string | null;
}

const code = (s: string | null | undefined) => (s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

/** The client an account cell names, only when exactly one fits. */
export function matchAccount(identifier: string, clients: AccountClient[]): AccountClient | null {
  const id = code(identifier);
  if (!id) return null;
  const byCode = clients.filter((c) => code(c.accountNumber) === id || code(c.zerodhaUserId) === id);
  if (byCode.length > 0) return byCode.length === 1 ? byCode[0] : null;
  const byName = clients.filter((c) => code(c.name) === id);
  return byName.length === 1 ? byName[0] : null;
}
