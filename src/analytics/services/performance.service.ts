import { bookCurrencyOf } from '../../common/trade-currency';
import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { SnapshotService } from './snapshot.service';
import { HistoricalPriceService } from '../../historical-price/historical-price.service';
import { allocationBy } from '../calculators/weights';
import { benchmarkXirr, xirr, CashFlow } from '../calculators/xirr';
import { DEFAULT_MARKET, MARKETS, Market } from '../../common/market-scope';
import { replayLots, totalRealizedGain } from '../calculators/tax-lots';
import { Actor, assertCanAccessClient } from '../../common/ownership-scope';
import {
  AccountingMethod,
  buildFlows,
  demergedJun30Basis,
  FlowOptions,
  isBulkImportClient,
  isPreBaseline,
  jun30Quantities,
  JUN30_REBASE_DATE,
  rebaseLedgerToJun30,
  totalContributed,
  totalWithdrawn,
} from '../calculators/flows';
import {
  absoluteReturn,
  annualizedReturn,
  cashDrag,
  cashIsExplained,
  derivedCash,
  flowTotals,
  investedCapital,
  LedgerRow,
  performers,
  portfolioTurnover,
  realizedProceeds,
} from '../calculators/kpis';

export interface BenchmarkResult {
  code: string;
  name: string;
  /** Annualized. Null when the index has no price coverage over the flow dates. */
  xirr: number | null;
  /** The same rate over the holding period — comparable to the portfolio's interim. */
  interim: number | null;
  /** Index units the flows notionally bought. Ties the figure back to the workbook. */
  units: number | null;
  value: number | null;
  reason?: string;
}

/**
 * The Performance sheet: two methodologies, one engine.
 *
 * The ONLY thing that differs between a transactional client and a cash-flow
 * client is which ledger rows become cash flows, and what the terminal value is:
 *
 *   TRANSACTIONAL — every BUY is money in, every SELL is money out (optionally
 *                   plus dividends and minus fees). Terminal value is the market
 *                   value of what is still held. Idle cash is IGNORED entirely:
 *                   the question being answered is "how did the capital I
 *                   deployed into positions perform", and un-deployed cash is not
 *                   part of that question.
 *
 *   CASH_FLOW     — only the money the client actually handed over or took back.
 *                   Trades are internal reshuffling and are not flows. Terminal
 *                   value is holdings PLUS cash, because cash the client gave us
 *                   and we failed to invest is still their money and still counts
 *                   against the return we report to them.
 *
 * Everything downstream of the flow series — the solver, the de-annualization,
 * the benchmark's unit-purchase construction — is identical for both, and
 * deliberately so: the two methods have to remain comparable against the same
 * benchmark, or the Alpha figures are not comparable to each other.
 *
 * That difference in terminal value is also why the two methods legitimately
 * disagree, and why the sheet says which one it used. A client with a large idle
 * cash balance will see a HIGHER transactional XIRR (cash is excluded, so it
 * cannot dilute) and a LOWER cash-flow XIRR (cash is included, and earned
 * nothing). Neither is wrong; they answer different questions. Cash Drag is the
 * number that quantifies the gap between them.
 */
@Injectable()
export class PerformanceService {
  constructor(
    private prisma: PrismaService,
    private snapshots: SnapshotService,
    private prices: HistoricalPriceService,
  ) {}

