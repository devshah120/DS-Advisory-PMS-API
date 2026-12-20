import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { MarketService } from '../market/market.service';
import { Actor, clientWhere } from '../common/ownership-scope';
import { Market, marketForSymbol } from '../common/market-scope';
import { isMutualFundSymbol } from '../common/asset-class';
import { MISCELLANEOUS, Sector, isUnclassified, normalizeSector } from '../common/sectors';
import { assetCategoryForSector, fundInstrumentType } from '../common/security-master';

/**
 * The 3-tier security classification engine.
 *
 *   Tier 1  Funds, decided by rule before any equity API is asked: a gold ETF
 *           is Precious Metals, a bond or liquid ETF Fixed Income / Debt, a Nifty or
 *           S&P tracker Broad Market ETFs, a bank or IT ETF its sector.
 *   Tier 2  Companies, from Yahoo's assetProfile, then for an Indian listing
 *           NSE's industry tree mapped onto the same eleven sectors.
 *   Tier 3  The master record: InstrumentProfile, one row per symbol, which
 *           every allocation reader already prefers over the Holding row. A
 *           classification lands there once and is mirrored onto every
 *           client's Holding rows, so one answer covers the whole firm.
 *
 * InstrumentProfile IS the securities master. It already carries `isin`,
 * `previousSymbols` and the reconstruction/corporate-action references; a
 * second table would be a second truth for the readers to disagree over.
 *
 * The rules that keep this safe:
 *   - A MANUAL sector is never overwritten, UNLESS it is Miscellaneous.
 *     Miscellaneous is not sticky: it was the bucket for "nothing fits", and
 *     the fund categories now give those names a real home. Every existing
 *     profile is stored as manual, so this exception is what lets the backfill
 *     move GESHIP and the gold/silver ETFs at all.
 *   - Only unmapped symbols are examined (Miscellaneous or no sector). A real
 *     sector, however it was set, is left alone.
 *   - No answer means no write. A symbol neither tier can place keeps what it
 *     had and is retried by the weekly job.
 *   - Mutual funds (INF… ISIN tickers) are out of scope: the AMFI path files
 *     the whole sleeve under 'Mutual Funds' on purpose.
 */

export type ClassificationSource = 'AUTO_ETF' | 'YAHOO' | 'NSE' | 'MANUAL';

export interface Classification {
  sector: Sector;
  industry: string;
  source: ClassificationSource;
  /** The ISIN, when the source supplied one (NSE does). */
  isin?: string;
}

// ─── Tier 1: funds ──────────────────────────────────────────────────────────

/** Yahoo quote types that are funds whatever the name says. */
const FUND_QUOTE_TYPES = new Set(['ETF', 'MUTUALFUND']);

/**
 * Name tells for a fund. Yahoo types Indian ETFs (HDFCGOLD.NS) as EQUITY, so
 * the name is often the only evidence. iShares/SPDR catch trusts whose names
 * say neither ("iShares Gold Trust"). Issuer names that are also listed
 * companies (Invesco, Vanguard) are deliberately absent.
 */
const FUND_NAME = /\b(ETF|ETFS|ETN|ETNS|ETC|BEES|FUND|FOF|ISHARES|SPDR|PROSHARES|WISDOMTREE|SPROTT)\b/;

