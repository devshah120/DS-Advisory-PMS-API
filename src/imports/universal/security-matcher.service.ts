import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { Market, currencyForMarket, normalizeSymbol } from '../../common/market-scope';
import { isMutualFundSymbol } from '../../common/asset-class';
import { IsinResolverService } from '../../holdings/contract-note/isin-resolver.service';
import { MarketService, QuoteUnavailableError } from '../../market/market.service';
import { MutualFundImportService } from '../mutual-funds/mutual-fund-import.service';
import { ImportRowDto } from './dto/universal-import.dto';
import { bareTicker } from './import-rules';

export type SecurityStatus =
  /** The client, or another client in the file, holds it. */
  | 'HELD'
  /** Found in a security master or priced by the market. */
  | 'KNOWN'
  /** The user typed this symbol in the preview. */
  | 'CONFIRMED'
  /** The price source did not answer. Not a sign that anything is wrong. */
  | 'UNCHECKED'
  /** Has a symbol, but nothing knows it. */
  | 'NEEDS_LOOKUP'
  /** Only a name, which matches nothing, or matches several fund plans. */
  | 'UNRESOLVED';

export interface MatchedSecurity {
  key: string;
  symbol: string | null;
  isin: string | null;
  name: string | null;
  status: SecurityStatus;
  note: string | null;
  /** Set when the market prices it in another currency than the book's. */
  foreignCurrency: string | null;
  alternatives: Array<{ symbol: string; name: string }>;
}

/** Enough for any one client's file. Beyond it rows are marked unchecked, not wrong. */
const MAX_LOOKUPS = 200;
const LOOKUP_CONCURRENCY = 6;

/** What makes two rows the same security, and what a typed symbol is remembered under. */
export const securityKey = (r: Pick<ImportRowDto, 'isin' | 'symbol' | 'amfiCode' | 'name'>): string =>
  r.isin ? `I:${r.isin}` : r.symbol ? `S:${r.symbol}` : r.amfiCode ? `A:${r.amfiCode}` : `N:${(r.name ?? '').toUpperCase()}`;

/**
 * Ties each security in a file to the symbol Orbit360 books it under. ISIN
 * first, ticker text second, name last. A security nothing recognises keeps
 * its row and is marked for the user, never dropped.
 */
@Injectable()
export class SecurityMatcherService {
  private readonly logger = new Logger(SecurityMatcherService.name);

  constructor(
    private prisma: PrismaService,
    private isins: IsinResolverService,
    private market: MarketService,
    private funds: MutualFundImportService,
  ) {}

