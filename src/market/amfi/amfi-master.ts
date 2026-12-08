/**
 * AMFI's daily NAV master (NAVAll.txt), parsed, and the scheme-name matcher
 * that resolves a fund named on a statement to the exact plan it is.
 *
 * Pure functions only — the fetch and the cache live in AmfiService — so the
 * parsing and the matching rules can be tested against literal text.
 *
 * The file is `;`-separated, one scheme plan per line, interleaved with two
 * kinds of bare heading line: the scheme category ("Open Ended Schemes(Equity
 * Scheme - Large Cap Fund)") and the fund house ("HDFC Mutual Fund"). Its
 * column set has changed over the years — late 2026 it gained separate Plan and
 * Option columns after the scheme name — so columns are located by their header
 * text, never by position.
 */

export interface AmfiScheme {
  /** AMFI scheme code: the key NAV history (mfapi.in) is served under. */
  schemeCode: string;
  /** Every valid ISIN the plan trades under (payout/growth, reinvestment). */
  isins: string[];
  /** Full plan name as a statement prints it: "HDFC Flexi Cap Fund - Direct Plan - Growth Option". */
  name: string;
  /** Latest NAV, or null when AMFI publishes "N.A.". */
  nav: number | null;
  /** The NAV's date, ISO YYYY-MM-DD. */
  navDate: string | null;
  amc: string;
  /** "Equity Scheme - Flexi Cap Fund". */
  category: string;
  /** "Open Ended Schemes", "Close Ended Schemes", "Interval Fund Schemes". */
  schemeType: string;
}

const MONTHS: Record<string, string> = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
};

const VALID_ISIN = /^IN[A-Z0-9]{10}$/;

/** AMFI's "02-Dec-2026" (or "02-12-2026") as "2026-12-02"; null when unreadable. */
export function parseAmfiDate(value: string): string | null {
  const m = /^(\d{1,2})-([A-Za-z]{3}|\d{1,2})-(\d{4})$/.exec(value.trim());
  if (!m) return null;
  const month = /^\d+$/.test(m[2]) ? m[2].padStart(2, '0') : MONTHS[m[2].toLowerCase()];
  return month ? `${m[3]}-${month}-${m[1].padStart(2, '0')}` : null;
}

function columnIndex(header: string[], ...patterns: RegExp[]): number {
  return header.findIndex((h) => patterns.some((p) => p.test(h)));
}

export function parseNavAll(text: string): AmfiScheme[] {
  const lines = text.split(/\r?\n/);
  const headerLine = lines.findIndex((l) => /scheme code/i.test(l) && l.includes(';'));
  if (headerLine < 0) return [];

  const header = lines[headerLine].split(';').map((h) => h.trim().toLowerCase());
  const col = {
    code: columnIndex(header, /^scheme code/),
    isin1: columnIndex(header, /payout|isin growth/),
    isin2: columnIndex(header, /reinvest/),
    name: columnIndex(header, /^scheme name/),
    plan: columnIndex(header, /^plan$/),
    option: columnIndex(header, /^option$/),
    nav: columnIndex(header, /net asset value|^nav$/),
    date: columnIndex(header, /^date$/),
  };
  if (col.code < 0 || col.name < 0 || col.nav < 0) return [];

  const out: AmfiScheme[] = [];
  let category = '';
  let schemeType = '';
  let amc = '';

  for (const raw of lines.slice(headerLine + 1)) {
    const line = raw.trim();
    if (!line) continue;

    if (!line.includes(';')) {
      // "Open Ended Schemes(Equity Scheme - Large Cap Fund)" opens a category;
      // any other bare line names the fund house whose plans follow.
      const section = /^(.*?Schemes?)\s*\((.*)\)\s*$/i.exec(line);
      if (section) {
        schemeType = section[1].trim();
        category = section[2].trim();
      } else {
        amc = line;
      }
      continue;
    }

    const cells = line.split(';').map((c) => c.trim());
    const schemeCode = cells[col.code];
    if (!/^\d+$/.test(schemeCode ?? '')) continue;

    const isins = [cells[col.isin1], cells[col.isin2]]
      .map((i) => (i ?? '').toUpperCase())
      .filter((i) => VALID_ISIN.test(i));

    const base = cells[col.name] ?? '';
    const plan = col.plan >= 0 ? cells[col.plan] : '';
    const option = col.option >= 0 ? cells[col.option] : '';
    const name = [base, plan, option].filter((p) => p && p !== '-').join(' - ');

    const navValue = Number((cells[col.nav] ?? '').replace(/,/g, ''));
    out.push({
      schemeCode,
      isins: [...new Set(isins)],
      name,
      nav: Number.isFinite(navValue) && navValue > 0 ? navValue : null,
      navDate: col.date >= 0 ? parseAmfiDate(cells[col.date] ?? '') : null,
      amc,
      category,
      schemeType,
    });
  }
  return out;
}

