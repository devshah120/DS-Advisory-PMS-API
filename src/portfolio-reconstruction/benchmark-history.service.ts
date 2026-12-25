import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { HistoricalPriceService } from '../historical-price/historical-price.service';
import { benchmarkXirr, capitalStartDate, CashFlow } from '../analytics/calculators/xirr';
import { growthFactor, growthToClose, movedOn } from '../analytics/calculators/growth';
import { DEFAULT_MARKET, MARKETS, Market } from '../common/market-scope';
import { weekdaysBetween } from './equity-curve';

export interface BenchmarkWindowResult {
  code: string;
  name: string;
  /** Annualized. Null when price coverage is missing over the window. */
  xirr: number | null;
  /** The same rate de-annualized to the window — comparable to a client's interim return. */
  interim: number | null;
  reason?: string;
}

/**
 * Generalizes PerformanceService.benchmark() (analytics/services/performance.service.ts)
 * from "since inception" to an arbitrary [from, to] window, using the SAME
 * unit-purchase construction and the SAME benchmarkXirr() solver — so the
 * Historical tab's benchmark figure and the Current tab's Alpha card can
 * never quietly disagree about what "benchmark return" means. Only the flow
 * series differs: the Current tab's is the client's full transaction
 * history; this one is whatever window the caller is asking about (often
 * just two points — opening and closing value — for a calendar window with
 * no cash flows in it).
 *
 * PerformanceService itself is NOT modified — this is a parallel,
 * independent implementation that happens to call the same lower-level
 * calculator (benchmarkXirr), not a wrapper around that service.
 */
@Injectable()
export class BenchmarkHistoryService {
  constructor(
    private prisma: PrismaService,
    private prices: HistoricalPriceService,
  ) {}

  async windowReturn(
    code: string | undefined,
    benchmarkId: string | null,
    flows: CashFlow[],
    asOf: Date,
    market: Market = DEFAULT_MARKET,
  ): Promise<BenchmarkWindowResult | null> {
    const bm = await this.resolveBenchmark(code, benchmarkId, market);
    if (!bm) return null;

    const closes = await Promise.all(flows.map((f) => this.closeOn(bm, f.date)));
    const terminalClose = await this.closeOn(bm, asOf);

    if (closes.some((c) => c === null) || terminalClose === null) {
      return {
        code: bm.code,
        name: bm.name,
        xirr: null,
        interim: null,
        reason: `No price history for ${bm.fxSymbol ? `${bm.symbol} or ${bm.fxSymbol}` : bm.symbol} covering this window.`,
      };
    }

    /**
     * What the same money would be worth in the index, solved the way
     * `measureXirr` solves the portfolio in the two cases an annual rate cannot
     * answer: money that moved on the closing day, and a span too short for the
     * rate to fall inside the solver's bracket. Alpha needs both sides on one
     * method.
     */
    const interior = flows.slice(0, -1);
    const indexGrowth = (solve: typeof growthFactor) => {
      const units = interior.reduce((s, f, i) => s - f.amount / (closes[i] as number), 0);
      const g = solve(interior, units * terminalClose, asOf);
      return g === null ? null : g - 1;
    };

    const result = benchmarkXirr(flows, closes as number[], terminalClose, asOf);
    if (result.status !== 'ok') {
      const interim = indexGrowth(growthFactor);
      return {
        code: bm.code,
        name: bm.name,
        xirr: null,
        interim,
        reason: interim === null ? result.reason : undefined,
      };
    }

    // From the first flow that moves money, not the window's nominal start, so
    // a book funded mid-window is compared against the index over the same
    // invested days the portfolio's own period return uses. See capitalStartDate.
    const start = capitalStartDate(flows) ?? flows[0].date;
    const days = Math.max(1, (asOf.getTime() - start.getTime()) / 86_400_000);
    const sameDay = movedOn(interior, asOf)
      ? indexGrowth((f, terminal, at) => growthToClose(f, terminal, at, flows[0].date))
      : null;
    const interim = sameDay ?? (1 + result.rate) ** (days / 365) - 1;

    return { code: bm.code, name: bm.name, xirr: result.rate, interim };
  }