/** Fund tickers whose names carry none of the tells above. */
const KNOWN_FUNDS = new Set([
  // US index
  'SPY', 'VOO', 'IVV', 'VTI', 'QQQ', 'QQQM', 'DIA', 'IWM', 'MDY', 'IJH', 'IJR', 'RSP',
  'VEA', 'VWO', 'EFA', 'EEM', 'ACWI', 'VT', 'VXUS', 'SCHB', 'SCHX', 'ITOT',
  // US sector
  'XLB', 'XLC', 'XLE', 'XLF', 'XLI', 'XLK', 'XLP', 'XLRE', 'XLU', 'XLV', 'XLY',
  'VGT', 'SMH', 'SOXX', 'IBB', 'XBI', 'KBE', 'KRE', 'ITA', 'VNQ', 'OIH', 'TAN',
  // US commodities and bonds
  'GLD', 'GLDM', 'IAU', 'IAUM', 'SGOL', 'AAAU', 'BAR', 'OUNZ', 'SLV', 'SIVR', 'PPLT', 'PALL', 'GLLD',
  'GDX', 'GDXJ', 'SIL', 'USO', 'UNG', 'CPER', 'DBC', 'URA', 'URNM', 'COPX',
  'SGOV', 'BIL', 'SHV', 'SHY', 'IEF', 'TLT', 'GOVT', 'AGG', 'BND', 'LQD', 'HYG', 'JNK',
  'TIP', 'MUB', 'VGSH', 'VGIT', 'VGLT',
  // Indian funds whose symbols say nothing
  'GOLDCASE', 'SILVERCASE', 'LIQUIDCASE', 'SETFGOLD', 'BBETF',
]);

/** The ticker without exchange or Emerge suffix: 'AIMTRON-SM.NS' → 'AIMTRON'. */
export function baseSymbol(symbol: string): string {
  return symbol
    .trim()
    .toUpperCase()
    .replace(/\.(NS|BO)$/, '')
    .replace(/-(SM|ST)$/, '');
}

export interface FundEvidence {
  symbol: string;
  name?: string | null;
  quoteType?: string | null;
  isin?: string | null;
}

/** Is this a fund rather than a company? Name and symbol only; no network. */
export function looksLikeFund(e: FundEvidence): boolean {
  const base = baseSymbol(e.symbol);
  const name = (e.name ?? '').toUpperCase();
  if ((e.isin ?? '').toUpperCase().startsWith('INF')) return true;
  if (e.quoteType && FUND_QUOTE_TYPES.has(e.quoteType.toUpperCase())) return true;
  if (KNOWN_FUNDS.has(base)) return true;
  // Indian ETF symbols: GOLDBEES, NIFTYBEES, SILVERIETF, HDFCGOLD's siblings…
  if (/BEES$|ETF/.test(base)) return true;
  return FUND_NAME.test(name);
}

interface FundRule {
  sector: Sector;
  industry: string;
  symbols?: string[];
  pattern?: RegExp;
}

/** What a precious-metal fund holds: the metal itself. */
const PRECIOUS = /\b(GOLD|SILVER|PLATINUM|PALLADIUM|BULLION|PRECIOUS METALS?)\b/;
const PRECIOUS_SYMBOLS = ['GLD', 'GLDM', 'IAU', 'IAUM', 'SGOL', 'AAAU', 'BAR', 'OUNZ', 'SLV', 'SIVR', 'PPLT', 'PALL', 'GLLD'];
/**
 * …as opposed to the companies that dig it up. "Gold Miners ETF" owns
 * equities, so it is Basic Materials, not Precious Metals — the same line the
 * holdings export draws for its Commodities bucket.
 */
const PRODUCER = /\b(MINERS?|MINING|PRODUCERS?|EXPLORERS?|EXPLORATION|ROYALT(?:Y|IES)|STREAMING)\b/;

// Not "CASH": equity funds use it too ("Cash Cows", "Free Cash Flow").
const FIXED_INCOME_LIQUID = /\b(LIQUID|MONEY MARKET|OVERNIGHT|T-?BILLS?|TREASURY BILLS?)\b/;
const FIXED_INCOME =
  /\b(GILT|BONDS?|TREASURY|TREASURIES|SDL|G-?SECS?|GOVT SEC|GOVERNMENT SECURITIES|FIXED INCOME|BHARAT BOND|CORPORATE DEBT|DEBT)\b/;
