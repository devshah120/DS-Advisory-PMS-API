import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { PortfolioHistoryService } from './portfolio-history.service';
import { BenchmarkHistoryService, BenchmarkWindowResult } from './benchmark-history.service';
import { CashFlow } from '../analytics/calculators/xirr';
import { XirrGap, measureXirr } from '../analytics/calculators/measured-xirr';
import { AccountFunding, loadAccountFunding } from './account-funding';
import { AccountingMethod, isBulkImportClient, valuedWindowFlows } from '../analytics/calculators/flows';
import { ResolvedPeriod } from './periods';
import { Market, benchmarksFor } from '../common/market-scope';
import { AssetScope } from '../common/asset-class';
import { scopeLedger, scopePortfolio } from './asset-scope';

/**
 * Widened from the original four-value union to any code `resolvePeriod`
 * understands — which now includes 'INCEPTION' and named quarters like
 * 'Q3-CY26'. Kept as a string alias rather than a closed union because the
 * quarter codes are generated from the calendar, not enumerated.
 */
export type PerformancePeriod = string;

export interface PeriodReturn {
  period: PerformancePeriod;
  /** Human label for the selected window, e.g. "Q2 FY27". */
  label: string;
  from: Date;
  to: Date;
  /** True when `from` was pulled forward to the 30-June-2026 inception. */
  clampedToInception: boolean;
  /** Where the window would have opened without the inception clamp. */
  nominalFrom?: Date;
  /** Days lost to the clamp. Zero when the window is whole. */
  daysClamped: number;
  /** True when the period has not closed yet and `to` is today. */
  openPeriod: boolean;
  /** Calendar length of the measured window, in days. */
  periodDays: number;

  openingValue: number;
  closingValue: number;

  /**
   * Net external money added during the window (deposits − withdrawals).
   *
   * Reported because it is what separates the two return figures below, and a
   * reader who cannot see it cannot tell why they differ.
   */
  netFlows: number;

  /**
   * THE headline: money-weighted return over the window, de-annualized to the
   * window's own length.
   *
   * This is the number the sheet leads with, and it is flow-adjusted — a
   * mid-quarter deposit is treated as capital arriving, not as performance. See
   * the note on `simpleReturnPct` for why that distinction is not academic.
   */
  returnPct: number | null;
  /** The same money-weighted rate, annualized. Null when `xirrGap` says why. */
  annualizedReturnPct: number | null;
  /** Why there is no XIRR p.a.: under 30 days funded, an incomplete ledger, or no solution. */
  xirrGap?: XirrGap | null;
  /** `xirrGap` in words, for the tooltip. */
  xirrNote?: string | null;
  /** The day this account's money first arrived: the one date the 30-day test counts from. */
  fundedOn?: Date | null;
  /** Set when the solver could not find a rate, so the sheet can say why. */
  returnReason?: string;

  /**
   * The naive (closing − opening) / opening figure.
   *
   * Kept, clearly labelled, because it ties to a custody statement and operators
   * ask for it — but it is NOT the headline, because it counts deposits as
   * return. On a book that took a large mid-quarter contribution the two can
   * differ by tens of percent, and the simple figure is the flattering one.
   */
  simpleReturnPct: number | null;

  /** The index over the SAME window, same unit-purchase method. */
  benchmark: BenchmarkWindowResult | null;
  /** Portfolio − benchmark over this window. Both money-weighted, same flows. */
  alpha: number | null;
  /**
   * The same spread on an annualized basis (XIRR p.a. − benchmark XIRR p.a.).
   * The headline alpha for windows of a year or more, where returns are quoted
   * per annum; null when either side is not annualizable.
   */
  annualizedAlpha: number | null;
  /**
   * The benchmark stored on the client (or the book default when none is
   * stored). Differs from `benchmark.code` when the caller asked to compare
   * against another index in the same book — the UI uses it to say which one
   * is the mandate's own and to offer making the comparison the default.
   */
  assignedBenchmarkCode: string | null;
  /** Which sleeve was measured: the whole book, equities only, or funds only. */
  scope: AssetScope;
}

/**
 * Resolves the ONE number the task's Part 5 is built around: the opening
 * portfolio value for a performance period, which must never be assumed to
 * be zero and must never be confused with accounting cost.
 *
 * This is intentionally a separate service from PerformanceService
 * (analytics/services/performance.service.ts), which is NOT modified here.
 * That service already computes XIRR/interim-return/benchmark alpha for the
 * "since inception" window using its own 30-June rebase; this service
 * answers a different question — "what was the portfolio worth at the START
 * of THIS period" — for MTD/QTD/YTD/custom windows, using the baseline +
 * snapshot infrastructure that didn't exist when PerformanceService was
 * written.
 *
 * Accounting-cost fields (Holding.averageCost, realized P&L) are never read
 * or written here — see the module doc comment on why the two concepts are
 * kept apart.
 */
@Injectable()
export class PerformanceBaselineService {
  constructor(
    private prisma: PrismaService,
    private history: PortfolioHistoryService,
    private benchmarkHistory: BenchmarkHistoryService,
  ) {}