// ── Scheme-name matching ─────────────────────────────────────────────────────

/** Words that say nothing about WHICH scheme it is. */
const STOPWORDS = new Set([
  'the', 'fund', 'funds', 'scheme', 'plan', 'option', 'mutual', 'mf', 'of', 'a', 'an', 'and',
  'open', 'ended', 'nav', 'units', 'unit',
]);

/** Abbreviations statements use for the words AMFI spells out. */
const SYNONYMS: Record<string, string> = {
  dir: 'direct', drct: 'direct',
  reg: 'regular',
  gr: 'growth', grth: 'growth', cumulative: 'growth',
  // "Income" and "Capital" are NOT mapped: they are scheme words too (HDFC
  // Income Fund). The full IDCW phrase is collapsed before tokenising instead.
  div: 'idcw', dividend: 'idcw', payout: 'idcw', reinvestment: 'idcw', reinvest: 'idcw',
  pru: 'prudential',
  ppfas: 'parag parikh',
  midcap: 'mid cap', smallcap: 'small cap', largecap: 'large cap',
  flexicap: 'flexi cap', multicap: 'multi cap', taxsaver: 'tax saver',
};

const PLAN_WORDS = new Set(['direct', 'regular']);
const OPTION_WORDS = new Set(['growth', 'idcw', 'bonus']);
/** Facets of the plan rather than the scheme: weighed separately from the name. */
const FACET_WORDS = new Set([
  ...PLAN_WORDS, ...OPTION_WORDS,
  'monthly', 'quarterly', 'annual', 'weekly', 'daily', 'half', 'yearly', 'fortnightly',
]);

export interface NameFacets {
  /** Scheme-identifying tokens, sorted: what the similarity is measured on. */
  core: string;
  plan: 'direct' | 'regular' | null;
  option: 'growth' | 'idcw' | 'bonus' | null;
}

export function nameFacets(name: string): NameFacets {
  const words = name
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/income\s+distribution\s+cum\s+capital\s+withdrawal/g, ' idcw ')
    .replace(/aditya birla sun life/g, 'absl')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .flatMap((w) => (SYNONYMS[w] ?? w).split(' '));

  let plan: NameFacets['plan'] = null;
  let option: NameFacets['option'] = null;
  const core: string[] = [];
  for (const w of words) {
    if (PLAN_WORDS.has(w)) plan = w as NameFacets['plan'];
    else if (OPTION_WORDS.has(w)) option = option ?? (w as NameFacets['option']);
    if (!FACET_WORDS.has(w) && !STOPWORDS.has(w)) core.push(w);
  }
  return { core: [...new Set(core)].sort().join(' '), plan, option };
}

function bigrams(s: string): Map<string, number> {
  const out = new Map<string, number>();
  const padded = ` ${s} `;
  for (let i = 0; i < padded.length - 1; i++) {
    const g = padded.slice(i, i + 2);
    out.set(g, (out.get(g) ?? 0) + 1);
  }
  return out;
}