  async match(
    rows: ImportRowDto[],
    market: Market,
    overrides: Record<string, string>,
    held: Array<{ ticker: string; company: string }>,
  ): Promise<Map<string, MatchedSecurity>> {
    const securities = new Map<string, ImportRowDto>();
    for (const r of rows) if (!securities.has(securityKey(r)) && (r.isin || r.symbol || r.amfiCode || r.name)) securities.set(securityKey(r), r);

    const out = new Map<string, MatchedSecurity>();
    const put = (key: string, m: Partial<MatchedSecurity> & Pick<MatchedSecurity, 'symbol' | 'status'>) =>
      out.set(key, { key, isin: securities.get(key)?.isin ?? null, name: null, note: null, foreignCurrency: null, alternatives: [], ...m });
    const heldByBare = new Map(held.map((h) => [bareTicker(h.ticker), h]));
    const heldByName = new Map(held.map((h) => [h.company.trim().toUpperCase(), h]));

    /* What the user typed */
    for (const [key] of securities) {
      const typed = overrides[key]?.trim().toUpperCase();
      if (typed) put(key, { symbol: normalizeSymbol(typed.slice(0, 32), market), status: 'CONFIRMED' });
    }
    const open = () => [...securities].filter(([k]) => !out.has(k));

    /* ISINs */
    const isins = [...new Set(open().map(([, r]) => r.isin).filter((i): i is string => !!i))];
    const symbolByIsin = new Map<string, string>();
    const nameByIsin = new Map<string, string>();
    if (isins.length) {
      const profiles = await this.prisma.instrumentProfile.findMany({ where: { isin: { in: isins } }, select: { symbol: true, isin: true, company: true } });
      for (const p of profiles) {
        symbolByIsin.set(p.isin!.toUpperCase(), p.symbol);
        if (p.company) nameByIsin.set(p.isin!.toUpperCase(), p.company);
      }
      if (market === 'INDIA') {
        const left = isins.filter((i) => !symbolByIsin.has(i) && i.startsWith('IN'));
        // An INF ISIN is an ETF when NSE lists it and a fund when it does not.
        const inf = left.filter(isMutualFundSymbol);
        const listed = await this.isins.listed(inf);
        for (const i of inf) symbolByIsin.set(i, listed.get(i) ?? i);
        const shares = left.filter((i) => !isMutualFundSymbol(i));
        if (shares.length) for (const [isin, symbol] of await this.isins.resolve(shares)) symbolByIsin.set(isin, symbol);
      }
    }
    for (const [key, r] of open()) {
      const symbol = r.isin ? symbolByIsin.get(r.isin) : undefined;
      if (symbol) put(key, { symbol, status: 'KNOWN', name: nameByIsin.get(r.isin!) ?? r.name ?? null });
    }

    /* Funds named without an ISIN */
    if (market === 'INDIA') {
      for (const [key, r] of open()) {
        if (!r.isFund) continue;
        const match = await this.funds.matchFund({
          isin: r.isin ?? null,
          amfiCode: r.amfiCode ?? null,
          name: r.name ?? r.symbol ?? '',
          units: r.quantity ?? null,
          currentValue: r.ltp && r.quantity ? r.ltp * r.quantity : null,
          date: r.date ?? null,
        });
        const sure = !!match.isin && match.resolution !== 'ambiguous';
        put(key, {
          symbol: sure ? match.isin : null,
          status: sure ? 'KNOWN' : 'UNRESOLVED',
          name: match.resolvedName ?? r.name ?? null,
          note: sure ? match.notes[0] ?? null : match.isin ? 'The file does not say which plan or option. Choose one.' : 'No AMFI scheme matches this name closely enough.',
          alternatives: match.alternatives.slice(0, 6).map((a) => ({ symbol: a.isin, name: a.name })),
        });
      }
    }

    /* Tickers */
    const bse = open().flatMap(([, r]) => (/^\d{6}(\.BO)?$/.test(r.symbol ?? '') ? [r.symbol!.slice(0, 6)] : []));
    const byScrip = new Map(
      market === 'INDIA' && bse.length
        ? (await this.prisma.bseScripCode.findMany({ where: { scripCode: { in: bse } }, select: { scripCode: true, ticker: true } })).map((s) => [s.scripCode, s.ticker] as const)
        : [],
    );
    for (const [key, r] of open()) {
      const heldHit = (r.symbol && heldByBare.get(bareTicker(r.symbol))) || (r.name && heldByName.get(r.name.trim().toUpperCase())) || null;
      if (heldHit) {
        put(key, { symbol: heldHit.ticker, status: 'HELD', name: heldHit.company });
        continue;
      }
      if (!r.symbol) {
        put(key, { symbol: null, status: 'UNRESOLVED', name: r.name ?? null, note: 'Only a name. Enter its symbol.' });
        continue;
      }
      const scrip = byScrip.get(r.symbol.slice(0, 6));
      put(key, { symbol: scrip ?? normalizeSymbol(r.symbol, market), status: 'NEEDS_LOOKUP', name: r.name ?? null });
    }

    /* Which of those symbols are real */
    const check = [...out.values()].filter((m) => m.symbol && (m.status === 'NEEDS_LOOKUP' || m.status === 'CONFIRMED') && !isMutualFundSymbol(m.symbol));
    const symbols = [...new Set(check.map((m) => m.symbol!))];
    const profiles = symbols.length
      ? await this.prisma.instrumentProfile.findMany({ where: { symbol: { in: symbols } }, select: { symbol: true, company: true, currency: true } })
      : [];
    const known = new Map(profiles.map((p) => [p.symbol, { symbol: p.symbol, name: p.company }]));
    if (market === 'INDIA' && symbols.length) {
      // Emerge shares are stored with their series, which many files leave out.
      const variants = symbols.flatMap((s) => (s.endsWith('.NS') ? [s, s.replace('.NS', '-SM.NS'), s.replace('.NS', '-ST.NS')] : [s]));
      const listed = await this.isins.describe(variants);
      for (const s of symbols) {
        const hit = [s, s.replace('.NS', '-SM.NS'), s.replace('.NS', '-ST.NS')].find((v) => listed.has(v));
        if (hit && !known.has(s)) known.set(s, { symbol: hit, name: listed.get(hit)!.name });
      }
    }
    const settle = (m: MatchedSecurity, symbol: string, name: string | null, status: SecurityStatus = 'KNOWN') => {
      m.symbol = symbol;
      m.name = name || m.name;
      if (m.status !== 'CONFIRMED') m.status = status;
    };
    const unknown: string[] = [];
    for (const s of symbols) {
      const hit = known.get(s);
      if (hit) check.filter((m) => m.symbol === s).forEach((m) => settle(m, hit.symbol, hit.name));
      else unknown.push(s);
    }
    if (unknown.length > MAX_LOOKUPS) this.logger.warn(`Import preview: pricing ${MAX_LOOKUPS} of ${unknown.length} unknown symbols`);

    const book = currencyForMarket(market);
    let next = 0;
    const worker = async () => {
      while (next < unknown.length) {
        const n = next++;
        const symbol = unknown[n];
        const lines = check.filter((m) => m.symbol === symbol);
        if (n >= MAX_LOOKUPS) {
          lines.forEach((m) => settle(m, symbol, null, 'UNCHECKED'));
          continue;
        }
        try {
          const hit = await this.market.lookup(symbol, market);
          lines.forEach((m) => {
            settle(m, symbol, hit.company);
            if (hit.currency && hit.currency !== book) m.foreignCurrency = hit.currency;
          });
        } catch (error) {
          if (error instanceof QuoteUnavailableError) lines.forEach((m) => settle(m, symbol, null, 'UNCHECKED'));
          else lines.forEach((m) => (m.note = m.status === 'CONFIRMED' ? 'No price source knows this symbol. It will be valued at cost.' : `No price source knows ${symbol}. Check the symbol.`));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(LOOKUP_CONCURRENCY, unknown.length) }, worker));

    // A file with codes only still shows companies: the preview leads with the name.
    const nameless = [...out.values()].filter((m) => m.symbol && !m.name);
    if (market === 'INDIA' && nameless.length) {
      const listed = await this.isins.describe([...new Set(nameless.map((m) => m.symbol!))]);
      for (const m of nameless) m.name = listed.get(m.symbol!)?.name ?? null;
    }
    return out;
  }
}
