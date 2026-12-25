import { fundDisplayName, isMutualFundSymbol } from './asset-class';
import { displaySymbol } from './market-scope';

/**
 * A security's name as a client document writes it: "Nucor", not "Nucor
 * Corporation" or "NUE".
 *
 * The stored names are legal ones, spelled however the source spelled them:
 * "Merck & Co., Inc.", "KNACK PACKAGING LIMITED", "SENORES PHARMACEUTICALS L".
 * Only trailing legal words are removed, so "Packaging Corporation of America"
 * and "Bank of America" keep the ones that belong to the name.
 */

/** One legal suffix at the end of a name, with whatever joins it on. */
const LEGAL_SUFFIX =
  /[\s,]+(?:(?:and|&)\s+co(?:mpany|\.)?|inc(?:orporated)?|corp(?:oration)?|co(?:mpany)?|ltd|limited|plc|llc|l\.l\.c|llp|lp|l\.p|nv|n\.v|sa|s\.a|ag|se|asa|spa|s\.p\.a|pbc|pvt|private)\.?$/i;

/** Share class and security type: "Class A", "Common Stock", "Sponsored ADR". */
const SHARE_CLASS =
  /[\s,(–-]+(?:class\s+[a-z]|(?:common|ordinary|capital)\s+(?:stock|shares?)|(?:sponsored\s+)?adrs?|american\s+depositary\s+(?:shares?|receipts?)|the)\)?$/i;

const FUND_WORD = /\b(?:fund|etf|etn|trust)\b/i;

/** All-caps words that are initials rather than shouting. */
const INITIALS = new Set([
  'ETF', 'ETN', 'HDFC', 'ICICI', 'IDFC', 'IDBI', 'SBI', 'TVS', 'ITC', 'LIC', 'NTPC', 'ONGC', 'BHEL', 'NLC', 'HEG',
  'KEC', 'NRB', 'SMC', 'MRF', 'KPIT', 'APAR', 'UTI', 'USA', 'US', 'UK', 'II', 'III', 'IV',
]);
const SMALL_WORDS = new Set(['AND', 'OF', 'THE', 'FOR', 'IN']);

/** 'KNACK PACKAGING' → 'Knack Packaging'. Initials and words with digits stay as they are. */
function titleCase(name: string): string {
  return name
    .split(' ')
    .map((word, i) => {
      if (i > 0 && SMALL_WORDS.has(word)) return word.toLowerCase();
      const initials = INITIALS.has(word) || /\d/.test(word) || !/[AEIOUY]/.test(word);
      return initials ? word : word.charAt(0) + word.slice(1).toLowerCase();
    })
    .join(' ');
}

/** The name with its legal and share-class endings removed. */
export function cleanSecurityName(raw: string): string {
  let name = raw.trim().replace(/\s+/g, ' ');

  // Exchanges cut long names at 24 characters or so, which leaves "… LIMITED" as "… L".
  const shouting = name === name.toUpperCase() && name.includes(' ');
  if (shouting) name = name.replace(/ L$/, '');

  for (;;) {
    const shorter = name.replace(SHARE_CLASS, '').replace(LEGAL_SUFFIX, '').replace(/[\s,&]+$/, '');
    if (shorter === name || shorter.length < 2) break;
    name = shorter;
  }

  name = name.replace(/^the\s+(?=\S+)/i, '');
  if (FUND_WORD.test(name)) name = name.replace(/^United States\b/i, 'US');
  return shouting ? titleCase(name) : name;
}

/**
 * What to call a holding in prose or as the headline of a table row. The
 * ticker, without its exchange suffix, only when no name is stored.
 */
export function securityDisplayName(symbol: string, name?: string | null): string {
  const stored = (name ?? '').trim();
  if (!stored || stored.toUpperCase() === symbol.trim().toUpperCase()) return displaySymbol(symbol);
  return isMutualFundSymbol(symbol) ? fundDisplayName(stored) : cleanSecurityName(stored);
}
