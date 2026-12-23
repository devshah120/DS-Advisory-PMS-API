/**
 * Reads the corporate-action CSV that NSE and BSE let anyone download.
 *
 * Everything of value is in one free-text column, PURPOSE, which may hold
 * several events: 'Dividend - Rs 10/- Per Share/Special Dividend - Rs 5/- Per
 * Share'. Each is read on its own. What cannot be read for certain is kept for
 * a person, with the original text beside it, never guessed.
 */
import { dec, toNumber } from '../../common/decimal';
import type { NormalizedCorporateAction } from '../corporate-action.types';
import { combineDividends, DividendReport } from './cash-dividends';

export type Exchange = 'NSE' | 'BSE';

/** One event read out of a PURPOSE. */
export type PurposeEvent =
  | { kind: 'dividend'; amount: number; special: boolean; review?: string }
  | { kind: 'distribution'; amount: number | null; review: string }
  | { kind: 'split'; oldRatio: number; newRatio: number }
  | { kind: 'bonus'; newShares: number; heldShares: number }
  | { kind: 'rights'; newShares: number | null; heldShares: number | null; price: number | null; review: string }
  | { kind: 'demerger' | 'merger' | 'buyback'; amount: number | null; review: string }
  | { kind: 'meeting' }
  | { kind: 'unreadable' };

const RUPEES = /(?:\bRS|\bRE|\bINR|₹)\.?\s*[-:]?\s*(\d[\d,]*(?:\.\d+)?|\.\d+)/;
const PAIR = /(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)/;
const MEETING = /ANNUAL GENERAL|GENERAL MEETING|\bA\.?\s?G\.?\s?M\b|\bE\.?\s?G\.?\s?M\b|BOOK CLOSURE|POSTAL BALLOT|\bMEETING\b|ELECTION|RESULTS?\b/;

const rupees = (text: string): number | null => {
  const m = text.match(RUPEES);
  return m ? Number(m[1].replace(/,/g, '')) : null;
};

/** 'Rs 10/-' is ten rupees, not ten and a new event. */
const segments = (purpose: string): string[] =>
  purpose
    .toUpperCase()
    .replace(/(\d)\s*\/\s*-+/g, '$1')
    .replace(/\s+/g, ' ')
    .split(/\s*[/;&+]\s*|\s+AND\s+|,\s+/)
    .map((s) => s.trim())
    .filter((s) => /[A-Z0-9]/.test(s));

export function parsePurpose(purpose: string, faceValue: number | null): PurposeEvent[] {
  const events: PurposeEvent[] = [];
  for (const s of segments(purpose)) {
    const event = readSegment(s, faceValue, events[events.length - 1]);
    if (event) events.push(event);
  }
  return events;
}