const FIXED_INCOME_LIQUID_SYMBOLS = ['SGOV', 'BIL', 'SHV', 'LIQUIDBEES', 'LIQUIDCASE', 'LIQUIDIETF', 'LIQUID1'];
const FIXED_INCOME_SYMBOLS = [
  'SHY', 'IEF', 'TLT', 'GOVT', 'AGG', 'BND', 'LQD', 'HYG', 'JNK', 'TIP', 'MUB',
  'VGSH', 'VGIT', 'VGLT', 'BBETF',
];

/**
 * Sector and thematic funds, tested BEFORE the broad-market rule so that
 * "Nifty Bank" is Financial Services, not Broad Market. Order matters within
 * the list too: clean energy before energy, energy (uranium miners) before
 * materials (miners).
 */
const THEMATIC_RULES: FundRule[] = [
  {
    sector: 'Financial Services',
    industry: 'Banking & Financial ETFs',
    symbols: ['BANKBEES', 'PSUBNKBEES', 'SETFNIFBK', 'XLF', 'KBE', 'KRE'],
    pattern: /\b(BANKS?|BANKING|BANKEX|FINANCIALS?|FIN ?SERV(?:ICES)?|PSU BANK|PVT BANK|PRIVATE BANK)\b|BANKBEES|BNKBEES/,
  },
  {
    sector: 'Technology',
    industry: 'Technology ETFs',
    symbols: ['ITBEES', 'XLK', 'VGT', 'SMH', 'SOXX'],
    pattern: /\b(IT|TECH|TECHNOLOGY|SEMICONDUCTORS?|DIGITAL)\b|ITBEES|ITIETF|TECHIETF/,
  },
  {
    sector: 'Healthcare',
    industry: 'Healthcare ETFs',
    symbols: ['PHARMABEES', 'XLV', 'IBB', 'XBI'],
    pattern: /\b(PHARMA|PHARMACEUTICALS?|HEALTH ?CARE|BIOTECH(?:NOLOGY)?)\b|PHARMABEES|HEALTHIETF/,
  },
  {
    sector: 'Consumer Cyclical',
    industry: 'Consumer Discretionary ETFs',
    symbols: ['AUTOBEES', 'XLY'],
    pattern: /\b(AUTO|AUTOMOBILES?|CONSUMER DISCRETIONARY)\b|AUTOBEES|AUTOIETF/,
  },
  {
    sector: 'Consumer Defensive',
    industry: 'Consumer Staples ETFs',
    symbols: ['XLP'],
    pattern: /\b(FMCG|CONSUMER STAPLES)\b|FMCGIETF/,
  },
  {
    sector: 'Utilities',
    industry: 'Utilities & Clean Energy ETFs',
    symbols: ['XLU', 'ICLN', 'TAN'],
    pattern: /\b(CLEAN ENERGY|SOLAR|RENEWABLES?|UTILITIES|UTILITY|POWER)\b/,
  },
  {
    sector: 'Energy',
    industry: 'Energy ETFs',
    symbols: ['XLE', 'OIH', 'USO', 'UNG', 'URA', 'URNM'],
    pattern: /\b(ENERGY|OIL|GAS|CRUDE|URANIUM)\b/,
  },
  {
    sector: 'Basic Materials',
    industry: 'Metals & Materials ETFs',
    symbols: ['XLB', 'COPX', 'CPER', 'GDX', 'GDXJ', 'SIL'],
    pattern: /\b(METALS?|MATERIALS|COPPER|ALUMINI?UM|STEEL|NICKEL|ZINC|MINING|MINERS?)\b|METALIETF/,
  },
  {
    sector: 'Industrials',
    industry: 'Industrials & Infrastructure ETFs',
    symbols: ['INFRABEES', 'XLI', 'ITA'],
    pattern: /\b(INFRA|INFRASTRUCTURE|INDUSTRIALS?|DEFEN[CS]E|AEROSPACE|CAPITAL GOODS|MANUFACTURING)\b|INFRABEES|INFRAIETF/,
  },
  {
    sector: 'Real Estate',
    industry: 'Real Estate ETFs',
    symbols: ['XLRE', 'VNQ'],
    pattern: /\b(REALTY|REAL ESTATE|REITS?)\b/,
  },
  {
    sector: 'Communication Services',
    industry: 'Communication ETFs',
    symbols: ['XLC'],
    pattern: /\b(COMMUNICATIONS?|TELECOM|MEDIA)\b/,
  },
];