  async forClient(
    clientId: string,
    benchmarkCode?: string,
    asOfOverride?: Date,
    actor?: Actor,
  ) {
    const client = await this.prisma.client.findUnique({ where: { id: clientId } });
    // Not-yours and absent both surface as the same NotFound below.
    if (actor) assertCanAccessClient(actor, client);
    if (!client) throw new NotFoundException(`Client ${clientId} not found`);

    const snap = await this.snapshots.forClient(clientId, actor);
    const asOf = asOfOverride ?? new Date();

    /**
     * The cash-flow method has been retired from the product: every client's
     * reported return is transactional (see ClientsService, which forces
     * TRANSACTIONAL on every write, and the schema note on Client.accountingMethod).
     *
     * ClientsService and the Clients-list `deriveMetrics` already do this, but this
     * service still read `client.accountingMethod` — so a legacy row left as
     * CASH_FLOW in the database kept computing the old way HERE, on the Performance
     * page, while the Clients list showed the transactional figure for the same
     * client. That split is the bug this line closes: we ignore whatever is stored
     * and treat the client as transactional, matching everywhere else. Idle cash is
     * therefore excluded from the return (terminal value = holdings only) and is
     * reported separately as a balance/weight for deployment, never as a flow.
     *
     * The stored value and the CASH_FLOW enum member are kept only so legacy rows
     * still deserialize; a one-off script normalizes them (see
     * src/analytics/scripts/normalize-accounting-method.ts).
     *
     * `method` keeps the wide `AccountingMethod` type on purpose: the CASH_FLOW
     * branches below are unreachable now but documented and intact, and widening
     * here keeps them valid rather than forcing their deletion. `_storedMethod` is
     * read only to be deliberately ignored — a reader sees the override, not a
     * silent drop.
     */
    const _storedMethod = client.accountingMethod as AccountingMethod;
    void _storedMethod;
    const method: AccountingMethod = 'TRANSACTIONAL' as AccountingMethod;

    const flowOptions: FlowOptions = {
      includeDividends: client.includeDividends ?? true,
      includeFees: client.includeFees ?? true,
    };

    const ledger: LedgerRow[] = await this.prisma.transaction.findMany({
      where: { clientId, date: { lte: asOf } },
      orderBy: { date: 'asc' },
    });

    /**
     * 30-June-2026 cost rebasing — the fix for the exploded XIRR.
     *
     * The transactions were bulk-imported with every BUY stamped 2026-07-01, even
     * though the positions were actually accumulated over 2–3 prior years for which
     * we have no trade history. XIRR annualizes, so a real multi-year gain measured
     * over a ~3-week window blew up into thousands or millions of percent (the
     * +15,611,770% on the Clients list was this, not a math error).
     *
     * We have no true purchase dates or prices, so we adopt a defensible synthetic
     * basis: value each position held on 30-June-2026 at that day's close and
     * treat that as a single purchase on 2026-06-30. The XIRR then measures only
     * the period since 30 June instead of years of unrecorded history.
     *
     * The rebase applies to EVERY client, including one whose ledger reaches
     * further back (a mandate that began 16-Dec-2025): the house reports every
     * book from the same 30-June base, so their pre-July trades are rolled up
     * into the opening position rather than reported. See JUN30_REBASE_DATE.
     *
     * This is a CALCULATION-ONLY rebasing: the stored ledger is untouched. Every
     * pre-baseline row is dropped from the *flow series* here and replaced by the
     * synthetic 30-June basis; rows since then remain real events. A position
     * without a 30-June close falls back to its pre-baseline average cost.
     *
     * Whether the 1-July rows are import artifacts is decided by the stored
     * baseline, exactly as it is for the reconstruction (see
     * isBulkImportClient).
     */
    const baseline = await this.prisma.portfolioBaseline.findUnique({
      where: { clientId },
      select: { baselineDate: true },
    });
    const bulkImport = isBulkImportClient({ baselineDate: baseline?.baselineDate });

    const ledgerForFlows =
      method === 'TRANSACTIONAL'
        ? await this.rebaseToJun30(snap, ledger, bulkImport, bookCurrencyOf(client))
        : ledger;

    /**
     * Rebase the COST BASIS too — not just the flow series.
     *
     * This closes a real inconsistency on the sheet. The flows above were rebased
     * onto 30-June, so `investedCapital` reported the 30-June basis ($111,357.95
     * on Ketan Gohil). But `unrealizedGain` was still derived from
     * `Holding.costBasisTotal` — the ORIGINAL accumulated cost from the years of
     * untracked history that predate the import ($109,846.07 for the same
     * client). The card therefore showed two different cost bases side by side,
     * and "Unrealized gain +$6,302.74" answered a question ("gain since the
     * client first bought these, whenever that was") that the rest of the sheet
     * had explicitly stopped asking.
     *
     * Since inception is defined as 30-June-2026, every gain on this sheet must
     * measure from the 30-June value of the position. Same basis, same date, one
     * arithmetic identity:
     *
     *     unrealizedGain = marketValue − jun30Basis
     *     totalGain      = unrealizedGain + realizedGain + dividends − fees
     *
     * Positions opened AFTER 30-June have no 30-June close and keep their real
     * purchase cost, which is correct: for those, the purchase IS the inception.
     */
    const positionsForGains =
      method === 'TRANSACTIONAL'
        ? await this.rebasePositionCosts(snap, ledger, bulkImport, bookCurrencyOf(client))
        : snap.positions;

    // ── Values ────────────────────────────────────────────────────────────────
    // Holdings are always DERIVED (quantity × price). The stored
    // Holding.marketValue / Client.portfolioValue columns are a display cache for
    // the CRUD UI and are known to drift — the live client "Dev" carried
    // portfolioValue = 0 against $40,702 of holdings.
    const holdingsValue = snap.positions.reduce((s, p) => s + p.marketValue, 0);

    /**
     * Cash.
     *
     * TRANSACTIONAL clients never carry cash flows in the Excel/ledger sense —
     * idle cash is excluded from the method entirely (see the terminal-value
     * comment below), so there is nothing to reconcile against the ledger. We
     * take client.cashBalance as-is, whatever it is: it is the maintained
     * buying-power balance, not something the ledger is expected to explain.
     *
     * CASH_FLOW clients are different: cash IS part of the terminal value for
     * them, so a ledger that doesn't account for the maintained balance is a
     * real data gap worth surfacing (see `cashIsExplained` below and the
     * `insufficient` branch it feeds).
     *
     *   derived  = what the RECORDED FLOWS leave behind
     *   stored   = the buying power actually maintained
     *
     * For CASH_FLOW we prefer the stored balance when the ledger cannot fully
     * account for the book, and derive only when it can. The `cashSource` field
     * on the response says which was used — a cash figure without its
     * provenance is not something an operator can act on.
     */
    const ledgerExplainsBook = cashIsExplained(ledger, holdingsValue);
    const ledgerCash = derivedCash(ledger);

    const cashSource: 'ledger' | 'stored' =
      method === 'TRANSACTIONAL'
        ? 'stored'
        : ledgerExplainsBook && Math.abs(client.cashBalance - ledgerCash) <= 0.01
          ? 'ledger'
          : 'stored';

    const cash = cashSource === 'ledger' ? ledgerCash : client.cashBalance;
    const portfolioValue = holdingsValue + cash;

    /**
     * The terminal cash flow — and the one line where the two methods truly part.
     *
     * Transactional ignores idle cash (§Method 1: "Ignore idle cash"), because
     * cash was never deployed and the method measures deployed capital.
     * Cash-flow includes it (§Method 2: "Final cashflow = Holdings Value + Cash
     * Balance"), because it is the client's money either way.
     */
    const terminalValue = method === 'TRANSACTIONAL' ? holdingsValue : portfolioValue;

    // Flows are built from the 30-June-rebased ledger (transactional only); every
    // other consumer below keeps the real `ledger` so realized gains, dividends and
    // deposits still reflect what actually happened.
    const built = buildFlows(ledgerForFlows, method, terminalValue, asOf, flowOptions);

    // The cross-sectional KPIs do not depend on XIRR solving, so they are worth
    // returning even when it cannot. A client with holdings but no recorded
    // deposits still has a sector allocation and a best performer, and showing
    // an empty page because one number is unavailable helps nobody.
    const base = this.crossSectional(
      { ...snap, positions: positionsForGains },
      ledger,
      holdingsValue,
      cash,
      portfolioValue,
      client.market as Market,
    );

    /**
     * Refuse to publish an XIRR that is KNOWN to be wrong.
     *
     * This is stronger than the `meta.warnings` note, and deliberately so. When
     * the ledger records deposits but not the purchases they funded, the
     * cash-flow method's terminal value (holdings + cash) double-counts: the
     * money appears once as stock and again as cash. On the live "Orbit360 Global
     * Fund" that yields +497% annualized against a true +12%.
     *
     * A warning printed beside a 497% return does not work. The number is the
     * loudest thing on the page and it is the thing people screenshot. If the
     * engine can prove a figure is corrupt, the figure does not ship — the
     * unblocking action ships instead.
     *
     * The TRANSACTIONAL method is immune: it takes holdings as the terminal value
     * and never touches cash, so an unrecorded buy cannot double-count. But it
     * has no BUY rows to build flows from either, so it fails earlier and more
     * honestly, at `buildFlows`.
     */
    if (!ledgerExplainsBook && method === 'CASH_FLOW') {
      return {
        data: {
          status: 'insufficient' as const,
          accountingMethod: method,
          reason:
            `This client holds ${snap.positions.length} positions worth ` +
            `${holdingsValue.toFixed(2)}, but the ledger records no purchases — only ` +
            `deposits. The cashflow method values the portfolio as holdings plus cash, ` +
            `so without the buy transactions the deposited money is counted twice (once ` +
            `as stock, once as cash) and the XIRR is meaningless. Import this client's ` +
            `BUY transactions and the return will compute correctly.`,
          ...base,
        },
        meta: this.meta(asOf, method, flowOptions, cash, ledgerCash, 'stored'),
      };
    }

    if (built.status === 'insufficient') {
      return {
        data: {
          status: 'insufficient' as const,
          accountingMethod: method,
          reason: built.reason,
          ...base,
        },
        meta: this.meta(asOf, method, flowOptions, cash, ledgerCash, cashSource),
      };
    }

    const withTerminal = built.flows;
    const flows = withTerminal.slice(0, -1); // client-visible history, sans terminal

    const portfolioXirr = xirr(withTerminal);

    const firstDate = flows[0].date;
    const days = Math.max(1, (asOf.getTime() - firstDate.getTime()) / 86_400_000);

    /**
     * De-annualization — the workbook's "Interim Return".
     *
     *     interim = (1 + xirr) ^ (days / 365) − 1
     *
     * NOT gain/invested, which gives a different number (1.62% vs 1.85% on the
     * workbook's own flows). It matters because the benchmark figure is computed
     * the same way over the same window, so the two are like-for-like. A
     * gain/invested ratio would not be comparable to a unit-purchase benchmark.
     */
    const deannualize = (rate: number) => (1 + rate) ** (days / 365) - 1;

    const invested = investedCapital(withTerminal);
    const proceeds = realizedProceeds(withTerminal, asOf);

    const contributed = totalContributed(withTerminal);
    const withdrawn = totalWithdrawn(withTerminal);

    /**
     * Total gain, from the flow series: everything that came out, plus what is
     * still in, minus everything that went in.
     *
     * Now that the cost basis is rebased onto 30-June (see `positionsForGains`),
     * this agrees with the position-level identity by construction rather than by
     * luck, because both sides are anchored on the same 30-June basis:
     *
     *     totalGain  ==  unrealizedGain + realizedGain + dividends − fees
     *
     * `reconciliation` below reports both sides and their residual, so a future
     * change that breaks the identity shows up as a number on the sheet instead
     * of as two cards that quietly disagree — which is exactly how the original
     * defect survived: nothing ever compared them.
     */
    const totalGain = terminalValue + withdrawn - contributed;

    const absolute = absoluteReturn(totalGain, invested);

    const pXirr = portfolioXirr.status === 'ok' ? portfolioXirr.rate : null;
    const pInterim = pXirr !== null ? deannualize(pXirr) : null;

    const benchmark = await this.benchmark(
      benchmarkCode,
      client.benchmarkId,
      flows,
      asOf,
      deannualize,
      client.market as Market,
    );

    return {
      data: {
        status: 'ok' as const,
        accountingMethod: method,

        // ── Capital ───────────────────────────────────────────────────────────
        investedCapital: invested,
        realizedProceeds: proceeds,
        unrealizedValue: holdingsValue,
        totalContributed: contributed,
        totalWithdrawn: withdrawn,

        // ── Gains ─────────────────────────────────────────────────────────────
        totalGain,
        absoluteReturn: absolute,
        annualizedReturn: absolute !== null ? annualizedReturn(absolute, days) : null,

        // ── XIRR ──────────────────────────────────────────────────────────────
        // The headline for whichever method this client is on. `xirr` is
        // annualized; `interimReturn` is the same rate over the actual holding
        // period, and it is the one that is comparable to the benchmark below.
        xirr: pXirr,
        interimReturn: pInterim,
        xirrReason:
          portfolioXirr.status === 'no-solution' ? portfolioXirr.reason : undefined,

        benchmark,

        /**
         * Alpha, on BOTH bases, because the brief asks for one and the workbook
         * reconciles against the other, and they are different numbers.
         *
         *   alpha         = Portfolio XIRR − Benchmark XIRR   (annualized; the brief)
         *   alphaInterim  = the same, de-annualized to the holding period (the workbook)
         *
         * On a young account the annualized spread is the more dramatic of the
         * two — annualizing magnifies a small interim gap — so reporting only
         * that one overstates the manager's edge. Reporting only the interim one
         * understates it against a full-year mandate. Both are labelled.
         */
        alpha: pXirr !== null && benchmark?.xirr != null ? pXirr - benchmark.xirr : null,
        alphaInterim:
          pInterim !== null && benchmark?.interim != null
            ? pInterim - benchmark.interim
            : null,

        // ── Everything else on the sheet ──────────────────────────────────────
        ...base,

        // Cash drag needs the portfolio return, so unlike the rest of `base` it
        // cannot be computed before the XIRR is solved.
        cashDrag: pInterim !== null ? cashDrag(cash, portfolioValue, pInterim) : null,

        /**
         * The sheet checking its own arithmetic.
         *
         * `totalGain` comes from the FLOW series; `fromPositions` comes from the
         * POSITION-level gains. Anchored on the same 30-June basis they must be
         * equal, so `residual` is the sheet's own proof that they are. It is a
         * reported number rather than a silent assertion because the failure this
         * guards against is not a crash — it is two plausible figures disagreeing,
         * which is what shipped before and what nothing was checking.
         */
        reconciliation: (() => {
          const fromPositions =
            base.unrealizedGain + base.realizedGain + base.dividendIncome - base.fees;
          const residual = totalGain - fromPositions;
          return {
            totalGainFromFlows: totalGain,
            totalGainFromPositions: fromPositions,
            residual,
            /** Tolerance is float noise, not a judgement call — cents, not dollars. */
            balanced: Math.abs(residual) < 0.01,
          };
        })(),

        periodDays: Math.round(days),
        inceptionDate: firstDate,
        flows: flows.map((f) => ({ date: f.date, amount: f.amount })),
      },
      meta: this.meta(asOf, method, flowOptions, cash, ledgerCash, cashSource),
    };
  }

