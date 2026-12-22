/**
 * Which US stocks the scanner covers, and how their symbols are spelled.
 *
 * The universe is the S&P 500, the Russell 1000 and the Nasdaq-100, plus every
 * US ticker a client holds or a watchlist tracks. The index lists come from
 * Wikipedia's constituent tables: the fund sponsors' holdings files (iShares,
 * Invesco, Vanguard) answer automated requests with an HTML page, and Nasdaq's
 * list API never answers at all. English Wikipedia no longer carries the
 * Nasdaq-100 table, so that one is read from German Wikipedia.
 */

export type UsIndex = 'SP500' | 'R1000' | 'NDX';
export type UsSource = UsIndex | 'HELD' | 'WATCH';

export interface IndexMember {
  ticker: string;
  name: string | null;
  /** GICS sector, where the table gives one. */
  sector: string | null;
}

export const INDEX_PAGES: Record<UsIndex, string> = {
  SP500: 'https://en.wikipedia.org/w/index.php?title=List_of_S%26P_500_companies&action=render',
  R1000: 'https://en.wikipedia.org/w/index.php?title=List_of_Russell_1000_companies&action=render',
  NDX: 'https://de.wikipedia.org/w/index.php?title=NASDAQ-100&action=render',
};

/** An index list this much shorter than the index is a page that changed shape, not the index. */
export const MIN_MEMBERS: Record<UsIndex, number> = { SP500: 450, R1000: 900, NDX: 90 };

/**
 * A US ticker as the rest of the app and Yahoo spell it: upper case, a class
 * share's letter after a hyphen. "brk.b", "BRK/B" and "$BRK-B" are all BRK-B.
 */
export function usTicker(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/^\$/, '')
    .replace(/\.US$/, '')
    .replace(/[./ ]/g, '-');
}

/**
 * Whether a held or watched symbol can be an exchange-listed US stock or ETF.
 * Leaves out CUSIPs (nine characters), Indian symbols, mutual funds' ISINs and
 * anything else a book may carry under a ticker of its own making.
 */
export function isUsEquityTicker(ticker: string): boolean {
  // usTicker turns "TCS.NS" into "TCS-NS", which would otherwise pass as a
  // share class (like BRK-B). No US class is NS or BO, so those are Indian.
  if (/-(NS|BO)$/.test(ticker)) return false;
  return /^[A-Z][A-Z0-9]{0,5}(-[A-Z]{1,2})?$/.test(ticker);
}

/**
 * Yahoo's exchange codes, folded into the two the page filters by. NYSE Arca
 * and NYSE American are NYSE's own markets. Cboe lists a handful of ETFs and is
 * kept under its own name; OTC quotes are not exchange-listed and are left out.
 */
export function exchangeOf(code: string | null | undefined): 'NYSE' | 'NASDAQ' | 'CBOE' | null {
  const c = (code ?? '').toUpperCase();
  if (['NMS', 'NGM', 'NCM', 'NAS', 'NIM'].includes(c)) return 'NASDAQ';
  if (['NYQ', 'NYS', 'ASE', 'PCX', 'NYSE'].includes(c)) return 'NYSE';
  if (['BTS', 'BATS', 'CBO', 'CXI'].includes(c)) return 'CBOE';
  return null;
}

/* ── Wikipedia tables ───────────────────────────────────────────────────── */

const strip = (cell: string) =>
  decodeEntities(cell.replace(/<sup[\s\S]*?<\/sup>/gi, '').replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();

function decodeEntities(s: string): string {
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/**
 * Every row of every wikitable on the page that has a "Symbol" column. The
 * name is read from Security, Company or Name, the sector from GICS Sector.
 */
export function parseIndexPage(html: string): IndexMember[] {
  const out = new Map<string, IndexMember>();
  const tables = html.match(/<table[^>]*class="[^"]*wikitable[^"]*"[^>]*>[\s\S]*?<\/table>/gi) ?? [];
  for (const table of tables) {
    const rows = table.match(/<tr[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
    if (rows.length < 2) continue;
    const header = (rows[0].match(/<th[^>]*>[\s\S]*?<\/th>/gi) ?? []).map((c) => strip(c).toLowerCase());
    const symbolCol = header.findIndex((h) => h === 'symbol' || h === 'ticker');
    if (symbolCol < 0) continue;
    const nameCol = header.findIndex((h) => /^(security|company|name)/.test(h));
    const sectorCol = header.findIndex((h) => h === 'gics sector');

    for (const row of rows.slice(1)) {
      const cells = (row.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/gi) ?? []).map(strip);
      const raw = cells[symbolCol];
      if (!raw) continue;
      const ticker = usTicker(raw);
      if (!isUsEquityTicker(ticker)) continue;
      out.set(ticker, {
        ticker,
        name: nameCol >= 0 ? cells[nameCol] || null : null,
        sector: sectorCol >= 0 ? cells[sectorCol] || null : null,
      });
    }
  }
  return [...out.values()];
}
