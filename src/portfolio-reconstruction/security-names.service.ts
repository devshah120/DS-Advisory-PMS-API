import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { AmfiService } from '../market/amfi/amfi.service';
import { isMutualFundSymbol } from '../common/asset-class';

/**
 * Adds `name` — what a reader calls the holding — to performance rows.
 *
 * The engines key everything by symbol, so their rows carry "SENORES.NS"
 * and nothing else. A fund gets its AMFI scheme name (its symbol is an ISIN);
 * a stock gets its company name, looked up in the order most likely to spell
 * it the way the book does:
 *
 *   1. Holding.company — what the holdings page already shows for the name.
 *   2. InstrumentProfile.company — US-only, but covers names no client holds.
 *   3. Watchlist.company — catches a sold-out Indian name someone still tracks.
 *
 * Only the company name of a ticker is read, never who holds it, so reading
 * Holding across books leaks nothing about another manager's clients.
 *
 * A name that cannot be found leaves the row as it was: the UI falls back to
 * the ticker. A failed lookup never fails the report.
 */
@Injectable()
export class SecurityNamesService {
  private readonly logger = new Logger(SecurityNamesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly amfi: AmfiService,
  ) {}

  async withNames<T extends object>(
    rows: readonly T[],
    symbolOf: (row: T) => string,
  ): Promise<Array<T & { name?: string }>> {
    const named = await this.amfi.withFundNames(rows, symbolOf);
    const missing = [
      ...new Set(
        named
          .filter((r) => !r.name && !isMutualFundSymbol(symbolOf(r)))
          .map((r) => symbolOf(r))
          .filter(Boolean),
      ),
    ];
    if (!missing.length) return named;

    let names: Map<string, string>;
    try {
      names = await this.companyNames(missing);
    } catch (err) {
      this.logger.warn(`Company-name lookup failed: ${(err as Error).message}`);
      return named;
    }
    return named.map((r) => {
      if (r.name) return r;
      const name = names.get(symbolOf(r));
      return name ? { ...r, name } : r;
    });
  }

  private async companyNames(symbols: string[]): Promise<Map<string, string>> {
    const [holdings, profiles, watchlist] = await Promise.all([
      this.prisma.holding.findMany({
        where: { ticker: { in: symbols } },
        select: { ticker: true, company: true },
      }),
      this.prisma.instrumentProfile.findMany({
        where: { symbol: { in: symbols } },
        select: { symbol: true, company: true },
      }),
      this.prisma.watchlist.findMany({
        where: { ticker: { in: symbols } },
        select: { ticker: true, company: true },
      }),
    ]);

    const out = new Map<string, string>();
    // Earlier sources win: a name is only set once.
    const take = (symbol: string, company: string | null | undefined) => {
      const c = (company ?? '').trim();
      // A company field that just repeats the ticker is no name at all.
      if (!c || out.has(symbol) || c.toUpperCase() === symbol.toUpperCase()) return;
      out.set(symbol, c);
    };
    for (const h of holdings) take(h.ticker, h.company);
    for (const p of profiles) take(p.symbol, p.company);
    for (const w of watchlist) take(w.ticker, w.company);
    return out;
  }
}
