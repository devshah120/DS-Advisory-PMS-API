import { BadRequestException, ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { Actor } from '../../common/ownership-scope';
import { Market, marketForSymbol } from '../../common/market-scope';
import { IsinResolverService } from '../../holdings/contract-note/isin-resolver.service';
import { isMutualFundSymbol } from '../../common/asset-class';
import { AmfiService } from '../../market/amfi/amfi.service';
import { TaxCategory, defaultTaxCategory } from '../../analytics/calculators/tax-lots';

/**
 * Reference data the tax reports need per SECURITY rather than per client:
 * the ISIN, the name the return should carry, how the instrument is taxed,
 * and the 31-January-2018 fair market value for s.112A grandfathering.
 *
 * WHERE EACH PIECE COMES FROM
 *
 *  • India — NSE's security masters (via IsinResolverService), which pair every
 *    symbol with its ISIN, its name, and for ETFs the underlying class. That
 *    class is what separates a Nifty ETF (s.112A) from a gold or liquid ETF
 *    (not s.112A). InstrumentProfile has no Indian rows, so it cannot do this.
 *  • Mutual funds — AMFI's scheme category (the symbol is already the ISIN).
 *  • US — InstrumentProfile, which carries company and ISIN for the US book.
 *  • Names fall back to the Holding row and finally to the bare ticker; a
 *    sold-out position has no Holding left, which is why the masters come first.
 *
 * FMVs are firm-wide and entered by hand, one per symbol (see the
 * GrandfatheredFmv model for what figure the statute asks for).
 */

export interface InstrumentInfo {
  isin: string | null;
  name: string;
  taxCategory: TaxCategory;
  /**
   * False when the category was inferred from the name because NSE's masters
   * were unreachable or do not list the symbol, or when a fund's SEBI category
   * does not settle how much equity it holds (see categoryForFund).
   */
  classified: boolean;
}

export interface FmvEntry {
  symbol: string;
  fmv: number;
  source: string;
  updatedAt: Date;
}

const DEBT_WORDS = /\b(LIQUID|GILT|G-?SEC|BOND|DEBT|SDL|MONEY MARKET|OVERNIGHT|CPSE BOND|BHARAT BOND)\b|LIQUIDBEES|LIQUIDCASE|GILT|BBETF/i;
const COMMODITY_OR_GLOBAL = /GOLD|SILVER|COMMODIT|NASDAQ|S&P|HANG ?SENG|FANG|GLOBAL|MON100|MAFANG|MASPTOP|MONQ|HNGSNG/i;
const FUND_HINT = /ETF|BEES|\bFUND\b|IETF|CASE$/i;

/** The category of an Indian symbol NSE could not classify, read from its name. */
export function inferIndianCategory(symbol: string, name: string): TaxCategory {
  const text = `${symbol} ${name}`;
  if (!FUND_HINT.test(text)) return 'EQUITY';
  if (DEBT_WORDS.test(text)) return 'SPECIFIED_MF';
  if (COMMODITY_OR_GLOBAL.test(text)) return 'NON_EQUITY';
  return 'EQUITY';
}

/** NSE's ETF underlying class → the tax category. */
export function categoryForEtfUnderlying(underlying: string | null): TaxCategory {
  if (underlying === null || underlying === 'EQUITY') return 'EQUITY';
  if (underlying === 'DEBT') return 'SPECIFIED_MF';
  return 'NON_EQUITY';
}

/**
 * AMFI's scheme category → the tax category, and whether that is certain.
 *
 * A fund is equity-oriented (s.112A) when at least 65% of it is in Indian
 * listed equity, and a specified fund (s.50AA) when more than 65% is in debt.
 * SEBI's category fixes that for most schemes. Where it only fixes a range —
 * balanced advantage, multi asset, retirement, children's, life cycle — the
 * usual treatment is returned with `certain: false`, so the report asks for the
 * scheme document to be checked rather than presenting a guess as fact.
 */
export function categoryForFund(
  category: string,
  name: string,
): { taxCategory: TaxCategory; certain: boolean } {
  const c = category.toLowerCase();
  const sure = (taxCategory: TaxCategory) => ({ taxCategory, certain: true });
  const likely = (taxCategory: TaxCategory) => ({ taxCategory, certain: false });

  // Funds of funds first: their names carry every other word below.
  if (/overseas/.test(c)) return sure('NON_EQUITY');
  if (/fund of funds|\bfof\b/.test(c)) {
    return DEBT_WORDS.test(name) ? likely('SPECIFIED_MF') : likely('NON_EQUITY');
  }
  if (/gold|silver/.test(c)) return sure('NON_EQUITY');

  if (/arbitrage|equity savings|aggressive hybrid/.test(c)) return sure('EQUITY');
  if (/conservative hybrid/.test(c)) return sure('SPECIFIED_MF');
  if (/balanced hybrid/.test(c)) return sure('NON_EQUITY');
  if (/balanced advantage|dynamic asset allocation/.test(c)) return likely('EQUITY');
  if (/multi asset|hybrid/.test(c)) return likely('NON_EQUITY');

  if (/debt|income|gilt|liquid|money market|fixed term/.test(c)) return sure('SPECIFIED_MF');
  if (/index funds/.test(c) && !/equity/.test(c)) {
    if (DEBT_WORDS.test(name)) return sure('SPECIFIED_MF');
    return COMMODITY_OR_GLOBAL.test(name) ? sure('NON_EQUITY') : sure('EQUITY');
  }
  // An index fund on a foreign index sits under AMFI's equity heading but holds no Indian equity.
  if (/index funds/.test(c) && COMMODITY_OR_GLOBAL.test(name)) return sure('NON_EQUITY');
  if (/equity|elss|growth/.test(c)) return sure('EQUITY');
  return likely('EQUITY');
}

const bareTicker = (symbol: string) => symbol.replace(/(-[A-Z]{2})?\.(NS|BO)$/i, '');

@Injectable()
export class TaxReferenceService {
  private readonly logger = new Logger(TaxReferenceService.name);

  constructor(
    private prisma: PrismaService,
    private isins: IsinResolverService,
    private amfi: AmfiService,
  ) {}

  /** ISIN, name and tax category for every symbol, in the client's book. */
  async instruments(market: Market, symbols: string[]): Promise<Map<string, InstrumentInfo>> {
    const unique = [...new Set(symbols.filter(Boolean))];
    const out = new Map<string, InstrumentInfo>();
    if (unique.length === 0) return out;

    const [profiles, holdings] = await Promise.all([
      this.prisma.instrumentProfile.findMany({
        where: { symbol: { in: unique } },
        select: { symbol: true, company: true, isin: true },
      }),
      this.prisma.holding.findMany({
        where: { ticker: { in: unique } },
        select: { ticker: true, company: true },
      }),
    ]);
    const profileBy = new Map(profiles.map((p) => [p.symbol, p]));
    const holdingName = new Map<string, string>();
    for (const h of holdings) if (h.company && !holdingName.has(h.ticker)) holdingName.set(h.ticker, h.company);

    let nse = new Map<string, { isin: string; name: string; etfUnderlying: string | null }>();
    const indian = unique.filter((s) => marketForSymbol(s) === 'INDIA' && !isMutualFundSymbol(s));
    if (indian.length > 0) {
      try {
        nse = await this.isins.describe(indian);
      } catch (error) {
        this.logger.warn(`NSE masters unavailable for tax reference: ${(error as Error).message}`);
      }
    }

    for (const symbol of unique) {
      if (isMutualFundSymbol(symbol)) {
        const scheme = await this.amfi.byIsin(symbol).catch((): null => null);
        const name = scheme?.name ?? holdingName.get(symbol) ?? symbol;
        const { taxCategory, certain } = categoryForFund(scheme?.category ?? '', name);
        out.set(symbol, { isin: symbol, name, taxCategory, classified: certain && !!scheme });
        continue;
      }
      const profile = profileBy.get(symbol);
      const fromNse = nse.get(symbol);
      const name =
        holdingName.get(symbol) || profile?.company || fromNse?.name || bareTicker(symbol);
      const isin = fromNse?.isin ?? profile?.isin ?? null;

      let taxCategory: TaxCategory;
      let classified = true;
      if (market === 'US' || marketForSymbol(symbol) === 'US') {
        taxCategory = defaultTaxCategory('US');
      } else if (fromNse) {
        taxCategory = categoryForEtfUnderlying(fromNse.etfUnderlying);
      } else {
        taxCategory = inferIndianCategory(symbol, name);
        classified = false;
      }

      out.set(symbol, { isin, name, taxCategory, classified });
    }
    return out;
  }

  /** symbol → FMV per share on 31-Jan-2018, for the symbols given. */
  async fmvMap(symbols: string[]): Promise<Map<string, number>> {
    if (symbols.length === 0) return new Map();
    const rows = await this.prisma.grandfatheredFmv.findMany({
      where: { symbol: { in: [...new Set(symbols)] } },
      select: { symbol: true, fmv: true },
    });
    return new Map(rows.map((r) => [r.symbol, r.fmv]));
  }

  async listFmv(): Promise<FmvEntry[]> {
    return this.prisma.grandfatheredFmv.findMany({
      select: { symbol: true, fmv: true, source: true, updatedAt: true },
      orderBy: { symbol: 'asc' },
    });
  }

  /**
   * Sets one symbol's 31-Jan-2018 FMV. A client-portal login may not: the
   * figure changes the tax shown to every client who held the security.
   */
  async setFmv(actor: Actor, symbolRaw: unknown, fmvRaw: unknown): Promise<FmvEntry> {
    this.assertCanEdit(actor);
    const symbol = typeof symbolRaw === 'string' ? symbolRaw.trim().toUpperCase() : '';
    const fmv = typeof fmvRaw === 'number' ? fmvRaw : Number(fmvRaw);
    if (!symbol || marketForSymbol(symbol) !== 'INDIA') {
      throw new BadRequestException('Grandfathering applies to Indian listed symbols (.NS / .BO) only');
    }
    if (!Number.isFinite(fmv) || fmv <= 0) {
      throw new BadRequestException('FMV must be a positive price per share');
    }
    return this.prisma.grandfatheredFmv.upsert({
      where: { symbol },
      create: { symbol, fmv, source: 'manual', updatedBy: actor.id },
      update: { fmv, source: 'manual', updatedBy: actor.id },
      select: { symbol: true, fmv: true, source: true, updatedAt: true },
    });
  }

  async deleteFmv(actor: Actor, symbolRaw: string): Promise<{ deleted: number }> {
    this.assertCanEdit(actor);
    const symbol = symbolRaw.trim().toUpperCase();
    const { count } = await this.prisma.grandfatheredFmv.deleteMany({ where: { symbol } });
    return { deleted: count };
  }

  assertCanEdit(actor: Actor): void {
    if (actor.role === 'VIEWER') throw new ForbiddenException('Reference data is read-only for client logins');
  }
}