  /**
   * The KPIs that need no XIRR: they are properties of the book and the ledger,
   * not of the solver. Kept separate so they survive an unsolvable series.
   */
  private crossSectional(
    snap: Awaited<ReturnType<SnapshotService['forClient']>>,
    ledger: LedgerRow[],
    holdingsValue: number,
    cash: number,
    portfolioValue: number,
    market: Market,
  ) {
    const totals = flowTotals(ledger);

    /**
     * Realized gain is FIFO, from the same lot engine the capital-gains
     * statement uses — not the average-cost figure this line used to carry.
     *
     * Average cost is not an available election for listed equity in either
     * book (see the header of tax-lots.ts), so a headline that used it could
     * never tie to the statement the client files. Sharing one replay is what
     * keeps the Performance sheet and the tax report from disagreeing, which is
     * the drift this codebase repeatedly warns about.
     *
     * This is the whole ledger, not one fiscal year: the KPI is since-inception
     * realized gain, matching the since-inception XIRR beside it.
     */
    const realized = totalRealizedGain(replayLots(ledger, { market }).gains);

    // Unrealized is derived from the snapshot (quantity × price − cost), never
    // from the stored Holding.unrealizedPnL.
    const unrealized = snap.positions.reduce((s, p) => s + p.unrealizedPnl, 0);

    const perf = performers(snap);

    /**
     * Turnover's denominator is the average of beginning and ending value.
     * "Beginning" here is inception, so on a young account this is really
     * (0 + today) / 2 — which understates the denominator and overstates
     * turnover. It is flagged in `meta.warnings` rather than silently shipped,
     * because a 180% turnover figure on a three-month-old account is an artifact
     * of the window, not a description of the trading.
     */
    const beginningValue = totals.netDeposits > 0 ? totals.netDeposits : holdingsValue;

    const ranked = [...snap.positions].sort((a, b) => b.marketValue - a.marketValue);

    return {
      portfolioValue,
      holdingsValue,
      cashBalance: cash,
      cashWeight: portfolioValue > 0 ? cash / portfolioValue : 0,

      netDeposits: totals.netDeposits,
      netWithdrawals: totals.netWithdrawals,
      netContribution: totals.netContribution,

      realizedGain: realized,
      unrealizedGain: unrealized,
      dividendIncome: totals.dividendIncome,
      fees: totals.fees,

      portfolioTurnover: portfolioTurnover(ledger, beginningValue, portfolioValue),

      bestPerformer: perf.best,
      worstPerformer: perf.worst,

      topHoldings: ranked.slice(0, 10).map((p) => ({
        ticker: p.ticker,
        company: p.company,
        marketValue: p.marketValue,
        weight: portfolioValue > 0 ? p.marketValue / portfolioValue : 0,
        unrealizedPnl: p.unrealizedPnl,
        returnPct: p.costBasisTotal > 0 ? p.unrealizedPnl / p.costBasisTotal : null,
      })),

      // TOTAL_ASSETS denominator: cash is a real allocation line, not a residual.
      // On this book it is ~21% — larger than any single position.
      sectorAllocation: allocationBy(snap, 'sector'),
    };
  }