/** Country and regional trackers: still broad market, but worth telling apart. */
const COUNTRY_OR_REGION =
  /\b(CHINA|INDIA|JAPAN|FRANCE|GERMANY|UK|UNITED KINGDOM|EUROPE|EUROZONE|BRAZIL|TAIWAN|KOREA|HONG KONG|CANADA|AUSTRALIA|MEXICO|EMERGING|EAFE|INTERNATIONAL|DEVELOPED|GREATER CHINA|ASIA|WORLD|GLOBAL)\b/;
const BROAD_MARKET =
  /\b(NIFTY|SENSEX|S&P|MSCI|FTSE|RUSSELL|NASDAQ|DOW JONES|TOTAL (?:STOCK )?MARKET|MID ?CAP|SMALL ?CAP|LARGE ?CAP|NEXT ?50|INDEX|EQUAL WEIGHT|MOMENTUM|QUALITY|LOW VOL(?:ATILITY)?|ALPHA|VALUE)\b|NIFTY|SENSEX|JUNIORBEES|MID150|MIDCAP|SMALLCAP|NIF50|NIFTY50|BSE500/;
const BROAD_MARKET_SYMBOLS = [
  'SPY', 'VOO', 'IVV', 'VTI', 'QQQ', 'QQQM', 'DIA', 'IWM', 'MDY', 'IJH', 'IJR', 'RSP',
  'VEA', 'VWO', 'EFA', 'EEM', 'ACWI', 'VT', 'VXUS', 'SCHB', 'SCHX', 'ITOT',
  'NIFTYBEES', 'JUNIORBEES', 'MID150BEES', 'SETFNIF50', 'SETFNN50',
];

function matches(rule: { symbols?: string[]; pattern?: RegExp }, base: string, text: string): boolean {
  return !!rule.symbols?.includes(base) || !!rule.pattern?.test(text);
}

/**
 * Tier 1: the category of a fund, or null when no rule places it.
 *
 * Call only for something looksLikeFund() accepted — the patterns are written
 * for fund names, and "Gold" in a company name (Barrick Gold) means a miner.
 */
export function classifyFund(e: FundEvidence): { sector: Sector; industry: string } | null {
  const base = baseSymbol(e.symbol);
  // Symbol and name together: Indian ETF symbols carry the theme (GOLDBEES,
  // BANKBEES) where Yahoo often has no name at all.
  const text = `${base} ${(e.name ?? '').toUpperCase()}`;

  const precious = PRECIOUS_SYMBOLS.includes(base) || PRECIOUS.test(text) || /GOLD|SILVER/.test(base);
  if (precious) {
    if (PRODUCER.test(text)) return { sector: 'Basic Materials', industry: 'Precious Metal Miners ETFs' };
    return { sector: 'Precious Metals', industry: 'Gold & Silver ETFs' };
  }

  if (FIXED_INCOME_LIQUID_SYMBOLS.includes(base) || FIXED_INCOME_LIQUID.test(text) || /LIQUID/.test(base)) {
    return { sector: 'Fixed Income / Debt', industry: 'Liquid & Money Market ETFs' };
  }
  if (FIXED_INCOME_SYMBOLS.includes(base) || FIXED_INCOME.test(text) || /GILT|BHARATBOND|EBBETF|SDL/.test(base)) {
    return { sector: 'Fixed Income / Debt', industry: 'Bond ETFs' };
  }

  // The broad trackers named in KNOWN lists win before the thematic patterns:
  // QQQ is the Nasdaq-100, a broad index by this firm's convention, even
  // though "Nasdaq" reads as tech.
  if (BROAD_MARKET_SYMBOLS.includes(base)) {
    return { sector: 'Broad Market ETFs', industry: COUNTRY_OR_REGION.test(text) ? 'Country & Regional ETFs' : 'Index ETFs' };
  }

  for (const rule of THEMATIC_RULES) {
    if (matches(rule, base, text)) return { sector: rule.sector, industry: rule.industry };
  }

  if (BROAD_MARKET.test(text) || COUNTRY_OR_REGION.test(text)) {
    return { sector: 'Broad Market ETFs', industry: COUNTRY_OR_REGION.test(text) ? 'Country & Regional ETFs' : 'Index ETFs' };
  }

  return null;
}

