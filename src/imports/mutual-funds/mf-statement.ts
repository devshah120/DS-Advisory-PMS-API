import { createHash } from 'crypto';
import { MF_ISIN, MF_ISIN_IN_TEXT } from '../../common/asset-class';

/**
 * Everything about reading a mutual fund statement that is not I/O: finding
 * the columns in an unknown table, reading Indian-formatted numbers and dates,
 * turning casparser's transaction types into ledger sides, cancelling
 * reversals, folding stamp duty into the purchase it was charged on, and the
 * deterministic hash re-imports are recognised by.
 *
 * Pure functions, so every rule here is pinned by mf-statement.spec.ts.
 */

// ── Columns ──────────────────────────────────────────────────────────────────

export const MF_FIELDS = [
  'scheme',
  'isin',
  'amfiCode',
  'folio',
  'units',
  'nav',
  'avgCost',
  'amount',
  'value',
  'date',
  'type',
] as const;
export type MfField = (typeof MF_FIELDS)[number];

/** Column index per field; null when the statement has no such column. */
export type ColumnMapping = Record<MfField, number | null>;

export const FIELD_LABELS: Record<MfField, string> = {
  scheme: 'Scheme name',
  isin: 'ISIN',
  amfiCode: 'AMFI scheme code',
  folio: 'Folio',
  units: 'Units / Qty',
  nav: 'NAV / Price (per unit)',
  avgCost: 'Avg NAV / Cost (per unit)',
  amount: 'Invested / Amount',
  value: 'Current value',
  date: 'Date',
  type: 'Transaction type',
};

/**
 * Header spellings per field, as AMC, RTA, broker and wealth-platform exports
 * print them. Matched on normalised words; the longest matching alias wins, so
 * "Avg NAV" is the average cost and not the NAV, and "NAV Date" is a date.
 */
const ALIASES: Record<MfField, string[]> = {
  scheme: [
    'scheme name', 'scheme', 'fund name', 'fund', 'mutual fund', 'mutual fund name', 'instrument',
    'instrument name', 'security', 'security name', 'scrip', 'scrip name', 'name', 'name of scheme',
    'investment', 'asset name', 'holding', 'holding name', 'product',
  ],
  isin: ['isin', 'isin code', 'isin no', 'isin number'],
  amfiCode: ['amfi code', 'amfi', 'scheme code', 'amfi scheme code', 'rta code', 'product code'],
  folio: ['folio', 'folio no', 'folio number', 'account no', 'account number'],
  units: [
    'units', 'unit', 'qty', 'quantity', 'balance units', 'closing units', 'no of units',
    'units held', 'closing balance', 'unit balance', 'holding units', 'current units', 'total units',
  ],
  nav: [
    'nav', 'price', 'rate', 'purchase nav', 'txn nav', 'transaction nav', 'nav per unit',
    'transaction price', 'trade price', 'current nav', 'latest nav', 'market price', 'ltp',
  ],
  avgCost: [
    'avg nav', 'average nav', 'avg cost', 'average cost', 'avg price', 'average price',
    'avg buy price', 'average buy price', 'avg purchase nav', 'average purchase nav',
    'cost per unit', 'avg cost per unit', 'buy avg', 'purchase price', 'avg buy nav',
  ],
  amount: [
    'amount', 'invested', 'invested amount', 'investment amount', 'invested value', 'cost',
    'cost value', 'total cost', 'purchase value', 'purchase amount', 'buy value', 'transaction amount',
    'txn amount', 'net amount', 'gross amount', 'total investment', 'amount invested', 'principal',
    'acquisition cost', 'book cost',
  ],
  value: [
    'current value', 'market value', 'value', 'valuation', 'present value', 'current valuation',
    'mkt value', 'current market value', 'closing value', 'total value', 'value as on',
  ],
  date: [
    'date', 'transaction date', 'txn date', 'trade date', 'nav date', 'purchase date', 'order date',
    'allotment date', 'investment date', 'value date', 'posting date',
  ],
  type: [
    'type', 'transaction type', 'txn type', 'transaction', 'transaction description', 'description',
    'order type', 'buy sell', 'action', 'trade type', 'nature', 'side', 'txn description',
    'particulars', 'remarks',
  ],
};