  /**
   * Benchmark by the UNIT-PURCHASE method — the workbook's construction, and the
   * one the brief specifies for both methodologies.
   *
   * Each client cash flow notionally buys units of the index at that day's close;
   * a withdrawal redeems them. The remaining units are valued on the valuation
   * date. This answers the question the client actually asks — "what if this same
   * money, on these same dates, had gone into the S&P instead?" — and it
   * correctly neutralizes flow timing, which a point-to-point index return does
   * not: that would credit the benchmark for money not yet invested.
   *
   * Both methodologies get the same treatment here, and that is the design. Under
   * TRANSACTIONAL, "every BUY buys benchmark units" (brief §Transactional
   * Benchmark). Under CASH_FLOW, "whenever the client deposits, buy benchmark
   * units" (§Cashflow Benchmark). Those are the same sentence applied to the
   * respective flow series — so there is one function, fed whichever series the
   * client's method produced, rather than two implementations that could drift
   * apart and would then make the two methods' Alphas incomparable.
   */
  private async benchmark(
    code: string | undefined,
    benchmarkId: string | null,
    flows: CashFlow[],
    asOf: Date,
    deannualize: (r: number) => number,
    market: Market = DEFAULT_MARKET,
  ): Promise<BenchmarkResult | null> {
    const bm = await this.resolveBenchmark(code, benchmarkId, market);
    if (!bm) return null;

    const closes = await this.benchmarkCloses(bm, flows.map((f) => f.date));
    const terminal = await this.benchmarkLatest(bm);
    const series = bm.fxSymbol ? `${bm.symbol} or ${bm.fxSymbol}` : bm.symbol;

    if (closes.some((c) => c === null) || terminal === null) {
      return {
        code: bm.code,
        name: bm.name,
        xirr: null,
        interim: null,
        units: null,
        value: null,
        reason: `No price history for ${series} covering the flow dates. Load the index series before comparing against it.`,
      };
    }

    const terminalClose = terminal.adjClose;

    /**
     * Refuse to value the benchmark on a bar that predates the last flow.
     *
     * This is the guard for the bug that made this panel read +0.00%. The index
     * series had been loaded from the workbook and stopped at 2026-06-25, while
     * the flows are rebased onto a synthetic 2026-06-30 BUY. `closesOn` fell back
     * to the last prior bar (06-25) and `latestBar` returned the newest bar in
     * the table — the SAME 06-25 bar. The benchmark therefore bought units and
     * valued them at one identical price, returning exactly the capital invested:
     * 0.00% XIRR, 0.00% interim.
     *
     * That is far worse than an error, because Alpha = Portfolio XIRR − Benchmark
     * XIRR then silently degenerates into just the portfolio return wearing
     * Alpha's label. It looked like a confident +10.79% of outperformance; the
     * index had actually fallen over the window, so even the SIGN of the
     * conclusion was unreliable.
     *
     * A stale series is a data-freshness problem, so say so and report null
     * rather than emitting a number that cannot be true. Fix by running
     * `npm run backfill:benchmark-bars`.
     */
    const lastFlowDate = flows.reduce(
      (max, f) => (f.date > max ? f.date : max),
      flows[0]?.date ?? asOf,
    );

    if (terminal.date < lastFlowDate) {
      const iso = (d: Date) => d.toISOString().slice(0, 10);
      return {
        code: bm.code,
        name: bm.name,
        xirr: null,
        interim: null,
        units: null,
        value: null,
        reason:
          `${series} price history ends ${iso(terminal.date)}, before the last cash flow on ` +
          `${iso(lastFlowDate)}. Valuing the benchmark on a stale bar would report a 0% return and ` +
          `turn Alpha into the portfolio return. Run \`npm run backfill:benchmark-bars\` to refresh the index series.`,
      };
    }

    const result = benchmarkXirr(flows, closes as number[], terminalClose, asOf);

    // Reported so the sheet can show its work: this is the units column of the
    // workbook, and being able to tie back to it is what makes the number
    // auditable rather than merely plausible.
    const units = flows.reduce(
      (s, f, i) => s + -f.amount / (closes[i] as number),
      0,
    );

    return result.status === 'ok'
      ? {
          code: bm.code,
          name: bm.name,
          xirr: result.rate,
          interim: deannualize(result.rate),
          units,
          value: units * terminalClose,
        }
      : {
          code: bm.code,
          name: bm.name,
          xirr: null,
          interim: null,
          units,
          value: units * terminalClose,
          reason: result.reason,
        };
  }