function readSegment(s: string, faceValue: number | null, previous: PurposeEvent | undefined): PurposeEvent | null {
  if (/\bRIGHTS?\b/.test(s)) {
    const ratio = s.match(PAIR);
    const stated = rupees(s);
    // A premium is paid on top of face value; '@ Price' and a bare '@ Rs' are not.
    const premium = /PREM/.test(s);
    const price = /AT PAR\b/.test(s) ? faceValue : stated === null ? null : premium ? (faceValue ? toNumber(dec(stated).add(faceValue)) : null) : stated;
    return {
      kind: 'rights', newShares: ratio ? Number(ratio[1]) : null, heldShares: ratio ? Number(ratio[2]) : null, price,
      review: 'Enter the shares each client took up',
    };
  }
  if (/\bBONUS\b/.test(s)) {
    const ratio = s.match(PAIR);
    // Bonus debentures and preference shares are other securities.
    if (!ratio || /DEBENTURE|\bNCD|PREFERENCE/.test(s)) return { kind: 'unreadable' };
    return { kind: 'bonus', newShares: Number(ratio[1]), heldShares: Number(ratio[2]) };
  }
  if (/SPLIT|SUB\s*-?\s*DIVI|CONSOLIDATION/.test(s)) {
    const values = [...s.matchAll(new RegExp(RUPEES, 'g'))].map((m) => Number(m[1].replace(/,/g, '')));
    const bare = values.length >= 2 ? values : (s.match(/FROM\D*(\d+(?:\.\d+)?)\D+TO\D*(\d+(?:\.\d+)?)/)?.slice(1).map(Number) ?? []);
    const [from, to] = bare;
    if (!(from > 0) || !(to > 0) || from === to) return { kind: 'unreadable' };
    return { kind: 'split', ...faceValueRatio(from, to) };
  }
  if (/DE\s*-?\s*MERGER|SPIN\s*-?\s*OFF|SCHEME OF ARR?ANGEMENT|HIVE/.test(s)) {
    return { kind: 'demerger', amount: null, review: 'Enter the new company, its share ratio and the percent of cost that moves to it' };
  }
  if (/AMALGAMATION|MERGER/.test(s)) {
    return { kind: 'merger', amount: null, review: 'Enter the acquirer and the exchange ratio' };
  }
  if (/BUY\s*-?\s*BACK/.test(s)) return { kind: 'buyback', amount: rupees(s), review: 'Enter the shares accepted for each client' };
  // Trusts pay a mix of interest, dividend and returned capital, taxed apart.
  if (/DISTRIBUTION|RETURN OF CAPITAL|REPAYMENT OF/.test(s) || (/\bINTEREST\b/.test(s) && RUPEES.test(s))) {
    return { kind: 'distribution', amount: rupees(s), review: 'A trust distribution: check how much is dividend, interest and capital' };
  }
  const special = /SPECIAL/.test(s);
  const amount = rupees(s);
  // 'Dividend Rs 5 & Special Rs 3': the second part leaves out the word.
  const continues = amount !== null && previous?.kind === 'dividend' && !MEETING.test(s);
  if (/\bDIV(?:IDEND|D|\b)/.test(s) || (special && amount !== null) || continues) {
    if (amount !== null && amount > 0) return { kind: 'dividend', amount, special };
    const percent = Number(s.match(/(\d+(?:\.\d+)?)\s*%/)?.[1]);
    if (percent > 0 && faceValue) {
      return { kind: 'dividend', amount: toNumber(dec(faceValue).mul(percent).div(100)), special, review: `Worked out as ${percent}% of the ₹${faceValue} face value` };
    }
    return { kind: 'unreadable' };
  }
  if (MEETING.test(s)) return { kind: 'meeting' };
  // A leftover scrap such as 'PER SHARE' after an event was read.
  return previous && !/\d/.test(s) ? null : { kind: 'unreadable' };
}

/** ₹10 to ₹2: each share becomes five. ₹1 to ₹10: ten become one. */
export function faceValueRatio(from: number, to: number): { oldRatio: number; newRatio: number } {
  const [a, b] = [from, to].map((v) => dec(v).mul(1000).round().toNumber());
  const gcd = (x: number, y: number): number => (y === 0 ? x : gcd(y, x % y));
  const g = gcd(a, b);
  return { oldRatio: b / g, newRatio: a / g };
}

const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

/** DD-MMM-YYYY, DD-MM-YYYY, DD/MM/YYYY, 'DD MMM YYYY' or YYYY-MM-DD. Null for a blank, '-' or an impossible date. */
export function parseExchangeDate(value: string | undefined): Date | null {
  const s = (value ?? '').trim().toUpperCase();
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  const m = iso ? [s, iso[3], iso[2], iso[1]] : s.match(/^(\d{1,2})[-/ ]([A-Z]{3,9}|\d{1,2})[-/ ,]+(\d{4}|\d{2})$/);
  if (!m) return null;
  const month = /^\d/.test(m[2]) ? Number(m[2]) : MONTHS.indexOf(m[2].slice(0, 3)) + 1;
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const date = new Date(Date.UTC(year, month - 1, Number(m[1])));
  return month >= 1 && date.getUTCMonth() === month - 1 && date.getUTCDate() === Number(m[1]) ? date : null;
}

/** Cells of a CSV, with quoted commas, quotes and line breaks. */
export function csvRows(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (src[i + 1] === '"') (cell += '"'), i++;
      else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') row.push(cell.trim()), (cell = '');
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell.trim());
      if (row.some(Boolean)) rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  row.push(cell.trim());
  if (row.some(Boolean)) rows.push(row);
  return rows;
}