// ─── Tier 2: NSE's industry tree onto the eleven sectors ────────────────────

/**
 * NSE macro-economic sectors (and the sector level beneath, which is what some
 * listings carry when the macro is blank) mapped onto the Yahoo spelling, so
 * an NSE-classified name lands in the same wedge as a Yahoo-classified one.
 */
const NSE_SECTOR_MAP: Record<string, Sector> = {
  'financial services': 'Financial Services',
  'information technology': 'Technology',
  healthcare: 'Healthcare',
  industrials: 'Industrials',
  'capital goods': 'Industrials',
  services: 'Industrials',
  construction: 'Industrials',
  'construction materials': 'Basic Materials',
  energy: 'Energy',
  'oil, gas & consumable fuels': 'Energy',
  utilities: 'Utilities',
  power: 'Utilities',
  commodities: 'Basic Materials',
  'metals & mining': 'Basic Materials',
  chemicals: 'Basic Materials',
  'forest materials': 'Basic Materials',
  'consumer discretionary': 'Consumer Cyclical',
  'automobile and auto components': 'Consumer Cyclical',
  'consumer durables': 'Consumer Cyclical',
  textiles: 'Consumer Cyclical',
  'fast moving consumer goods': 'Consumer Defensive',
  telecommunication: 'Communication Services',
  'media, entertainment & publication': 'Communication Services',
  realty: 'Real Estate',
};

/** NSE's macro (or, failing that, sector) onto the firm's vocabulary. */
export function mapNseSector(macro: string | null | undefined, sector?: string | null): Sector | null {
  for (const raw of [macro, sector]) {
    const key = (raw ?? '').trim().toLowerCase();
    if (key && NSE_SECTOR_MAP[key]) return NSE_SECTOR_MAP[key];
  }
  return null;
}

// ─── The master-record rules ────────────────────────────────────────────────

interface ProfileLike {
  sector: string;
  source?: string | null;
  reviewedAt?: Date | null;
  classificationSource?: string | null;
  /** Set by the Edit Security dialog: the whole record is a person's, sector included. */
  isManualOverride?: boolean | null;
}

/**
 * Who decided a profile's sector. Rows written before the classifier have no
 * `classificationSource`; a reviewed (human) row reads as MANUAL, which is
 * every existing row today.
 */
export function classificationSourceOf(p: ProfileLike): ClassificationSource | null {
  const stored = (p.classificationSource ?? '').toUpperCase();
  if (stored === 'AUTO_ETF' || stored === 'YAHOO' || stored === 'NSE' || stored === 'MANUAL') return stored;
  if (p.reviewedAt || (p.source ?? '').toLowerCase() === 'manual') return 'MANUAL';
  return null;
}

/** Miscellaneous or no sector at all: what the engine retries. */
export function isUnmapped(sector: string | null | undefined): boolean {
  return isUnclassified(sector) || normalizeSector(sector) === MISCELLANEOUS;
}

/**
 * True when auto-classification must not touch the profile: a human chose a
 * real sector. A manual Miscellaneous is NOT locked (the non-sticky rule) —
 * unless it was saved through the Edit Security dialog, whose override locks
 * the whole record, whatever sector it holds.
 */