  private meta(
    asOf: Date,
    method: AccountingMethod,
    opts: FlowOptions,
    cashUsed: number,
    ledgerCash: number,
    cashSource: 'ledger' | 'stored',
  ) {
    const warnings: string[] = [];
    const fmt = (n: number) =>
      n.toLocaleString('en-US', { style: 'currency', currency: 'USD' });

    /**
     * When the maintained balance and the ledger residue differ, say so — but
     * describe it, do not accuse.
     *
     * The earlier version of this called the gap a miscoded transaction. On this
     * book that was simply wrong: the $51,800 is a real buying-power balance the
     * manager maintains, and the ledger's $44.88 is just the change left over
     * from contributions that were spent on stock. Neither is a data-entry error.
     *
     * What the reader actually needs to know is that the flow series does not
     * account for the whole cash position — which matters, because that
     * unaccounted cash is precisely what generates the cash drag on this client.
     *
     * TRANSACTIONAL clients never derive cash from the ledger in the first
     * place (see the cash comment in `forClient`), so there is nothing to
     * reconcile and nothing to warn about — only CASH_FLOW clients see this.
     */
    if (method === 'CASH_FLOW' && cashSource === 'stored') {
      const unaccounted = cashUsed - ledgerCash;

      if (Math.abs(unaccounted) > 0.01) {
        warnings.push(
          `Cash is taken from the maintained balance (${fmt(cashUsed)}), not derived from the ` +
            `ledger. The recorded flows account for only ${fmt(ledgerCash)} of it — the other ` +
            `${fmt(unaccounted)} predates the flow series (an opening balance rather than a ` +
            `recorded deposit). Cash weight and cash drag are measured on the maintained ` +
            `balance, which is the money actually available to trade.`,
        );
      }
    }

    return {
      cashSource,
      asOf,
      method:
        method === 'TRANSACTIONAL'
          ? 'Transactional XIRR — buys/sells as flows, idle cash excluded'
          : 'Cashflow XIRR — client deposits/withdrawals only, cash included in terminal value',
      flowBasis:
        method === 'TRANSACTIONAL'
          ? [
              'BUY (−)',
              'SELL (+)',
              opts.includeDividends ? 'DIVIDEND (+)' : null,
              opts.includeFees ? 'FEES (−)' : null,
              'terminal holdings value (+)',
            ]
              .filter(Boolean)
              .join(', ')
          : 'CASH_DEPOSIT (−), CASH_WITHDRAWAL (+), terminal holdings + cash (+)',
      benchmarkBasis: 'unit purchase — each flow buys index units at that day’s close',
      includeDividends: opts.includeDividends,
      includeFees: opts.includeFees,
      denominator: 'TOTAL_ASSETS' as const,
      warnings,
    };
  }

