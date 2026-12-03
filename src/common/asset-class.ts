/**
 * Asset class of a held symbol — the split the Holdings, Performance and Reports
 * "Asset View" switch is built on.
 *
 * A mutual fund is held under its ISIN. Every statement that reports a fund
 * (CAMS / KFintech / NSDL / CDSL CAS, AMC and platform exports) carries the
 * ISIN, it is unique per plan AND option (Direct-Growth and Regular-IDCW of the
 * same scheme are different instruments with different NAVs), and the ISIN
 * prefix for an Indian fund unit is always `INF`. So the class is a property of
 * the symbol itself and needs no lookup: an `INF…` ticker is a fund, anything
 * else is an exchange-traded security.
 *
 * Exchange-traded funds (NIFTYBEES.NS) stay on the EQUITY side on purpose. They
 * trade on the exchange, settle in the demat account, are priced by Yahoo like
 * a stock and are booked from contract notes — the "Equities" sleeve is what
 * the client holds through their broker, which is how MProfit and every Indian
 * CAS split it too.
 */

export type AssetSleeve = 'EQUITY' | 'MF';

/** What a view is restricted to: the whole book, or one sleeve of it. */
export type AssetScope = 'ALL' | AssetSleeve;

export const ASSET_SCOPES: readonly AssetScope[] = ['ALL', 'EQUITY', 'MF'];

/** INF + 9 alphanumerics: a 12-character Indian mutual fund ISIN. */
export const MF_ISIN = /^INF[A-Z0-9]{9}$/;

/** Finds an Indian mutual fund ISIN anywhere in free text. */
export const MF_ISIN_IN_TEXT = /\bINF[A-Z0-9]{9}\b/;

export function isMutualFundSymbol(symbol: string | null | undefined): boolean {
  return !!symbol && MF_ISIN.test(symbol.trim().toUpperCase());
}

/**
 * A scheme name as a report prints it: "Parag Parikh Flexi Cap Fund Direct
 * Growth". The plan and option stay: they are different funds with different
 * NAVs. Mirrors holdingLabel() in the frontend's lib/asset-class.ts.
 */
export function fundDisplayName(name: string): string {
  return name
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b(plan|option)\b/gi, ' ')
    .replace(/\s*[-–—]+\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function sleeveOf(symbol: string): AssetSleeve {
  return isMutualFundSymbol(symbol) ? 'MF' : 'EQUITY';
}

/**
 * Does a ledger row or position belong to the scope?
 *
 * A row with no ticker (fees, cash movements) belongs to the whole book only:
 * it is not attributable to either sleeve, and charging an advisory fee to the
 * equity sleeve's return would report a cost the fund sleeve shared.
 */
export function inAssetScope(symbol: string | null | undefined, scope: AssetScope): boolean {
  if (scope === 'ALL') return true;
  if (!symbol) return false;
  return sleeveOf(symbol) === scope;
}

/** Lenient parse of a query string; anything unrecognised is the whole book. */
export function parseAssetScope(value: unknown): AssetScope {
  const v = typeof value === 'string' ? value.trim().toUpperCase() : '';
  if (v === 'EQUITY' || v === 'EQUITIES' || v === 'EQ') return 'EQUITY';
  if (v === 'MF' || v === 'MUTUAL_FUNDS' || v === 'MUTUALFUNDS' || v === 'FUNDS') return 'MF';
  return 'ALL';
}

export const ASSET_SCOPE_LABEL: Record<AssetScope, string> = {
  ALL: 'All Assets',
  EQUITY: 'Equities',
  MF: 'Mutual Funds',
};