/** Sørensen–Dice on character bigrams, 0..1. */
export function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const A = bigrams(a);
  const B = bigrams(b);
  let overlap = 0;
  let total = 0;
  for (const [g, n] of A) {
    overlap += Math.min(n, B.get(g) ?? 0);
    total += n;
  }
  for (const n of B.values()) total += n;
  return total ? (2 * overlap) / total : 0;
}

/** Tokens of a sorted core string. */
function tokensOf(core: string): string[] {
  return core ? core.split(' ') : [];
}

/**
 * Word-level F1: how many scheme words the two names share, against how many
 * each has. Two words match when equal or near-equal (a typo, "prudential" vs
 * "prudentia"). This is what keeps "ICICI Pru Bluechip" off "ICICI Prudential
 * US Bluechip Equity": the strings are 84% alike, but two of the fund's five
 * words appear nowhere in the statement.
 */
export function tokenF1(a: string, b: string): number {
  const A = tokensOf(a);
  const B = tokensOf(b);
  if (!A.length || !B.length) return 0;
  const used = new Set<number>();
  let matched = 0;
  for (const t of A) {
    const j = B.findIndex((u, k) => !used.has(k) && (u === t || diceSimilarity(u, t) >= 0.85));
    if (j >= 0) {
      used.add(j);
      matched++;
    }
  }
  return (2 * matched) / (A.length + B.length);
}

/** Core-name similarity: string closeness and word coverage, equally weighted. */
export function nameSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  return (diceSimilarity(a, b) + tokenF1(a, b)) / 2;
}

export interface SchemeIndexEntry {
  scheme: AmfiScheme;
  facets: NameFacets;
  /**
   * Every core name the plan answers to: its current name and, for a renamed
   * scheme, the one it carried before. AMFI keeps the old name in brackets —
   * "ICICI Prudential Large Cap Fund (erstwhile Bluechip Fund)" — and a CAS
   * from before the rename prints only the old one.
   */
  cores: string[];
}

const ERSTWHILE = /\((?:erstwhile|formerly(?: known as)?|earlier known as)\s+([^)]*)\)/i;

/** The fund house's own words ("ICICI Prudential Mutual Fund" → "ICICI Prudential"). */
function amcPrefix(amc: string): string {
  return amc.replace(/mutual\s+fund/i, '').trim();
}

export function indexSchemes(schemes: AmfiScheme[]): SchemeIndexEntry[] {
  return schemes.map((scheme) => {
    const facets = nameFacets(scheme.name.replace(/\([^)]*\)/g, ' '));
    const cores = [facets.core];
    const old = ERSTWHILE.exec(scheme.name);
    if (old) {
      // The bracket usually drops the fund house ("erstwhile Bluechip Fund"),
      // so it is put back in front before the old name is reduced to its core.
      const prefix = amcPrefix(scheme.amc);
      const oldName = new RegExp(`^${prefix.split(/\s+/)[0]}`, 'i').test(old[1])
        ? old[1]
        : `${prefix} ${old[1]}`;
      const alias = nameFacets(oldName).core;
      if (alias && !cores.includes(alias)) cores.push(alias);
    }
    return { scheme, facets, cores };
  });
}

export interface SchemeMatch {
  scheme: AmfiScheme;
  /** Core-name similarity, 0..1. */
  score: number;
  /**
   * True when the statement's name did not say which plan or option it is and
   * more than one plan scores the same — the user has to pick. The top
   * candidate is still returned, with the runners-up in `alternatives`.
   */
  ambiguous: boolean;
  alternatives: AmfiScheme[];
}

/** The similarity a name must reach to be resolved without a human. */
export const MATCH_THRESHOLD = 0.8;