  /**
   * PART 5 resolution order:
   *   1. Daily Snapshot at `periodStart`, if one exists.
   *   2. Otherwise, Portfolio Reconstruction as of `periodStart`.
   *
   * PortfolioHistoryService.getPortfolioAsOf already implements exactly this
   * fallback (PART 7) — reused here rather than reimplemented, so "opening
   * value for a return period" and "portfolio as of a historical date" can
   * never disagree about which source they used for the same date.
   *
   * ── SECURITIES ONLY — cash is never measured ──────────────────────────────
   * This returns `holdingsValue`, NOT `portfolioValue`, and the closing side of
   * the window does the same. The idle cash balance is a figure the manager
   * maintains for their own bookkeeping (see CashFlowModal: its three modes all
   * write `Client.cashBalance` directly and never create a ledger row), and it
   * MUST NOT move any reported return in any direction.
   *
   * Including it did exactly that. Cash sat inside both ends of the window, so
   * setting a balance, adding to it or withdrawing from it silently re-priced
   * the opening and closing values of a window whose trades had not changed at
   * all — and because the amount never appears in the flow series (a
   * transactional book has no CASH_DEPOSIT rows, by design), XIRR had no way to
   * recognise it as capital arriving. It was therefore solved as PERFORMANCE:
   * park a lakh of cash and the book reports a gain it did not earn; withdraw
   * it and the book reports a loss it did not suffer.
   *
   * Measuring securities alone makes the guarantee structural rather than
   * conventional — there is no cash term left in the arithmetic to leak. It
   * also matches what the Clients list already does (`deriveMetrics` sets the
   * terminal value to holdings only, "idle cash is excluded from the
   * transactional return"), so the two pages can no longer disagree.
   *
   * The cash balance is still reported everywhere it is genuinely informative —
   * portfolio value, allocation weights, the household total — it simply has no
   * vote on return.
   */
  async openingValue(clientId: string, periodStart: Date, scope: AssetScope = 'ALL'): Promise<number> {
    const portfolio = await this.history.getPortfolioAsOf(clientId, periodStart);
    return scopePortfolio(portfolio, scope).holdingsValue;
  }

  /**
   * Accepts a resolved window (see periods.ts) rather than a bare code, so the
   * inception clamp and the open-quarter clamp are applied in exactly one place
   * and this service never has to re-derive a calendar boundary.
   */
  async periodReturn(
    clientId: string,
    resolved: ResolvedPeriod,
    /**
     * Compare against this benchmark code instead of the client's stored one,
     * for this request only (nothing is saved). Must belong to the client's
     * own book — an INR mandate cannot be measured against a dollar index.
     */
    benchmarkOverride?: string,
    /**
     * Measure one sleeve only: its securities' values and its own flows (see
     * asset-scope.ts). 'ALL' is the whole book, unchanged.
     */
    scope: AssetScope = 'ALL',
    /** Already loaded by a caller measuring several windows of one account. */
    knownFunding?: AccountFunding,
  ): Promise<PeriodReturn> {
    const { from, to } = resolved;

    const [funding, client, openingValue, closingPortfolio] = await Promise.all([
      knownFunding ?? loadAccountFunding(this.prisma, [clientId], scope).then((m) => m.get(clientId)!),
      this.prisma.client.findUnique({ where: { id: clientId } }),
      this.openingValue(clientId, from, scope),
      this.history.getPortfolioAsOf(clientId, to).then((p) => scopePortfolio(p, scope)),
    ]);

    const market = (client?.market ?? 'US') as Market;
    const override = benchmarkOverride?.trim().toUpperCase() || undefined;
    if (override && !benchmarksFor(market).some((b) => b.code === override)) {
      throw new BadRequestException(
        `${override} is not a benchmark in the ${market} book. Choose one of: ${benchmarksFor(market)
          .map((b) => b.code)
          .join(', ')}`,
      );
    }

    const closingValue = closingPortfolio.holdingsValue;
    const simpleReturnPct =
      openingValue > 0 ? (closingValue - openingValue) / openingValue : null;

    /**
     * The cash-flow method is retired product-wide (see PerformanceService,
     * which hardcodes this same override and explains why: a legacy row still
     * stored as CASH_FLOW must not compute differently here than it does on
     * the Clients list). This service previously read `client.accountingMethod`
     * directly, which is the exact split bug that override closes elsewhere —
     * left open here, so this fix must match it.
     */
    const method: AccountingMethod = 'TRANSACTIONAL';
    const flows = await this.windowFlows(clientId, from, to, openingValue, closingValue, method, scope);
    // The client's own book decides the benchmark: an Indian mandate is measured
    // against the Nifty 50, not the S&P 500. Passing market here is what makes
    // the unset-benchmarkId case (every client seeded so far) resolve correctly.
    const [benchmark, assigned] = client
      ? await Promise.all([
          this.benchmarkHistory.windowReturn(override, client.benchmarkId, flows, to, market),
          override
            ? this.benchmarkHistory.resolveCode(client.benchmarkId, market)
            : Promise.resolve(null),
        ])
      : [null, null];
    const assignedBenchmarkCode = override ? assigned : benchmark?.code ?? null;

    /**
     * The money-weighted return over this window — the headline figure.
     *
     * Solved on EXACTLY the flow series the benchmark is priced on (opening
     * value in, real mid-window deposits/withdrawals on their own dates, closing
     * value out). That identity is the point: alpha is only meaningful if both
     * sides saw the same money on the same days, and the previous
     * implementation compared a flow-contaminated portfolio number against a
     * flow-adjusted benchmark — so a client who deposited mid-quarter showed
     * fake alpha proportional to the size of their deposit.
     *
     * XIRR is annualized by construction, so it is de-annualized back onto the
     * window to give the figure that is comparable to the benchmark's interim.
     * The exponent runs from the day capital first arrived: the window's start
     * for a book with an opening value, the first purchase for one funded
     * mid-window (see capitalStartDate).
     *
     * `measureXirr` is the one place that decides whether the annual rate may be
     * shown; the Clients list asks it the same question about the same account.
     */
    const periodDays = Math.max(
      1,
      Math.round((to.getTime() - from.getTime()) / 86_400_000),
    );

    const measured = measureXirr(flows, to, {
      openedOn: from,
      fundedOn: funding.inception?.fundedOn,
      integrity: funding.integrity,
    });
    const returnPct = measured.periodReturn;
    const annualizedReturnPct = measured.annualized;

    const netFlows = flows
      .slice(1, -1)
      .reduce((sum, f) => sum - f.amount, 0);

    return {
      period: resolved.period,
      label: resolved.label,
      from,
      to,
      clampedToInception: resolved.clampedToInception,
      nominalFrom: resolved.nominalFrom,
      daysClamped: resolved.daysClamped,
      openPeriod: resolved.openPeriod,
      periodDays,
      openingValue,
      closingValue,
      netFlows,
      returnPct,
      annualizedReturnPct,
      xirrGap: measured.gap,
      xirrNote: measured.note,
      fundedOn: funding.inception?.fundedOn ?? null,
      returnReason: measured.solverReason ?? (returnPct === null ? measured.note ?? undefined : undefined),
      simpleReturnPct,
      benchmark,
      alpha:
        returnPct !== null && benchmark?.interim != null
          ? returnPct - benchmark.interim
          : null,
      annualizedAlpha:
        annualizedReturnPct !== null && benchmark?.xirr != null
          ? annualizedReturnPct - benchmark.xirr
          : null,
      assignedBenchmarkCode,
      scope,
    };
  }