function normaliseHeader(text: string): string {
  return text
    .toLowerCase()
    .replace(/₹|rs\.?|inr|\(.*?\)/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** How strongly a header names a field: 0 = not at all. */
function headerScore(header: string, field: MfField): number {
  const h = normaliseHeader(header);
  if (!h) return 0;
  let best = 0;
  for (const alias of ALIASES[field]) {
    if (h === alias) best = Math.max(best, 100 + alias.length);
    else if (new RegExp(`(^| )${alias}( |$)`).test(h)) best = Math.max(best, alias.length);
  }
  return best;
}

export function emptyMapping(): ColumnMapping {
  return Object.fromEntries(MF_FIELDS.map((f): [MfField, null] => [f, null])) as ColumnMapping;
}

/**
 * Assigns columns to fields from a header row: every (column, field) pair is
 * scored, then taken greedily best-first, so each column feeds at most one
 * field and each field reads at most one column.
 */
export function detectMapping(headers: string[]): { mapping: ColumnMapping; recognised: number } {
  const pairs: { col: number; field: MfField; score: number }[] = [];
  headers.forEach((h, col) => {
    for (const field of MF_FIELDS) {
      const score = headerScore(h ?? '', field);
      if (score > 0) pairs.push({ col, field, score });
    }
  });
  pairs.sort((a, b) => b.score - a.score);

  const mapping = emptyMapping();
  const usedCols = new Set<number>();
  for (const p of pairs) {
    if (mapping[p.field] !== null || usedCols.has(p.col)) continue;
    mapping[p.field] = p.col;
    usedCols.add(p.col);
  }
  return { mapping, recognised: usedCols.size };
}

/** A mapping good enough to read rows by without a human. */
export function isUsableMapping(m: ColumnMapping): boolean {
  return (m.scheme !== null || m.isin !== null || m.amfiCode !== null) && m.units !== null;
}

// ── Values ───────────────────────────────────────────────────────────────────

/**
 * An Indian-formatted number: "1,00,036.00", "₹ 2,425.88", "(1,234.50)" and
 * "1,234.50 Dr" are negatives where bracketed or debited. Null for blanks,
 * dashes and anything that is not wholly a number.
 */
export function parseNumber(raw: unknown): number | null {
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  let s = raw.trim();
  if (!s || /^[-–—]+$/.test(s) || /^n\.?a\.?$/i.test(s)) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1);
  }
  if (/\bdr\.?$/i.test(s)) {
    negative = true;
    s = s.replace(/\bdr\.?$/i, '');
  }
  s = s.replace(/\bcr\.?$/i, '').replace(/₹|rs\.?|inr/gi, '').replace(/[,\s]/g, '');
  if (s.endsWith('-')) {
    negative = true;
    s = s.slice(0, -1);
  }
  if (!/^[-+]?\d*\.?\d+(e[-+]?\d+)?$/i.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return negative ? -Math.abs(n) : n;
}

const MONTHS: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

function monthOf(word: string): number | undefined {
  const w = word.toLowerCase();
  return MONTHS[w.slice(0, 4)] ?? MONTHS[w.slice(0, 3)];
}

function iso(y: number, m: number, d: number): string | null {
  if (y < 100) y += y < 70 ? 2000 : 1900;
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1960 || y > 2100) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Excel's day serial (1900 system) as an ISO date. */
export function excelSerialToIso(serial: number): string | null {
  if (!(serial > 20000 && serial < 80000)) return null;
  const ms = Math.round((serial - 25569) * 86_400_000);
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * A statement date in any of the forms Indian statements print: 2026-11-30,
 * 30-11-2026, 30/11/2026, 30.11.26, 30-Nov-2026, 30 Nov 2026, Nov 30, 2026, or
 * an Excel serial. Numeric dates are read day-first, as India writes them.
 */
export function parseStatementDate(raw: unknown): string | null {
  if (typeof raw === 'number') return excelSerialToIso(raw);
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) return raw.toISOString().slice(0, 10);
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/.exec(s);
  if (m) return iso(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/.exec(s);
  if (m) return iso(+m[3], +m[2], +m[1]);
  m = /^(\d{1,2})[-/.\s]+([A-Za-z]{3,9})[-/.,\s]+(\d{2,4})\b/.exec(s);
  if (m && monthOf(m[2])) return iso(+m[3], monthOf(m[2])!, +m[1]);
  m = /^([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(\d{4})\b/.exec(s);
  if (m && monthOf(m[1])) return iso(+m[3], monthOf(m[1])!, +m[2]);
  const serial = parseNumber(s);
  return serial !== null ? excelSerialToIso(serial) : null;
}

export function findIsin(...cells: unknown[]): string | null {
  for (const c of cells) {
    if (typeof c !== 'string') continue;
    const m = MF_ISIN_IN_TEXT.exec(c.toUpperCase());
    if (m) return m[0];
  }
  return null;
}

// ── Transaction types ────────────────────────────────────────────────────────

/** What a statement row does to the ledger. */
export type MfSide =
  | 'BUY'
  | 'SELL'
  | 'DIVIDEND'
  /** Dividend reinvested: income in, and the same amount spent on units. */
  | 'REINVEST'
  /** Stamp duty / STT: folded into the purchase or redemption it was charged on. */
  | 'CHARGE'
  | 'REVERSAL'
  | 'IGNORE';

/** casparser's TransactionType, as a ledger side. */
export function sideFromCasType(type: string | null | undefined): MfSide {
  switch ((type ?? '').toUpperCase()) {
    case 'PURCHASE':
    case 'PURCHASE_SIP':
    case 'SWITCH_IN':
    case 'SWITCH_IN_MERGER':
    case 'GIFT_IN':
      return 'BUY';
    case 'REDEMPTION':
    case 'SWITCH_OUT':
    case 'SWITCH_OUT_MERGER':
    case 'GIFT_OUT':
      return 'SELL';
    case 'DIVIDEND_PAYOUT':
      return 'DIVIDEND';
    case 'DIVIDEND_REINVEST':
      return 'REINVEST';
    case 'STAMP_DUTY_TAX':
    case 'STT_TAX':
      return 'CHARGE';
    case 'REVERSAL':
      return 'REVERSAL';
    default:
      // TDS_TAX, SEGREGATION, MISC, UNKNOWN: shown, never booked.
      return 'IGNORE';
  }
}

/**
 * A free-text type from a generic statement. Order matters: "Dividend
 * Reinvestment" is a reinvestment before it is a dividend, and "SIP Purchase
 * Reversal" is a reversal before it is a purchase.
 */
export function sideFromText(text: string | null | undefined): MfSide | null {
  const t = (text ?? '').toLowerCase();
  if (!t.trim()) return null;
  if (/revers|reject|failed|bounce|cancel/.test(t)) return 'REVERSAL';
  if (/stamp duty|\bstt\b|securities transaction tax/.test(t)) return 'CHARGE';
  if (/\btds\b/.test(t)) return 'IGNORE';
  if (/(dividend|idcw).*(reinvest)|reinvest/.test(t)) return 'REINVEST';
  if (/dividend|idcw/.test(t)) return 'DIVIDEND';
  if (/redee?m|redemption|\bsell\b|\bsold\b|switch[\s-]*out|\bswp\b|withdraw|stp[\s-]*out|transfer[\s-]*out|\bs\b/.test(t)) {
    return 'SELL';
  }
  if (/purchase|\bbuy\b|bought|\bsip\b|switch[\s-]*in|invest|stp[\s-]*in|transfer[\s-]*in|allot|\bnew\b|additional|systematic|\bb\b|\bp\b/.test(t)) {
    return 'BUY';
  }
  return null;
}

// ── Rows ─────────────────────────────────────────────────────────────────────

/** One statement row, normalised, before AMFI resolution. */
export interface StatementRow {
  /** Stable id within the statement (file order, from 1). */
  line: number;
  kind: 'TRANSACTION' | 'HOLDING';
  side: MfSide;
  rawType: string | null;
  /** YYYY-MM-DD; null on a holdings snapshot with no date column. */
  date: string | null;
  schemeName: string;
  folio: string | null;
  isin: string | null;
  amfiCode: string | null;
  /** Units, always positive. */
  units: number | null;
  /** Price per unit: the transaction NAV, or the average cost on a snapshot. */
  nav: number | null;
  /** Money, always positive: transaction amount, or invested cost on a snapshot. */
  amount: number | null;
  /** Stamp duty / STT folded into this row. */
  charges: number;
  currentValue: number | null;
  /** Problems a reviewer should see. A row with any is excluded by default. */
  issues: string[];
  /** Notes that do not stop the row being booked. */
  notes: string[];
  include: boolean;
}

export interface CasStatement {
  tier: 'cas';
  source: string | null;
  statementPeriod?: { from?: string; to?: string } | null;
  investorName?: string | null;
  transactions: Array<{
    isin: string | null;
    amfi: string | null;
    scheme: string | null;
    folio: string | null;
    date: string | null;
    type: string | null;
    description: string | null;
    units: number | null;
    nav: number | null;
    amount: number | null;
  }>;
  holdings: Array<{
    isin: string | null;
    amfi: string | null;
    scheme: string | null;
    folio: string | null;
    units: number | null;
    nav: number | null;
    value: number | null;
    cost: number | null;
    avgCost?: number | null;
    asOf: string | null;
  }>;
  warnings: string[];
}

function cleanIsin(value: string | null | undefined): string | null {
  const v = (value ?? '').trim().toUpperCase();
  return MF_ISIN.test(v) ? v : null;
}

/**
 * casparser's statement as rows. A detailed CAS yields its transactions (the
 * holdings it also reports are the closing balance those transactions add up
 * to, and booking both would count every unit twice); a summary CAS or an
 * NSDL/CDSL one has holdings only, and yields those.
 */
export function rowsFromCas(cas: CasStatement): { rows: StatementRow[]; mode: 'transactions' | 'holdings' } {
  if (cas.transactions.length > 0) {
    const rows = cas.transactions.map((t, i): StatementRow => {
      const side = sideFromCasType(t.type);
      return {
        line: i + 1,
        kind: 'TRANSACTION',
        side,
        rawType: t.type,
        date: parseStatementDate(t.date ?? ''),
        schemeName: (t.scheme ?? '').trim(),
        folio: t.folio?.trim() || null,
        isin: cleanIsin(t.isin),
        amfiCode: t.amfi?.trim() || null,
        units: t.units !== null && t.units !== undefined ? Math.abs(t.units) : null,
        nav: t.nav ?? null,
        amount: t.amount !== null && t.amount !== undefined ? Math.abs(t.amount) : null,
        charges: 0,
        currentValue: null,
        issues: [],
        notes: [],
        include: true,
        // Kept for reversal matching: which way the reversed units moved.
        ...(side === 'REVERSAL' ? { reversedSign: Math.sign(t.units ?? t.amount ?? 0) } : {}),
      } as StatementRow;
    });
    return { rows: settleTransactions(rows), mode: 'transactions' };
  }

  const rows = cas.holdings.map(
    (h, i): StatementRow => ({
      line: i + 1,
      kind: 'HOLDING',
      side: 'BUY',
      rawType: null,
      date: parseStatementDate(h.asOf ?? ''),
      schemeName: (h.scheme ?? '').trim(),
      folio: h.folio?.trim() || null,
      isin: cleanIsin(h.isin),
      amfiCode: h.amfi?.trim() || null,
      units: h.units,
      nav: h.avgCost ?? (h.cost && h.units ? h.cost / h.units : null),
      amount: h.cost,
      charges: 0,
      currentValue: h.value,
      issues: [],
      notes: [],
      include: true,
    }),
  );
  return { rows: rows.map(validateRow), mode: 'holdings' };
}

/** Rows read through a column mapping from a generic table (PDF, CSV, XLSX). */
export function rowsFromTable(
  dataRows: unknown[][],
  mapping: ColumnMapping,
  mode: 'transactions' | 'holdings',
): StatementRow[] {
  const cell = (row: unknown[], field: MfField): unknown =>
    mapping[field] === null ? undefined : row[mapping[field]!];
  const text = (row: unknown[], field: MfField): string => {
    const v = cell(row, field);
    return v === undefined || v === null ? '' : String(v).trim();
  };

  const rows: StatementRow[] = [];
  dataRows.forEach((row, i) => {
    let scheme = text(row, 'scheme');
    const isin =
      cleanIsin(text(row, 'isin')) ?? findIsin(scheme, ...row.map((c) => (typeof c === 'string' ? c : '')));
    // A text-strategy table often runs the ISIN into the name cell.
    if (isin) scheme = scheme.replace(new RegExp(`\\s*${isin}\\s*`, 'i'), ' ').trim();
    const amfiRaw = text(row, 'amfiCode');
    const amfiCode = /^\d{5,6}$/.test(amfiRaw) ? amfiRaw : null;

    const rawUnits = parseNumber(cell(row, 'units'));
    const rawAmount = parseNumber(cell(row, 'amount'));
    const nav = parseNumber(cell(row, 'nav'));
    const avgCost = parseNumber(cell(row, 'avgCost'));
    const value = parseNumber(cell(row, 'value'));

    // Skip totals, sub-headers and blank lines: a row that names no fund.
    if (!isin && !amfiCode && !scheme) return;
    if (/^(grand\s+)?(sub[\s-]?)?total\b/i.test(scheme)) return;
    if (rawUnits === null && rawAmount === null && value === null) return;

    let side: MfSide = 'BUY';
    const rawType = text(row, 'type') || null;
    if (mode === 'transactions') {
      side =
        sideFromText(rawType) ??
        // No type column: the sign says the direction.
        ((rawUnits ?? rawAmount ?? 0) < 0 ? 'SELL' : 'BUY');
    }

    const units = rawUnits !== null ? Math.abs(rawUnits) : null;
    let amount = rawAmount !== null ? Math.abs(rawAmount) : null;
    let price = mode === 'holdings' ? avgCost ?? nav : nav ?? avgCost;
    if (amount === null && units !== null && price !== null) amount = units * price;
    if (price === null && units && amount !== null) price = amount / units;

    const notes: string[] = [];
    const parsedDate = parseStatementDate(cell(row, 'date') ?? '');

    rows.push(
      validateRow({
        line: i + 1,
        kind: mode === 'transactions' ? 'TRANSACTION' : 'HOLDING',
        side,
        rawType,
        date: parsedDate,
        schemeName: scheme,
        folio: text(row, 'folio') || null,
        isin,
        amfiCode,
        units,
        nav: price,
        amount,
        charges: 0,
        currentValue: value,
        issues: [],
        notes,
        include: true,
        ...(side === 'REVERSAL' ? { reversedSign: Math.sign(rawUnits ?? rawAmount ?? 0) } : {}),
      } as StatementRow),
    );
  });

  return mode === 'transactions' ? settleTransactions(rows) : rows;
}

/** Flags a row that cannot be booked as it stands. */
export function validateRow(row: StatementRow): StatementRow {
  const issues = [...row.issues];
  if (row.side === 'BUY' || row.side === 'SELL' || row.side === 'REINVEST') {
    if (!row.units || row.units <= 0) issues.push('No units');
    if (row.amount === null || row.amount < 0) issues.push('No amount or cost');
    if (row.kind === 'TRANSACTION' && !row.date) issues.push('No date');
  }
  if (row.side === 'DIVIDEND' && !(row.amount && row.amount > 0)) issues.push('No dividend amount');
  if (row.side === 'DIVIDEND' && !row.date) issues.push('No date');
  return { ...row, issues, include: row.include && issues.length === 0 };
}

/**
 * Makes a transaction list bookable: cancels each reversal against the row it
 * reverses, folds charges into the row they were charged on, and parks rows
 * that never reach the ledger (TDS, segregation, unknown types).
 */
export function settleTransactions(input: StatementRow[]): StatementRow[] {
  const rows = input.map((r) => ({ ...r, issues: [...r.issues], notes: [...r.notes] }));
  const sameFund = (a: StatementRow, b: StatementRow) =>
    (a.isin && b.isin ? a.isin === b.isin : a.schemeName === b.schemeName) &&
    (a.folio ?? '') === (b.folio ?? '');

  for (const r of rows) {
    if (r.side === 'REVERSAL') {
      // A reversal undoes the latest earlier (or same-day) row of the same fund
      // with the same units: a bounced SIP debit reverses its purchase.
      const sign = (r as StatementRow & { reversedSign?: number }).reversedSign ?? -1;
      const target = sign >= 0 ? 'SELL' : 'BUY';
      const candidates = rows.filter(
        (c) =>
          c !== r &&
          c.include &&
          c.side === target &&
          sameFund(c, r) &&
          (!r.date || !c.date || c.date <= r.date) &&
          ((r.units && c.units && Math.abs(c.units - r.units) < 0.0005) ||
            (!r.units && r.amount && c.amount && Math.abs(c.amount - r.amount) < 0.01)),
      );
      const reversed = candidates[candidates.length - 1];
      if (reversed) {
        reversed.include = false;
        reversed.notes.push(`Reversed${r.date ? ` on ${r.date}` : ''} — not booked`);
        r.include = false;
        r.notes.push(`Cancels the ${target === 'BUY' ? 'purchase' : 'redemption'} of ${reversed.date ?? 'an earlier date'}`);
      } else {
        r.include = false;
        r.issues.push('Reversal with no matching transaction');
      }
    }
  }

  for (const r of rows) {
    if (r.side !== 'CHARGE') continue;
    r.include = false;
    // Stamp duty rides on a purchase, STT on a redemption — whichever of the
    // fund's rows on that day it sits beside.
    const host =
      rows.find((c) => c.include && (c.side === 'BUY' || c.side === 'REINVEST') && sameFund(c, r) && c.date === r.date && /stamp/i.test(r.rawType ?? 'stamp')) ??
      rows.find((c) => c.include && c.side === 'SELL' && sameFund(c, r) && c.date === r.date) ??
      rows.find((c) => c.include && (c.side === 'BUY' || c.side === 'SELL') && sameFund(c, r) && c.date === r.date);
    if (host && r.amount) {
      host.charges += r.amount;
      r.notes.push(`Folded into line ${host.line}`);
    } else {
      r.notes.push('Charge with no transaction on the same day — not booked');
    }
  }

  for (const r of rows) {
    if (r.side === 'IGNORE') {
      r.include = false;
      r.notes.push(
        /tds/i.test(r.rawType ?? '')
          ? 'Tax deducted at source — not a ledger movement'
          : 'Not a purchase, redemption or dividend — not booked',
      );
    }
  }

  return rows.map((r) => (r.include ? validateRow(r) : r));
}

// ── Deduplication ────────────────────────────────────────────────────────────

/**
 * A row's identity, independent of the file it came in: the same purchase in
 * this month's CAS and next month's hashes the same, so a re-import books
 * nothing twice. Two genuinely identical rows in one statement (the same SIP
 * amount into the same folio twice in a day) are told apart by `seq`, their
 * occurrence number within the statement.
 */
export function rowHash(row: {
  isin: string;
  side: string;
  date: string;
  units: number;
  amount: number;
  folio?: string | null;
  seq?: number;
}): string {
  const key = [
    row.isin.toUpperCase(),
    row.side,
    row.date,
    row.units.toFixed(3),
    row.amount.toFixed(2),
    (row.folio ?? '').replace(/\s+/g, '').toUpperCase(),
    row.seq ?? 0,
  ].join('|');
  return createHash('sha256').update(key).digest('hex').slice(0, 24);
}

/** The ledger reference a hashed row is stored under. */
export function mfReference(hash: string): string {
  return `MF-${hash}`;
}

/** Occurrence numbers for rows sharing a hash key, in statement order. */
export function assignSequence<
  T extends { isin: string | null; side: string; date: string | null; units: number | null; amount: number | null; folio: string | null },
>(rows: T[]): number[] {
  const seen = new Map<string, number>();
  return rows.map((r) => {
    const key = [r.isin, r.side, r.date, r.units?.toFixed(3), r.amount?.toFixed(2), r.folio].join('|');
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    return n;
  });
}

// ── Table discovery ──────────────────────────────────────────────────────────

export interface RawTable {
  rows: unknown[][];
  /** Where it came from, for the preview: "Page 2 (ruled)", "Sheet1". */
  label: string;
}

export interface DetectedTable {
  label: string;
  headers: string[];
  headerRow: number;
  dataRows: unknown[][];
  mapping: ColumnMapping;
  /** True when the headers named enough columns to read the rows unaided. */
  recognised: boolean;
  score: number;
}

const HEADER_SCAN_ROWS = 40;

/** Finds the header row of one table and scores how readable it is. */
export function detectTable(table: RawTable): DetectedTable | null {
  const rows = table.rows.filter((r) => r.some((c) => String(c ?? '').trim() !== ''));
  if (!rows.length) return null;

  let best: { index: number; mapping: ColumnMapping; recognised: number } | null = null;
  rows.slice(0, HEADER_SCAN_ROWS).forEach((row, index) => {
    // A header row is words, not numbers or ISINs.
    const cells = row.map((c) => String(c ?? ''));
    if (cells.some((c) => MF_ISIN_IN_TEXT.test(c.toUpperCase()))) return;
    const { mapping, recognised } = detectMapping(cells);
    if (recognised >= 2 && (!best || recognised > best.recognised)) best = { index, mapping, recognised };
  });

  const width = Math.max(...rows.map((r) => r.length));
  if (best) {
    const b = best as { index: number; mapping: ColumnMapping; recognised: number };
    const dataRows = rows.slice(b.index + 1);
    const fundRows = dataRows.filter((r) =>
      r.some((c) => MF_ISIN_IN_TEXT.test(String(c ?? '').toUpperCase())) ||
      (b.mapping.units !== null && parseNumber(r[b.mapping.units]) !== null),
    ).length;
    return {
      label: table.label,
      headers: padHeaders(rows[b.index].map((c) => String(c ?? '').trim()), width),
      headerRow: b.index,
      dataRows,
      mapping: b.mapping,
      recognised: isUsableMapping(b.mapping),
      score: b.recognised * 10 + fundRows * 2 + (isUsableMapping(b.mapping) ? 50 : 0),
    };
  }

  // No header at all: still worth offering if the rows carry fund ISINs — the
  // reviewer maps the columns by hand from the sample.
  const isinRows = rows.filter((r) => r.some((c) => MF_ISIN_IN_TEXT.test(String(c ?? '').toUpperCase())));
  if (!isinRows.length) return null;
  const mapping = guessHeaderless(rows, width);
  return {
    label: table.label,
    headers: padHeaders([], width),
    headerRow: -1,
    dataRows: rows,
    mapping,
    recognised: false,
    score: isinRows.length * 2,
  };
}

function padHeaders(headers: string[], width: number): string[] {
  return Array.from({ length: width }, (_, i) => headers[i] || `Column ${i + 1}`);
}

/** Best guess at a header-less table: the ISIN column and the longest-text column. */
function guessHeaderless(rows: unknown[][], width: number): ColumnMapping {
  const mapping = emptyMapping();
  let isinCol = -1;
  let isinHits = 0;
  let textCol = -1;
  let textLen = 0;
  for (let c = 0; c < width; c++) {
    const cells = rows.map((r) => String(r[c] ?? ''));
    const hits = cells.filter((s) => MF_ISIN.test(s.trim().toUpperCase())).length;
    if (hits > isinHits) {
      isinHits = hits;
      isinCol = c;
    }
    const words = cells.filter((s) => s.trim() && parseNumber(s) === null);
    const avg = words.reduce((n, s) => n + s.length, 0) / rows.length;
    // A name column is mostly words: one header cell over a column of figures
    // is not a name column.
    if (avg > textLen && hits === 0 && words.length >= Math.max(1, isinHitsOf(rows) / 2)) {
      textLen = avg;
      textCol = c;
    }
  }
  if (isinCol >= 0) mapping.isin = isinCol;
  if (textCol >= 0) mapping.scheme = textCol;
  return mapping;
}

function isinHitsOf(rows: unknown[][]): number {
  return rows.filter((r) => r.some((c) => MF_ISIN_IN_TEXT.test(String(c ?? '').toUpperCase()))).length;
}

const AS_OF = /\b(?:as\s+(?:on|of|at)|valuation\s+date|statement\s+date|holdings?\s+date)\b\s*[:\-]?\s*([0-9]{1,4}[-/.\s][0-9A-Za-z]{1,9}[-/.,\s]+[0-9]{2,4}|[A-Za-z]{3,9}\.?\s+\d{1,2},?\s+\d{4})/i;

/**
 * The date a snapshot statement is "as on", from its letterhead: the first
 * "As on 30-Nov-2026" / "Valuation date: 30/11/2026" in the rows above the
 * table. Null when the statement does not say.
 */
export function findAsOfDate(tables: RawTable[]): string | null {
  for (const t of tables) {
    for (const row of t.rows.slice(0, 15)) {
      const m = AS_OF.exec(row.map((c) => String(c ?? '')).join(' '));
      const date = m ? parseStatementDate(m[1].trim()) : null;
      if (date) return date;
    }
  }
  return null;
}

/**
 * The page text as a table: each laid-out line split where two or more spaces
 * separate columns. The fallback for a PDF whose tables are neither ruled nor
 * cleanly aligned.
 */
export function tableFromLines(lines: string[], label = 'Page text'): RawTable {
  return {
    label,
    rows: lines.map((l) => l.trim().split(/\s{2,}/).map((c) => c.trim())),
  };
}

/**
 * Picks the statement's holdings or transactions table among every candidate.
 * Continuation pages — same column count, no header of their own — are joined
 * onto the table they continue.
 */
export function chooseTable(tables: RawTable[]): DetectedTable | null {
  const detected: DetectedTable[] = [];
  for (const t of tables) {
    const d = detectTable(t);
    if (!d) continue;
    if (d.headerRow < 0) {
      const parent = [...detected].reverse().find((p) => p.headerRow >= 0 && p.headers.length === d.headers.length);
      if (parent) {
        parent.dataRows.push(...d.dataRows);
        parent.score += d.score;
        continue;
      }
    }
    detected.push(d);
  }
  detected.sort((a, b) => b.score - a.score);
  return detected[0] ?? null;
}

/** A table with dated rows is a transaction history; without, a snapshot. */
export function inferMode(table: DetectedTable): 'transactions' | 'holdings' {
  const m = table.mapping;
  if (m.date === null) return 'holdings';
  if (m.type !== null) return 'transactions';
  // Dated rows with no type: a history if any fund appears more than once.
  const keys = table.dataRows.map((r) =>
    String((m.isin !== null ? r[m.isin] : m.scheme !== null ? r[m.scheme] : '') ?? ''),
  );
  return new Set(keys).size < keys.filter(Boolean).length ? 'transactions' : 'holdings';
}