/** How far a statement's value per unit may sit from the plan's NAV (a few days' drift). */
export const NAV_FIT_TOLERANCE = 0.04;
/** How much farther every other plan must be before the closest one is taken. */
export const NAV_FIT_GAP = 0.05;

/**
 * Settles a plan the name left open, from the statement's own numbers: its
 * current value ÷ units is the NAV it was valued at. The Direct and Regular
 * plans of an established scheme sit 5–20% apart ("Nippon India Small Cap Fund
 * Growth" valued at 181.75 a unit: Regular 183.29, Direct 207.49), so a value
 * within a few percent of one plan and well clear of the rest names the plan.
 * Null when nothing is that close, or two plans are (a young scheme, where the
 * expense gap has not opened yet): those still go to the reviewer.
 */
export function pickPlanByNav<T extends { schemeCode: string; nav: number | null }>(
  candidates: T[],
  impliedNav: number,
): { scheme: T; off: number } | null {
  if (!(impliedNav > 0)) return null;
  const seen = new Set<string>();
  const fits = candidates
    .filter((c) => c.nav !== null && c.nav > 0 && !seen.has(c.schemeCode) && seen.add(c.schemeCode))
    .map((c) => ({ scheme: c, off: Math.abs((c.nav as number) - impliedNav) / impliedNav }))
    .sort((a, b) => a.off - b.off);
  if (fits.length < 2) return null;
  const [best, next] = fits;
  if (best.off > NAV_FIT_TOLERANCE || next.off - best.off < NAV_FIT_GAP) return null;
  return best;
}

/**
 * Resolves a scheme name to the AMFI plan it most likely is.
 *
 * Similarity is measured on the scheme-identifying words only (sorted, so word
 * order does not matter); the plan (Direct/Regular) and option (Growth/IDCW)
 * act as hard filters when the statement states them, because "HDFC Flexi Cap
 * Direct Growth" and "HDFC Flexi Cap Regular IDCW" are near-identical strings
 * with NAVs hundreds of rupees apart. A statement that omits them gets the best
 * plan flagged `ambiguous`, never a silent guess.
 */
export function matchSchemeName(
  name: string,
  index: SchemeIndexEntry[],
  threshold = MATCH_THRESHOLD,
): SchemeMatch | null {
  const want = nameFacets(name.replace(/\([^)]*\)/g, ' '));
  if (!want.core) return null;

  const scored: { entry: SchemeIndexEntry; score: number }[] = [];
  for (const entry of index) {
    const f = entry.facets;
    if (want.plan && f.plan && want.plan !== f.plan) continue;
    if (want.option && f.option && want.option !== f.option) continue;
    let score = 0;
    for (const core of entry.cores) score = Math.max(score, nameSimilarity(want.core, core));
    if (score >= threshold) scored.push({ entry, score });
  }
  if (!scored.length) return null;

  // A plan whose facets the statement agreed with outranks one that merely
  // didn't contradict it; then similarity; then a live NAV, then the newest.
  const facetFit = (f: NameFacets) =>
    (want.plan && f.plan === want.plan ? 1 : 0) + (want.option && f.option === want.option ? 1 : 0);
  scored.sort(
    (a, b) =>
      b.score - a.score ||
      facetFit(b.entry.facets) - facetFit(a.entry.facets) ||
      Number(b.entry.scheme.nav != null) - Number(a.entry.scheme.nav != null) ||
      (b.entry.scheme.navDate ?? '').localeCompare(a.entry.scheme.navDate ?? ''),
  );

  const best = scored[0];
  const ties = scored.filter(
    (s) =>
      s.entry.scheme.schemeCode !== best.entry.scheme.schemeCode &&
      s.score >= best.score - 0.02 &&
      facetFit(s.entry.facets) === facetFit(best.entry.facets),
  );
  return {
    scheme: best.entry.scheme,
    score: best.score,
    ambiguous: ties.length > 0,
    alternatives: ties.slice(0, 5).map((t) => t.entry.scheme),
  };
}