export function isLockedManual(p: ProfileLike): boolean {
  if (p.isManualOverride) return true;
  return classificationSourceOf(p) === 'MANUAL' && !isUnmapped(p.sector);
}

// ─── The engine ─────────────────────────────────────────────────────────────

export interface ReclassifyChange {
  symbol: string;
  company: string;
  from: string;
  to: Sector;
  industry: string;
  source: ClassificationSource;
}

export interface ReclassifyReport {
  /** Unmapped symbols the run looked at. */
  examined: number;
  classified: ReclassifyChange[];
  /** Still unmapped: neither tier had an answer. Retried weekly. */
  unresolved: Array<{ symbol: string; company: string; sector: string }>;
  /** Holding rows whose cached sector lagged the master and were brought in line. */
  cacheRefreshed: number;
  /** True when nothing was written. */
  dryRun: boolean;
}

interface Candidate {
  symbol: string;
  company: string;
  /**
   * Every name the firm holds for the symbol (profile plus Holding rows),
   * joined. The profile's name can be the bare ticker while a Holding row says
   * "HDFC GOLD ETF", and the fund rules need the word that gives it away.
   */
  names: string;
  sector: string;
  isin: string | null;
}

/** A polite gap between provider calls; a weekly batch has no reason to hurry. */
const PROVIDER_PAUSE_MS = 250;

@Injectable()
export class SectorClassifierService {
  private readonly logger = new Logger(SectorClassifierService.name);

  constructor(
    private prisma: PrismaService,
    private market: MarketService,
  ) {}

  /**
   * Classify one symbol through the tiers. Null when nothing places it.
   * Reads providers; writes nothing.
   */
  async classify(symbol: string, company?: string, isin?: string | null): Promise<Classification | null> {
    const ticker = symbol.trim().toUpperCase();
    if (isMutualFundSymbol(ticker)) return null;

    // Tier 1 on what we already know, before any network call.
    const known: FundEvidence = { symbol: ticker, name: company, isin };
    if (looksLikeFund(known)) {
      const fund = classifyFund(known);
      if (fund) return { ...fund, source: 'AUTO_ETF' };
    }

    // Tier 2a: Yahoo. Indian symbols are tried under their alternates too —
    // an Emerge listing quotes as 'X-SM.NS' but is profiled on 'X.NS'.
    let yahooSawFund = false;
    for (const candidate of yahooCandidates(ticker)) {
      const y = await this.market.classificationProfile(candidate).catch((): null => null);
      await pause();
      if (!y) continue;

      const evidence: FundEvidence = { symbol: ticker, name: `${company ?? ''} ${y.name}`, quoteType: y.quoteType, isin };
      // A sector means a company, whatever the name suggests ("Gold Fields").
      if (FUND_QUOTE_TYPES.has(y.quoteType.toUpperCase()) || (!y.sector && looksLikeFund(evidence))) {
        yahooSawFund = true;
        const fund = classifyFund({ ...evidence, name: `${evidence.name} ${y.fundCategory}` });
        if (fund) return { ...fund, source: 'AUTO_ETF' };
        continue;
      }

      const sector = normalizeSector(y.sector);
      if (sector) return { sector, industry: y.industry || 'Unclassified', source: 'YAHOO' };
    }

    // A fund no rule places is left for a human; NSE's equity tree would only
    // describe the AMC.
    if (yahooSawFund || marketForSymbol(ticker) !== 'INDIA') return null;

    // Tier 2b: NSE's own industry tree, for the Indian names Yahoo leaves blank.
    const nse = await this.market.nseIndustryInfo(baseSymbol(ticker)).catch((): null => null);
    if (nse) {
      const sector = mapNseSector(nse.macro, nse.sector);
      if (sector) {
        return {
          sector,
          industry: nse.basicIndustry || nse.industry || nse.sector || 'Unclassified',
          source: 'NSE',
          isin: nse.isin || undefined,
        };
      }
    }
    return null;
  }