const header = (cell: string) => cell.toUpperCase().replace(/[^A-Z]/g, '');
const COLUMNS: Record<Exchange, Record<string, string[]>> = {
  NSE: { code: ['SYMBOL'], company: ['COMPANYNAME', 'COMPANY'], series: ['SERIES'], purpose: ['PURPOSE', 'SUBJECT'], faceValue: ['FACEVALUE'], exDate: ['EXDATE'], recordDate: ['RECORDDATE'], closure: ['BOOKCLOSURESTARTDATE'] },
  BSE: { code: ['SECURITYCODE', 'SCRIPCODE'], company: ['SECURITYNAME', 'SCRIPNAME', 'COMPANYNAME'], purpose: ['PURPOSE'], faceValue: ['FACEVALUE'], exDate: ['EXDATE'], recordDate: ['RECORDDATE'], closure: ['BCSTARTDATE', 'BOOKCLOSURESTARTDATE'], paymentDate: ['PAYMENTDATE', 'ACTUALPAYMENTDATE'] },
};

/** Shares and units. A company's bonds and warrants use the same symbol in another series. */
const SHARE_SERIES = new Set(['', '-', 'EQ', 'BE', 'BZ', 'SM', 'ST', 'SZ', 'IV', 'RR']);

export interface HeldSecurity {
  symbol: string;
  company: string;
  bseCode: string | null;
}

export interface CsvReading {
  exchange: Exchange;
  /** Data rows in the file. */
  totalRows: number;
  /** Events read for securities that are held. */
  actions: NormalizedCorporateAction[];
  /** Rows about meetings and book closures alone. */
  meetings: number;
  /** Events that went ex before the books open. */
  beforeOpening: number;
  /** Held securities whose text needs entering by hand. */
  unreadable: Array<{ symbol: string; purpose: string; exDate: string | null }>;
  /** Rows for securities nobody holds. */
  notHeld: Array<{ code: string; company: string; purpose: string; exDate: string | null }>;
  notHeldCount: number;
}

const NOT_HELD_SHOWN = 500;
/** Every book opens on the 30 June 2026 close. */
const FIRST_EX_DATE = Date.UTC(2026, 6, 1);

const PAGES: Record<Exchange, string> = {
  NSE: 'https://www.nseindia.com/companies-listing/corporate-filings-actions',
  BSE: 'https://www.bseindia.com/corporates/corporate_act.aspx',
};

