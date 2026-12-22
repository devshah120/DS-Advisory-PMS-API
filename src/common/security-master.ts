/**
 * Vocabulary and pure rules for the manual security master: the fields on
 * InstrumentProfile that the Edit Security dialog writes and the OpenFIGI
 * resolver fills (see prisma/schema.prisma, "Manual security master").
 *
 * Plain string unions rather than Prisma enums, so a value added here never
 * breaks a deployed build that reads a row written by a newer one.
 */

export const ASSET_CATEGORIES = ['EQUITY', 'FIXED_INCOME', 'COMMODITIES', 'CASH'] as const;
export type AssetCategory = (typeof ASSET_CATEGORIES)[number];

export const ASSET_CATEGORY_LABEL: Record<AssetCategory, string> = {
  EQUITY: 'Equity',
  FIXED_INCOME: 'Fixed Income / Debt',
  COMMODITIES: 'Commodities',
  CASH: 'Cash / Cash Equivalent',
};

/**
 * The Cap/Type line a holdings export prints. The three bands are normally
 * worked out from the live market cap; setting one here pins it (a name Yahoo
 * has no cap for). The rest name instruments that have no market cap at all.
 */
export const INSTRUMENT_TYPES = [
  'Large Cap',
  'Mid Cap',
  'Small Cap',
  'Bond ETF',
  'Commodity ETF',
  'Individual Bond / CD',
  'Cash / Money Market',
  'Index Trust',
  'Delisted',
] as const;
export type InstrumentType = (typeof INSTRUMENT_TYPES)[number];

export const PRICING_MODES = ['LIVE_MARKET', 'MANUAL_PRICE', 'PAR_FIXED'] as const;
export type PricingMode = (typeof PRICING_MODES)[number];

/** What PAR_FIXED pins the price to: cash and deposits are worth their face value. */
export const PAR_PRICE = 1;

export function isPricingMode(v: unknown): v is PricingMode {
  return typeof v === 'string' && (PRICING_MODES as readonly string[]).includes(v);
}

/**
 * A security held under its CUSIP is always valued at par, never at a market
 * or manual price (user decision 2026-12-22): these are CDs, bonds and 401(k)
 * trust units no exchange quotes, and a stray quote for a reissued CUSIP would
 * value the line at someone else's price. ISINs are not included: Indian
 * mutual funds are held under their INF… ISIN and priced from AMFI.
 */
export function isParOnly(symbol: string | null | undefined): boolean {
  return !!symbol && isCusip(symbol);
}

/** The pricing mode that applies: PAR_FIXED for a CUSIP whatever is stored, else the stored mode. */
export function effectivePricingMode(symbol: string, stored: string | null | undefined): PricingMode {
  if (isParOnly(symbol)) return 'PAR_FIXED';
  return isPricingMode(stored) ? stored : 'LIVE_MARKET';
}

/** The price a non-live mode fixes, or null when the market decides. */
export function fixedPriceOf(p: { symbol?: string | null; pricingMode?: string | null; manualPrice?: number | null }): number | null {
  if (isParOnly(p.symbol) || p.pricingMode === 'PAR_FIXED') return PAR_PRICE;
  if (p.pricingMode === 'MANUAL_PRICE' && typeof p.manualPrice === 'number' && Number.isFinite(p.manualPrice)) {
    return p.manualPrice;
  }
  return null;
}

// ─── Identifiers that are not tickers ───────────────────────────────────────

/** A character's value in the CUSIP and ISIN check-digit schemes: 0-9, then A=10 … Z=35. */
function charValue(c: string): number {
  const code = c.charCodeAt(0);
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 65 && code <= 90) return code - 55;
  if (c === '*') return 36;
  if (c === '@') return 37;
  if (c === '#') return 38;
  return -1;
}

/**
 * A 9-character US/Canadian CUSIP with a valid check digit.
 *
 * The shape alone (`^[0-9A-Z]{9}$`) would also match a nine-letter ticker
 * stored without its suffix; the check digit is what tells '949764B94' from a
 * word. A CUSIP must also contain a digit in its issuer code, which no ticker
 * of that length does.
 */
export function isCusip(raw: string): boolean {
  const s = raw.trim().toUpperCase();
  if (!/^[0-9A-Z*@#]{8}[0-9]$/.test(s) || !/\d/.test(s.slice(0, 6))) return false;
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    let v = charValue(s[i]);
    if (v < 0) return false;
    if (i % 2 === 1) v *= 2;
    sum += Math.floor(v / 10) + (v % 10);
  }
  return (10 - (sum % 10)) % 10 === Number(s[8]);
}

/**
 * A 12-character ISIN with a valid Luhn check digit.
 *
 * Indian mutual funds are held under their INF… ISIN on purpose (the AMFI path
 * prices them), so the resolver is never pointed at those — see `isIsin`'s
 * caller, not here: this answers only "is it an ISIN".
 */
export function isIsin(raw: string): boolean {
  const s = raw.trim().toUpperCase();
  if (!/^[A-Z]{2}[0-9A-Z]{9}[0-9]$/.test(s)) return false;
  // Expand letters to two digits, then Luhn over the whole string.
  const digits = s
    .split('')
    .map((c) => String(charValue(c)))
    .join('');
  let sum = 0;
  let double = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let d = Number(digits[i]);
    if (double) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
    double = !double;
  }
  return sum % 10 === 0;
}

export type IdentifierKind = 'CUSIP' | 'ISIN';

/** What kind of identifier a held symbol is, when it is not a ticker. */
export function identifierKind(symbol: string): IdentifierKind | null {
  if (isCusip(symbol)) return 'CUSIP';
  if (isIsin(symbol)) return 'ISIN';
  return null;
}

// ─── Defaults the classifier and resolver derive ───────────────────────────

/**
 * The Cap/Type a fund's sector implies: a bond or treasury ETF is a 'Bond ETF',
 * a gold or silver ETF a 'Commodity ETF'. Null for every other fund, which the
 * export reads as plain 'ETF'.
 */
export function fundInstrumentType(sector: string | null | undefined): InstrumentType | null {
  if (sector === 'Fixed Income / Debt') return 'Bond ETF';
  if (sector === 'Precious Metals') return 'Commodity ETF';
  return null;
}

/** The asset class a sector implies, where it implies one at all. */
export function assetCategoryForSector(sector: string | null | undefined): AssetCategory | null {
  if (sector === 'Fixed Income / Debt' || sector === 'Bank CD / Bond') return 'FIXED_INCOME';
  if (sector === 'Precious Metals') return 'COMMODITIES';
  return null;
}

/**
 * True when a holding's stored name is no name at all: blank, a placeholder,
 * or just the symbol echoed back (what an ingest path writes when no provider
 * knew the security, e.g. '949764B94' for '949764B94').
 */
export function isMissingName(company: string | null | undefined, symbol: string): boolean {
  const name = (company ?? '').trim();
  if (!name) return true;
  if (/^(unclassified|unknown|n\/a|-)$/i.test(name)) return true;
  return name.toUpperCase() === symbol.trim().toUpperCase();
}
