import { isMutualFundSymbol } from './asset-class';
import { MARKETS, Market, DEFAULT_MARKET } from './market-scope';
import { FOREIGN_SUFFIX_CURRENCY, exchangeSuffixOf } from './exchange-suffix';

/**
 * Which currency a security is quoted and traded in.
 *
 * Not the same question as which BOOK it sits in. A US mandate may hold
 * 7203.T, whose quote of 3,595 is yen; reading it as dollars inflates the
 * position about 160 times. The book decides what a figure is REPORTED in,
 * this decides what the quote was in, and every valuation converts between.
 *
 * The provider's own currency always wins over the suffix: CSPX.L trades in
 * London and is quoted in dollars, so '.L' alone cannot settle it.
 */

/** Units a provider quotes in that are a hundredth of the currency proper. */
const MINOR_UNITS: Record<string, { currency: string; unit: string }> = {
  GBp: { currency: 'GBP', unit: 'pence' },
  GBX: { currency: 'GBP', unit: 'pence' },
  ZAc: { currency: 'ZAR', unit: 'cents' },
  ZAX: { currency: 'ZAR', unit: 'cents' },
  ILA: { currency: 'ILS', unit: 'agorot' },
  ILX: { currency: 'ILS', unit: 'agorot' },
};

export interface QuoteCurrency {
  /** ISO 4217. */
  currency: string;
  /** What a raw price is divided by to be in `currency`: 100 for pence, else 1. */
  divisor: number;
  /** Set when a price was rescaled, for the form to say so. */
  note?: string;
}

/**
 * A provider's currency code as ISO, with the divisor its prices need. Null
 * when the provider sent none. Case matters: 'GBp' is pence and 'GBP' pounds.
 */
export function parseQuoteCurrency(raw: unknown): QuoteCurrency | null {
  if (typeof raw !== 'string') return null;
  const code = raw.trim();
  const minor = MINOR_UNITS[code];
  if (minor) {
    return { currency: minor.currency, divisor: 100, note: `Converted from ${code} (${minor.unit}) to ${minor.currency}` };
  }
  return /^[A-Za-z]{3}$/.test(code) ? { currency: code.toUpperCase(), divisor: 1 } : null;
}

/** Exchange names as Yahoo prints them, for a symbol whose suffix says nothing. */
const EXCHANGE_CURRENCY: ReadonlyArray<[RegExp, string]> = [
  [/tokyo|^jpx$/i, 'JPY'],
  [/london|^lse$/i, 'GBP'],
  [/paris|xetra|frankfurt|amsterdam|milan|madrid|brussels|vienna|euronext/i, 'EUR'],
  [/swiss|zurich|^ebs$/i, 'CHF'],
  [/hong ?kong|^hkse$/i, 'HKD'],
  [/singapore|^ses$/i, 'SGD'],
  [/toronto|tsx/i, 'CAD'],
  [/australia|^asx$/i, 'AUD'],
  [/korea|kosdaq|^kse$/i, 'KRW'],
  [/^nse$|^bse$|bombay/i, 'INR'],
];

/** Is the symbol listed on an exchange belonging to neither book ('7203.T')? */
export function isForeignListing(symbol: string): boolean {
  return exchangeSuffixOf(symbol) in FOREIGN_SUFFIX_CURRENCY;
}

/**
 * The currency a symbol's quote is in.
 *
 * `reported` is the provider's answer. An NSE/BSE listing or an Indian fund is
 * always rupees whatever is reported: InstrumentProfile.currency defaults to
 * 'USD' and was never set on the Indian rows, so a stored code cannot
 * overrule what those exchanges trade in.
 */
export function nativeCurrencyOf(symbol: string, reported?: string | null, exchange?: string | null): string {
  const s = symbol.trim().toUpperCase();
  if (isMutualFundSymbol(s) || MARKETS.INDIA.suffixes.some((suffix) => s.endsWith(suffix))) return 'INR';
  const quoted = parseQuoteCurrency(reported);
  if (quoted) return quoted.currency;
  const bySuffix = FOREIGN_SUFFIX_CURRENCY[exchangeSuffixOf(s)];
  if (bySuffix) return bySuffix;
  return EXCHANGE_CURRENCY.find(([name]) => exchange && name.test(exchange.trim()))?.[1] ?? 'USD';
}

/** The currency a mandate's ledger, costs and valuations are kept in. */
export function bookCurrencyOf(client: { market?: unknown } | null | undefined): string {
  return (MARKETS[client?.market as Market] ?? MARKETS[DEFAULT_MARKET]).currency;
}

/** Every currency the product can convert: what a listing may trade in, plus the books' own. */
export const TRADE_CURRENCIES: ReadonlySet<string> = new Set([
  'USD',
  'INR',
  ...Object.values(FOREIGN_SUFFIX_CURRENCY),
  ...Object.values(MINOR_UNITS).map((m) => m.currency),
]);