export function readExchangeCsv(text: string, held: readonly HeldSecurity[]): CsvReading {
  const rows = csvRows(text);
  const found = rows.findIndex((r) => {
    const names = r.map(header);
    return names.includes('PURPOSE') || (names.includes('SYMBOL') && names.includes('SUBJECT'));
  });
  if (found < 0) throw new Error('This is not an NSE or BSE corporate actions file: it has no Purpose column.');
  const names = rows[found].map(header);
  const exchange: Exchange | null = COLUMNS.BSE.code.some((c) => names.includes(c)) ? 'BSE' : names.includes('SYMBOL') ? 'NSE' : null;
  if (!exchange) throw new Error('This file has no Symbol (NSE) or Security Code (BSE) column.');
  const at = Object.fromEntries(Object.entries(COLUMNS[exchange]).map(([k, aliases]) => [k, names.findIndex((n) => aliases.includes(n))]));

  const byCode = new Map<string, HeldSecurity[]>();
  const add = (key: string, h: HeldSecurity) => key && byCode.set(key, [...(byCode.get(key) ?? []), h]);
  for (const h of held) add(exchange === 'NSE' ? nseCode(h.symbol) : h.bseCode ?? '', h);
  if (exchange === 'BSE') for (const h of held) if (!h.bseCode) add(companyKey(h.company), h);

  const reading: CsvReading = { exchange, totalRows: 0, actions: [], meetings: 0, beforeOpening: 0, unreadable: [], notHeld: [], notHeldCount: 0 };
  const dividends: DividendReport[] = [];
  const seen = new Set<string>();

  for (const row of rows.slice(found + 1)) {
    const cell = (name: string) => (at[name] >= 0 ? row[at[name]] ?? '' : '');
    const code = cell('code').toUpperCase();
    const purpose = cell('purpose');
    if (!code || !purpose) continue;
    reading.totalRows++;

    const company = cell('company');
    const recordDate = parseExchangeDate(cell('recordDate'));
    const exDate = parseExchangeDate(cell('exDate')) ?? recordDate ?? parseExchangeDate(cell('closure'));
    const day = exDate?.toISOString().slice(0, 10) ?? null;
    const matches = SHARE_SERIES.has(cell('series').toUpperCase()) ? byCode.get(code) ?? (exchange === 'BSE' ? byCode.get(companyKey(company)) : undefined) : undefined;
    if (!matches) {
      reading.notHeldCount++;
      if (reading.notHeld.length < NOT_HELD_SHOWN) reading.notHeld.push({ code, company, purpose, exDate: day });
      continue;
    }
    // A file saved twice into one, or a row repeated for another series.
    const key = `${code}|${day}|${purpose.toUpperCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const events = parsePurpose(purpose, Number(cell('faceValue')) || null);
    if (events.every((e) => e.kind === 'meeting')) {
      reading.meetings++;
      continue;
    }
    if (exDate && exDate.getTime() < FIRST_EX_DATE) {
      reading.beforeOpening++;
      continue;
    }
    for (const { symbol, company: heldName } of matches) {
      for (const e of events) {
        if (e.kind === 'meeting') continue;
        if (e.kind === 'unreadable' || !exDate) {
          reading.unreadable.push({ symbol, purpose, exDate: day });
          continue;
        }
        const common = { symbol, company: company || heldName, exDate, recordDate, paymentDate: parseExchangeDate(cell('paymentDate')) };
        if (e.kind === 'dividend') {
          dividends.push({ ...common, amount: e.amount, currency: 'INR', distributionType: e.special ? 'special' : 'recurring', review: e.review ?? null, raw: purpose, reference: `${exchange}:${code}:${day}` });
        } else reading.actions.push(toAction(e, common, { exchange, code, day: day!, purpose }));
      }
    }
  }

  reading.actions.push(
    ...combineDividends(dividends, { source: `${exchange.toLowerCase()}_csv`, tier: 'EXCHANGE', market: () => 'INDIA', url: () => PAGES[exchange] }),
  );
  return reading;
}

function toAction(
  e: Exclude<PurposeEvent, { kind: 'dividend' | 'meeting' | 'unreadable' }>,
  common: { symbol: string; company: string; exDate: Date; recordDate: Date | null; paymentDate: Date | null },
  from: { exchange: Exchange; code: string; day: string; purpose: string },
): NormalizedCorporateAction {
  const base = {
    ...common, market: 'INDIA' as const, effectiveDate: common.exDate, currency: 'INR',
    source: `${from.exchange.toLowerCase()}_csv`, tier: 'EXCHANGE' as const, sourceUrl: PAGES[from.exchange], sourceReference: `${from.exchange}:${from.code}:${from.day}:${e.kind}`,
  };
  const details = { rawPurpose: from.purpose, ...('review' in e ? { needsReview: e.review } : {}) };
  switch (e.kind) {
    case 'split':
      return { ...base, actionType: e.newRatio < e.oldRatio ? 'REVERSE_SPLIT' : 'STOCK_SPLIT', oldRatio: e.oldRatio, newRatio: e.newRatio, details };
    case 'bonus':
      return { ...base, actionType: 'BONUS_ISSUE', oldRatio: e.heldShares, newRatio: e.newShares, details };
    case 'rights':
      return {
        ...base, actionType: 'RIGHTS_ISSUE',
        details: {
          ...details, ...(e.price === null ? {} : { subscriptionPrice: e.price }),
          ...(e.newShares && e.heldShares ? { subscriptionRatio: toNumber(dec(e.newShares).div(e.heldShares)), rightsNew: e.newShares, rightsHeld: e.heldShares } : {}),
        },
      };
    case 'distribution':
      return { ...base, actionType: 'CASH_DISTRIBUTION', cashAmount: e.amount, effectiveDate: common.paymentDate ?? common.exDate, details };
    case 'buyback':
      return { ...base, actionType: 'BUYBACK', cashAmount: e.amount, details };
    default:
      return { ...base, actionType: e.kind === 'merger' ? 'MERGER' : 'DEMERGER', details };
  }
}

/** 'REMUS-SM.NS' is listed as REMUS. */
export const nseCode = (symbol: string): string => symbol.replace(/\.(NS|BO)$/, '').replace(/-(SM|ST)$/, '');
const companyKey = (name: string): string => name.toUpperCase().replace(/\b(LIMITED|LTD)\b/g, '').replace(/[^A-Z0-9]/g, '');