  /**
   * Re-classify every unmapped symbol, firm-wide. The weekly job and the
   * backfill script call this.
   */
  async reclassifyUnmapped(opts: { dryRun?: boolean; symbols?: string[] } = {}): Promise<ReclassifyReport> {
    return this.run(await this.candidates(opts.symbols), !!opts.dryRun);
  }

  /**
   * The Sector Allocation page's "Re-classify Unmapped" button: the same run,
   * limited to symbols in the caller's own book (and the market on screen).
   *
   * The write still lands on the firm-wide master and every holder's row,
   * because the answer is a fact about the security, not a judgement about the
   * book — the weekly job would write the same thing. The report lists only the
   * caller's symbols.
   */
  async reclassifyForActor(actor: Actor, market?: Market): Promise<ReclassifyReport> {
    if (actor.role === 'VIEWER') throw new ForbiddenException('Client logins cannot re-classify securities');
    const rows = await this.prisma.holding.findMany({
      where: { client: { ...clientWhere(actor), ...(market ? { market } : {}) } },
      select: { ticker: true, quantity: true },
    });
    const symbols = [...new Set(rows.filter((r) => Math.abs(r.quantity) > 1e-9).map((r) => r.ticker))];
    return this.reclassifyUnmapped({ symbols });
  }

  /**
   * Open positions' symbols whose effective sector is unmapped, plus any whose
   * Holding cache lags a mapped master (handled as a DB-only refresh).
   */
  private async candidates(only?: string[]): Promise<{ todo: Candidate[]; stale: Array<{ symbol: string; sector: string; industry: string }> }> {
    const holdings = await this.prisma.holding.findMany({
      where: only ? { ticker: { in: only } } : {},
      select: { ticker: true, company: true, sector: true, industry: true, quantity: true },
    });
    const open = holdings.filter((h) => Math.abs(h.quantity) > 1e-9);
    const symbols = [...new Set(open.map((h) => h.ticker))];
    const profiles = await this.prisma.instrumentProfile.findMany({ where: { symbol: { in: symbols } } });
    const bySymbol = new Map(profiles.map((p) => [p.symbol, p]));

    const todo: Candidate[] = [];
    const stale: Array<{ symbol: string; sector: string; industry: string }> = [];
    for (const symbol of symbols) {
      if (isMutualFundSymbol(symbol)) continue;
      const rows = open.filter((h) => h.ticker === symbol);
      const profile = bySymbol.get(symbol);

      if (profile && !isUnmapped(profile.sector)) {
        // The master has an answer; only the cache may be behind it.
        if (rows.some((h) => h.sector !== profile.sector)) {
          stale.push({ symbol, sector: profile.sector, industry: profile.industry });
        }
        continue;
      }
      if (profile && isLockedManual(profile)) continue;

      // No profile: the Holding rows are all there is. A real sector there is
      // an answer already (it came from Yahoo at trade time).
      const holdingSector = rows.find((h) => !isUnmapped(h.sector))?.sector;
      if (!profile && holdingSector) continue;

      todo.push({
        symbol,
        company: rows[0]?.company || profile?.company || symbol,
        names: [...new Set([profile?.company, ...rows.map((h) => h.company)].filter(Boolean))].join(' '),
        sector: profile?.sector ?? rows[0]?.sector ?? '',
        isin: profile?.isin ?? null,
      });
    }
    return { todo, stale };
  }

