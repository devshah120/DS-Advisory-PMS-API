/**
 * Yahoo suffixes of exchanges outside both books, and the currency each one
 * normally trades in. Kept apart from trade-currency.ts because market-scope
 * needs it too and must not import back.
 *
 * Single-letter US share classes ('BRK.B', 'HEI.A') are not here, so they stay
 * US symbols.
 */
export const FOREIGN_SUFFIX_CURRENCY: Record<string, string> = {
  T: 'JPY',
  L: 'GBP',
  PA: 'EUR', DE: 'EUR', F: 'EUR', AS: 'EUR', MI: 'EUR', MC: 'EUR', BR: 'EUR', VI: 'EUR', LS: 'EUR', HE: 'EUR', IR: 'EUR',
  SW: 'CHF',
  HK: 'HKD',
  SI: 'SGD',
  TO: 'CAD', V: 'CAD',
  AX: 'AUD',
  KS: 'KRW', KQ: 'KRW',
  ST: 'SEK', CO: 'DKK', OL: 'NOK',
  NZ: 'NZD',
  TW: 'TWD', TWO: 'TWD',
  SS: 'CNY', SZ: 'CNY',
  JO: 'ZAR',
  TA: 'ILS',
};

/** 'T' for '7203.T'; '' when the symbol has no suffix. */
export function exchangeSuffixOf(symbol: string): string {
  const s = symbol.trim().toUpperCase();
  const dot = s.lastIndexOf('.');
  return dot > 0 ? s.slice(dot + 1) : '';
}