  /**
   * The dollar value today of `openingValue` notionally invested in the
   * benchmark at `from` — what PerformanceService.benchmark() calls `value`.
   * Used to populate PortfolioValuation.benchmarkValue for a stored
   * snapshot; a single two-point flow (buy at `from`, nothing since) rather
   * than the full windowReturn/XIRR path, since a snapshot row only needs
   * the notional value, not an annualized rate.
   */
  async notionalValue(
    code: string | undefined,
    benchmarkId: string | null,
    openingValue: number,
    from: Date,
    to: Date,
    market: Market = DEFAULT_MARKET,
  ): Promise<number | null> {
    const bm = await this.resolveBenchmark(code, benchmarkId, market);
    if (!bm) return null;

    const openClose = await this.closeOn(bm, from);
    const closeAtTo = await this.closeOn(bm, to);
    if (!openClose || !closeAtTo) return null;

    const units = openingValue / openClose;
    return units * closeAtTo;
  }

  /**
   * The benchmark's level across [from, to] as an on-or-before lookup, with the
   * sessions it traded. For a daily series; `closeOn` answers one date.
   */
  async levelSeries(
    code: string,
    from: Date,
    to: Date,
  ): Promise<{ sessions: string[]; level: (date: Date) => number | null } | null> {
    const bm = await this.resolveBenchmark(code, null);
    if (!bm) return null;

    const symbols = [bm.symbol, ...(bm.fxSymbol ? [bm.fxSymbol] : [])];
    const series = await this.prices.closeSeries(symbols, from, to, weekdaysBetween(from, to));
    const index = series.get(bm.symbol)!;
    const fx = bm.fxSymbol ? series.get(bm.fxSymbol)! : null;

    const level = (date: Date) => {
      const i = index.at(date);
      const x = fx ? fx.at(date) : 1;
      return i && x ? i * x : null;
    };
    return { sessions: index.days, level };
  }

  /**
   * The benchmark's level on `date`, in the client's currency: the index close,
   * times the exchange rate's close on the same date for a converted benchmark
   * (S&P 500 in INR = ^GSPC × USDINR=X). Null if either series has no close.
   *
   * Both legs go through the same on-or-before lookup, so a date that is a
   * holiday on one exchange but not the other uses each series' own last close
   * — what a rupee holding of the index would actually have been worth.
   */
  private async closeOn(
    bm: { symbol: string; fxSymbol: string | null },
    date: Date,
  ): Promise<number | null> {
    const [index, fx] = await Promise.all([
      this.prices.closeOn(bm.symbol, date),
      bm.fxSymbol ? this.prices.closeOn(bm.fxSymbol, date) : Promise.resolve(1),
    ]);
    return index && fx ? index * fx : null;
  }

  /**
   * Same code -> benchmarkId -> default chain as PerformanceService, but the
   * default is resolved WITHIN THE CLIENT'S MARKET.
   *
   * `isDefault` is documented in schema.prisma as scoped per market — each book
   * has its own default (S&P 500 / Nifty 50). The unscoped
   * `findFirst({ isDefault: true })` this replaces ignored that scoping and
   * returned whichever row Mongo happened to hit first, which is the S&P 500 —
   * so every Indian mandate was measured against a US index quoted in dollars,
   * and the alpha beside it was the spread between a rupee portfolio and the
   * S&P. That number is not merely mislabelled, it is meaningless.
   *
   * The market falls back to the seeded default row only if the book has no
   * benchmark seeded at all, which means `npm run seed:market-benchmarks` has
   * not been run — a missing benchmark is reported as such rather than being
   * quietly substituted with the other book's index.
   */
  /** The code the client's stored benchmark (or the book default) resolves to. */
  async resolveCode(benchmarkId: string | null, market: Market): Promise<string | null> {
    const bm = await this.resolveBenchmark(undefined, benchmarkId, market);
    return bm?.code ?? null;
  }

  private async resolveBenchmark(
    code: string | undefined,
    benchmarkId: string | null,
    market: Market = DEFAULT_MARKET,
  ) {
    if (code) return this.prisma.benchmark.findUnique({ where: { code } });
    if (benchmarkId) return this.prisma.benchmark.findUnique({ where: { id: benchmarkId } });

    const scoped = await this.prisma.benchmark.findFirst({
      where: { market, isDefault: true },
    });
    if (scoped) return scoped;

    // Nothing seeded as this book's default — fall back to the market
    // definition's declared benchmark code before giving up, so a partially
    // seeded database still measures against the right index.
    return this.prisma.benchmark.findUnique({
      where: { code: MARKETS[market].defaultBenchmark.code },
    });
  }
}