  /**
   * code -> benchmarkId -> the DEFAULT FOR THIS CLIENT'S MARKET.
   *
   * The final step used to be an unscoped `findFirst({ isDefault: true })`,
   * which ignored the per-market scoping `isDefault` is documented to have and
   * handed every book the S&P 500. Kept byte-for-byte in step with
   * BenchmarkHistoryService.resolveBenchmark — the two engines must never
   * disagree about which index a client is measured against.
   */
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

    return this.prisma.benchmark.findUnique({
      where: { code: MARKETS[market].defaultBenchmark.code },
    });
  }

  /**
   * The 30-June-2026 session close for each ticker — the ACTUAL close, never
   * Yahoo's split-adjusted series.
   *
   * The synthetic 30-June buy multiplies a 30-June share count by this price,
   * so a split-adjusted figure would undervalue any position that has split
   * or issued a bonus since (RELIANCE.NS before a 1:1 bonus at half its
   * price). This used to read `PriceBar.adjClose` directly; it now goes
   * through the same resolver the period engine prices its 30-June opening
   * value with, so the since-inception and period figures stand on the same
   * base.
   */
  private async jun30Closes(tickers: string[], book: string): Promise<Map<string, number>> {
    return this.prices.closesOn(tickers, JUN30_REBASE_DATE, book);
  }

  /**
   * Rebase a transactional ledger onto a 30-June-2026 cost basis. The actual
   * transform is the shared pure `rebaseLedgerToJun30` (see its comment in
   * flows.ts) so this and the Clients-list `deriveMetrics` cannot drift; this
   * wrapper only supplies the 30-June closes, for every ticker held at the
   * close — including one sold out since, which has no position left.
   */
  private async rebaseToJun30(
    snap: Awaited<ReturnType<SnapshotService['forClient']>>,
    ledger: LedgerRow[],
    bulkImport: boolean,
    book: string,
  ): Promise<LedgerRow[]> {
    const currentQuantity = new Map(snap.positions.map((p) => [p.ticker, p.quantity]));
    const held = jun30Quantities(ledger, currentQuantity, bulkImport);
    const closeOf = await this.jun30Closes([...held.keys()], book);
    return rebaseLedgerToJun30(ledger, closeOf, currentQuantity, bulkImport) as LedgerRow[];
  }

  /**
   * Restate each position's cost basis at its 30-June-2026 close, so that every gain
   * on the sheet measures from the same inception the XIRR measures from.
   *
   * Shares eligibility AND quantity with `rebaseLedgerToJun30` via the shared
   * `jun30Quantities` — not just the fallback order (30-June close, else
   * recorded cost) — so a position priced one way for the flow series cannot
   * be priced another way for the gain. Two failure modes that showed up
   * independently when the two engines disagreed about ELIGIBILITY or
   * QUANTITY:
   *
   *   - A ticker bought fresh after inception can have a genuine 30-June
   *     market close (it was already public) without this client having held
   *     it then. Rebasing its cost onto that close restates a purchase that
   *     never happened — this broke Karan Raiyani's reconciliation before
   *     `jun30Quantities` gated eligibility on pre-baseline activity.
   *   - A position added to AFTER 30-June (Shubh Laiwala's OKE/VIRT/SNDK/CRWV)
   *     has only PART of its current quantity eligible for the 30-June price;
   *     pricing the FULL current quantity at that close overstated the
   *     30-June cost by the later purchase's own real cost, which is exactly
   *     what `jun30Quantities`'s share-rollback corrects — the position here
   *     is a BLEND: the rolled-back quantity at the 30-June (or import)
   *     price, plus whatever was added since at its own recorded cost.
   *
   * A position absent from `jun30Quantities` was opened entirely after
   * inception (or is inert import noise with nothing eligible), so its
   * recorded cost already IS its inception cost and passes through unchanged.
   */
  private async rebasePositionCosts(
    snap: Awaited<ReturnType<SnapshotService['forClient']>>,
    ledger: LedgerRow[],
    bulkImport: boolean,
    book: string,
  ): Promise<Awaited<ReturnType<SnapshotService['forClient']>>['positions']> {
    const currentQuantity = new Map(snap.positions.map((p) => [p.ticker, p.quantity]));
    const jun30 = jun30Quantities(ledger, currentQuantity, bulkImport);
    const closeOf = await this.jun30Closes([...jun30.keys()], book);
    const realCostAddedSince = this.realCostAddedSinceJun30(ledger, bulkImport);
    // Positions a demerger created or re-based (HEGAM, HEGRAPHITE out of HEG):
    // their 30-June cost is their share of the parent's 30-June value.
    const demerged = demergedJun30Basis(ledger, jun30, closeOf, bulkImport);

    return snap.positions.map((p) => {
      const scheme = demerged.get(p.ticker);
      if (scheme && p.quantity > 0) {
        const costBasisTotal = (scheme.costBasisTotal / Math.max(scheme.quantity, 1e-9)) * p.quantity;
        return {
          ...p,
          costBasis: costBasisTotal / p.quantity,
          costBasisTotal,
          unrealizedPnl: p.marketValue - costBasisTotal,
        };
      }

      const rebased = jun30.get(p.ticker);
      if (!rebased) return p;

      const jun30Unit = closeOf.get(p.ticker) ?? rebased.averageCost;
      // The shares added since 30-June kept their OWN real purchase cost —
      // NOT `p.costBasis`, which is the position's overall blended average
      // and already mixes the 30-June-priced shares in with the later ones.
      // Multiplying that blended figure by just the added quantity re-blends
      // an already-blended number, which is what undercounted Mrugesh
      // Patel's CMI position by ₹485.52 (2.277 shares added 26-Aug at a real
      // ₹570.93/share got priced at the position's ₹357.70 blended average
      // instead). `realCostAddedSinceJun30` replays only the real BUY/SELL
      // rows for the ticker to recover their own isolated cost.
      const added = realCostAddedSince.get(p.ticker);
      const costBasisTotal = jun30Unit * rebased.quantity + (added?.costBasisTotal ?? 0);
      const unit = p.quantity > 0 ? costBasisTotal / p.quantity : jun30Unit;

      return {
        ...p,
        costBasis: unit,
        costBasisTotal,
        unrealizedPnl: p.marketValue - costBasisTotal,
      };
    });
  }

  /**
   * Average-cost replay of the REAL (non-import) BUY/SELL rows for every
   * ticker, giving the isolated cost basis of just what was added since
   * 30-June — the piece `jun30Quantities` deliberately excludes from the
   * 30-June-priced portion. Mirrors `PortfolioReconstructionService
   * .applyTransaction`'s average-cost convention (a SELL draws down quantity
   * and cost proportionally, at the average cost per share BEFORE that sale)
   * so this cannot disagree with how the rest of the book prices a trade.
   */
  private realCostAddedSinceJun30(
    ledger: LedgerRow[],
    bulkImport: boolean,
  ): Map<string, { quantity: number; costBasisTotal: number }> {
    const out = new Map<string, { quantity: number; costBasisTotal: number }>();
    for (const t of ledger) {
      if (!t.ticker || !t.quantity || isPreBaseline(t, bulkImport)) continue;
      const existing = out.get(t.ticker) ?? { quantity: 0, costBasisTotal: 0 };

      if (t.type === 'BUY') {
        existing.quantity += t.quantity;
        existing.costBasisTotal += Math.abs(t.amount);
      } else if (t.type === 'SELL' && existing.quantity > 0) {
        const avgCost = existing.costBasisTotal / existing.quantity;
        const soldQty = Math.min(t.quantity, existing.quantity);
        existing.quantity -= soldQty;
        existing.costBasisTotal -= avgCost * soldQty;
      } else {
        continue;
      }

      out.set(t.ticker, existing);
    }
    return out;
  }

  /**
   * The index close on each flow date.
   *
   * Falls back to the most recent close BEFORE the requested date — a flow can
   * land on a weekend or a holiday, when the index has no bar. Returns null when
   * there is no prior bar at all, and the caller reports that rather than
   * inventing a price.
   */
  private async closesOn(symbol: string, dates: Date[]): Promise<Array<number | null>> {
    const out: Array<number | null> = [];
    for (const d of dates) {
      const bar = await this.prisma.priceBar.findFirst({
        where: { symbol, date: { lte: d } },
        orderBy: { date: 'desc' },
      });
      out.push(bar ? bar.adjClose : null);
    }
    return out;
  }

  /**
   * The newest bar for a symbol. Returns the DATE alongside the close because the
   * caller has to know how stale the valuation price is — a terminal close taken
   * from a bar that predates the flows silently produces a 0% benchmark (see the
   * staleness guard in `benchmark`).
   */
  private async latestBar(symbol: string): Promise<{ date: Date; adjClose: number } | null> {
    const bar = await this.prisma.priceBar.findFirst({
      where: { symbol },
      orderBy: { date: 'desc' },
      select: { date: true, adjClose: true },
    });
    return bar ?? null;
  }

  /**
   * A benchmark's level on each date, in the client's currency: the index
   * close, times the exchange rate's close for a converted benchmark (S&P 500
   * in INR = ^GSPC × USDINR=X). Kept identical to BenchmarkHistoryService's
   * `closeOn` so the Current and Historical tabs price the benchmark the same.
   */
  private async benchmarkCloses(
    bm: { symbol: string; fxSymbol: string | null },
    dates: Date[],
  ): Promise<Array<number | null>> {
    const index = await this.closesOn(bm.symbol, dates);
    if (!bm.fxSymbol) return index;
    const fx = await this.closesOn(bm.fxSymbol, dates);
    return index.map((c, i) => (c !== null && fx[i] !== null ? c * (fx[i] as number) : null));
  }

  /**
   * The benchmark's newest valuable level. For a converted benchmark both
   * series must reach the date, so it is the OLDER of the two latest bars —
   * otherwise a stale FX series would be silently carried forward, and the
   * staleness guard in `benchmark` (which reads this date) could not see it.
   */
  private async benchmarkLatest(
    bm: { symbol: string; fxSymbol: string | null },
  ): Promise<{ date: Date; adjClose: number } | null> {
    const index = await this.latestBar(bm.symbol);
    if (!index || !bm.fxSymbol) return index;
    const fx = await this.latestBar(bm.fxSymbol);
    if (!fx) return null;

    const date = index.date < fx.date ? index.date : fx.date;
    const [close] = await this.benchmarkCloses(bm, [date]);
    return close === null ? null : { date, adjClose: close };
  }
}