  private async run(
    { todo, stale }: { todo: Candidate[]; stale: Array<{ symbol: string; sector: string; industry: string }> },
    dryRun: boolean,
  ): Promise<ReclassifyReport> {
    const report: ReclassifyReport = { examined: todo.length, classified: [], unresolved: [], cacheRefreshed: 0, dryRun };

    for (const c of todo) {
      let result: Classification | null = null;
      try {
        result = await this.classify(c.symbol, c.names, c.isin);
      } catch (error) {
        this.logger.warn(`Classification of ${c.symbol} failed: ${(error as Error).message}`);
      }
      if (!result) {
        report.unresolved.push({ symbol: c.symbol, company: c.company, sector: c.sector || 'Unclassified' });
        continue;
      }
      report.classified.push({
        symbol: c.symbol,
        company: c.company,
        from: c.sector || 'Unclassified',
        to: result.sector,
        industry: result.industry,
        source: result.source,
      });
      if (!dryRun) report.cacheRefreshed += await this.write(c, result);
    }

    for (const s of stale) {
      if (dryRun) continue;
      const { count } = await this.prisma.holding.updateMany({
        where: { ticker: s.symbol, sector: { not: s.sector } },
        data: { sector: s.sector, industry: s.industry },
      });
      report.cacheRefreshed += count;
    }

    this.logger.log(
      `Sector classification${dryRun ? ' (dry run)' : ''}: ${report.examined} examined, ` +
        `${report.classified.length} classified, ${report.unresolved.length} unresolved, ` +
        `${report.cacheRefreshed} holding row(s) refreshed`,
    );
    return report;
  }

  /**
   * Lands one answer on the master and mirrors it onto every holder's rows.
   * Returns the number of Holding rows changed.
   */
  private async write(c: Candidate, r: Classification): Promise<number> {
    const now = new Date();
    const existing = await this.prisma.instrumentProfile.findUnique({ where: { symbol: c.symbol } });

    // Re-read under the write: a human may have classified it since the
    // candidate list was built, and their choice wins.
    if (existing && (!isUnmapped(existing.sector) || existing.isManualOverride)) return 0;

    // A bond or gold fund also gets its Cap/Type line ('Bond ETF', 'Commodity
    // ETF') and asset class, unless something has already set them.
    const instrumentType = r.source === 'AUTO_ETF' ? fundInstrumentType(r.sector) : null;
    const assetCategory = r.source === 'AUTO_ETF' ? assetCategoryForSector(r.sector) : null;

    const fields = {
      sector: r.sector,
      industry: r.industry,
      classificationSource: r.source,
      classifiedAt: now,
      // Not a human decision, so not "reviewed": a later manual edit replaces it.
      source: 'auto',
      reviewedAt: null as Date | null,
      ...(instrumentType && !existing?.instrumentType ? { instrumentType } : {}),
      ...(assetCategory && !existing?.assetCategory ? { assetCategory } : {}),
    };

    if (existing) {
      await this.prisma.instrumentProfile.update({
        where: { symbol: c.symbol },
        data: { ...fields, ...(r.isin && !existing.isin ? { isin: r.isin } : {}) },
      });
    } else {
      const holding = await this.prisma.holding.findFirst({ where: { ticker: c.symbol } });
      await this.prisma.instrumentProfile.create({
        data: {
          symbol: c.symbol,
          company: c.company,
          country: holding?.country || 'Unknown',
          exchange: holding?.exchange || 'Unknown',
          market: marketForSymbol(c.symbol),
          ...(r.isin ? { isin: r.isin } : {}),
          ...fields,
        },
      });
    }

    const { count } = await this.prisma.holding.updateMany({
      where: { ticker: c.symbol },
      data: { sector: r.sector, industry: r.industry },
    });
    return count;
  }
}

/** Yahoo symbols to try for a held ticker, most specific first. */
function yahooCandidates(ticker: string): string[] {
  const emerge = /^(.+)-(SM|ST)\.NS$/.exec(ticker);
  if (emerge) return [ticker, `${emerge[1]}.NS`, `${emerge[1]}.BO`];
  if (ticker.endsWith('.NS')) return [ticker, `${ticker.slice(0, -3)}.BO`];
  return [ticker];
}

function pause(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, PROVIDER_PAUSE_MS));
}