  /**
   * The flow series for one window: the opening value stands in for "money
   * invested at the start of the window" (negative - money in), the closing
   * value is the terminal flow (positive - money out / still held), and every
   * real flow strictly inside the window sits between them on its own date.
   *
   * Which ledger rows count as "a real flow" is decided by the CLIENT'S
   * ACCOUNTING METHOD, via the shared `valuedWindowFlows` - not by a hardcoded
   * CASH_DEPOSIT/CASH_WITHDRAWAL filter. That filter is correct for a cash-flow
   * book and silently wrong for a transactional one, which has no cash rows at
   * all: the window then saw no flows, XIRR reduced to a two-point series, and
   * the headline "flow-adjusted" return became the naive (close - open) / open
   * figure - reporting freshly deployed capital as though it were gain. See the
   * doc comment on buildWindowFlows for the full account.
   */
  private async windowFlows(
    clientId: string,
    from: Date,
    to: Date,
    openingValue: number,
    closingValue: number,
    method: AccountingMethod,
    scope: AssetScope = 'ALL',
  ): Promise<CashFlow[]> {
    // Fetched from `from` with no upper bound: valuedWindowFlows applies the
    // valuation bounds, which reach past `to` (to the end of its day, or every
    // row when `to` is today).
    const [ledger, isHouseBaseline] = await Promise.all([
      this.prisma.transaction.findMany({
        where: { clientId, date: { gt: from } },
        orderBy: { date: 'asc' },
      }),
      this.isHouseBaseline(clientId),
    ]);
    const interior = valuedWindowFlows(scopeLedger(ledger, scope), method, from, to, undefined, isHouseBaseline);

    return [
      { date: from, amount: -openingValue },
      ...interior,
      { date: to, amount: closingValue },
    ];
  }

  /**
   * Is this client's baseline the shared house baseline — i.e. are their
   * 1-July-2026 BUY rows import artifacts rather than real trades?
   *
   * Public so the per-symbol watchlist engine (ClientPortfolioWatchlistService)
   * classifies the same rows the same way: a 1-July BUY counted as a flow on
   * one screen and as part of the opening position on another reports two
   * different returns for the same holding.
   */
  async isHouseBaseline(clientId: string): Promise<boolean> {
    const baseline = await this.prisma.portfolioBaseline.findUnique({
      where: { clientId },
      select: { baselineDate: true },
    });

    // The import-artifact filter only applies when this client has a STORED
    // baseline on the house date — the same question the reconstruction that
    // built `openingValue` asked of the same row. See isBulkImportClient.
    return isBulkImportClient({ baselineDate: baseline?.baselineDate });
  }

}
