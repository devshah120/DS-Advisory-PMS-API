import { bookCurrencyOf } from '../common/trade-currency';
import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { Market } from '../common/market-scope';
import { AssetScope, inAssetScope } from '../common/asset-class';
import { scopeLedger, scopePortfolio } from './asset-scope';
import { Actor, assertOwns } from '../common/ownership-scope';
import { LedgerEntry, isBulkImportClient, valuedWindowFlows } from '../analytics/calculators/flows';
import { CashFlow } from '../analytics/calculators/xirr';
import { PortfolioHistoryService } from './portfolio-history.service';
import { PerformanceBaselineService, PeriodReturn } from './performance-baseline.service';
import { FamilyPerformanceService, FamilyPeriodReturn, lateEntrantDate } from './family-performance.service';
import { ResolvedPeriod } from './periods';
import { BenchmarkHistoryService } from './benchmark-history.service';
import { PortfolioReconstructionService } from './portfolio-reconstruction.service';
import { HistoricalPriceService } from '../historical-price/historical-price.service';
import { isPreListing, loadPreListingWindows } from '../corporate-actions/demerger';
import { EquityCurve, buildEquityCurve, curveDates } from './equity-curve';
import { MatrixHorizon, matrixWindows } from './performance-matrix';
import {
  AttributionAccount,
  SecurityAttribution,
  attributeSecurities,
} from './security-attribution';

import { homeBookMembers } from '../common/family-book';
import { FundedInception, earliestFunding } from '../analytics/calculators/ledger-integrity';
import { AccountFunding, loadAccountFunding } from './account-funding';
import { quoteWindowEnd } from '../market/market.service';

/**
 * One column of the multi-period matrix. Carries the raw engine figures, not a
 * pre-chosen basis: the frontend passes each column through `returnBasis()`,
 * the one function that decides period MWRR (< 365 days) versus XIRR p.a.
 * (≥ 365 days) for the headline, the exports and now this matrix alike.
 */
export interface MatrixColumn {
  key: MatrixHorizon;
  label: string;
  available: boolean;
  /** Why the column is "—": the horizon starts before inception, or the engine failed. */
  reason?: string;
  from: Date | null;
  to: Date;
  clampedToInception: boolean;
  daysClamped: number;
  periodDays: number;
  openingValue: number;
  closingValue: number;
  netFlows: number;
  returnPct: number | null;
  annualizedReturnPct: number | null;
  /** Why there is no XIRR p.a., in words (see PeriodReturn.xirrGap). */
  xirrNote?: string | null;
  returnReason?: string;
  benchmark: { code: string; name: string; xirr: number | null; interim: number | null } | null;
  alpha: number | null;
  annualizedAlpha: number | null;
}

export interface PerformanceMatrix {
  asOf: Date;
  market: Market;
  /** The index every column is measured against (the sheet's comparison, else the subject's own). */
  benchmark: { code: string; name: string } | null;
  /** The day the money arrived; every "—" is a horizon that opens before it. */
  fundedOn: Date | null;
  columns: MatrixColumn[];
}

/** One client's year to date on its own book's calendar. */
export interface ClientYtd {
  clientId: string;
  /** "YTD" on the US book, "FYTD" on the Indian one. */
  label: string;
  /** Period money-weighted return (fraction), or null with `reason`. */
  returnPct: number | null;
  from: Date | null;
  /** Measured from the house's 30-June baseline because the year opened before it. */
  clampedToInception: boolean;
  reason?: string;
}

type WindowFigures = Pick<
  PeriodReturn,
  | 'periodDays'
  | 'openingValue'
  | 'closingValue'
  | 'netFlows'
  | 'returnPct'
  | 'annualizedReturnPct'
  | 'xirrNote'
  | 'returnReason'
  | 'benchmark'
  | 'alpha'
  | 'annualizedAlpha'
>;

/**
 * The Performance sheet's two analytical panels — the multi-period matrix and
 * the security-level attribution — for a client or a household.
 *
 * Neither re-implements a return. The matrix asks the period engines
 * (PerformanceBaselineService / FamilyPerformanceService) for each horizon, so
 * a matrix cell and the headline for the same window are the same computation.
 * The attribution values each account through the same snapshot-or-replay path
 * and splits the same valuation-bounded flows by symbol (see
 * security-attribution.ts).
 */
@Injectable()
export class PerformanceInsightsService {
  constructor(
    private prisma: PrismaService,
    private history: PortfolioHistoryService,
    private performanceBaseline: PerformanceBaselineService,
    private familyPerformance: FamilyPerformanceService,
    private reconstruction: PortfolioReconstructionService,
    private prices: HistoricalPriceService,
    private benchmarkHistory: BenchmarkHistoryService,
  ) {}

  /* ── Matrix ─────────────────────────────────────────────────────────────── */

  async clientMatrix(
    clientId: string,
    asOf: Date,
    market: Market,
    /** The mandate's typed start: the floor only while the account holds nothing. */
    mandateInception: Date | undefined,
    benchmark?: string,
    scope: AssetScope = 'ALL',
  ): Promise<PerformanceMatrix> {
    const funding = (await loadAccountFunding(this.prisma, [clientId], scope)).get(clientId)!;
    return this.matrix(asOf, market, mandateInception, funding.inception, (w) =>
      this.performanceBaseline.periodReturn(clientId, w, benchmark, scope, funding),
    );
  }

  async familyMatrix(
    familyId: string,
    actor: Actor,
    asOf: Date,
    market: Market,
    householdInception: Date | undefined,
    benchmark?: string,
    scope: AssetScope = 'ALL',
  ): Promise<PerformanceMatrix> {
    const family = await this.prisma.family.findUnique({
      where: { id: familyId },
      select: { id: true, ownerId: true, market: true, clients: { select: { id: true, market: true } } },
    });
    assertOwns(actor, family, 'Family');
    if (!family) throw new NotFoundException(`Family ${familyId} not found`);
    const funding = await loadAccountFunding(
      this.prisma,
      homeBookMembers(family, family.clients).map((c) => c.id),
      scope,
    );
    const funded = earliestFunding([...funding.values()].map((f) => f.inception));
    return this.matrix(asOf, market, householdInception, funded, (w) =>
      this.familyPerformance.periodReturn(familyId, w, actor, benchmark, scope, funding),
    );
  }

  private async matrix(
    asOf: Date,
    market: Market,
    mandateInception: Date | undefined,
    funded: FundedInception | null,
    measure: (w: ResolvedPeriod) => Promise<PeriodReturn | FamilyPeriodReturn>,
  ): Promise<PerformanceMatrix> {
    const today = new Date();
    const windows = matrixWindows(
      asOf > today ? today : asOf,
      market,
      funded?.floor ?? mandateInception,
      funded?.fundedOn,
    );

    // FYTD and since inception often resolve to the same window; measure each once.
    const cache = new Map<string, Promise<WindowFigures>>();
    const run = (w: ResolvedPeriod) => {
      const key = `${w.from.getTime()}|${w.to.getTime()}`;
      if (!cache.has(key)) cache.set(key, measure(w));
      return cache.get(key)!;
    };

    const columns = await Promise.all(
      windows.map(async (w): Promise<MatrixColumn> => {
        const empty: Omit<MatrixColumn, 'available'> = {
          key: w.key,
          label: w.label,
          to: w.resolved?.to ?? asOf,
          from: w.resolved?.from ?? null,
          clampedToInception: w.resolved?.clampedToInception ?? false,
          daysClamped: w.resolved?.daysClamped ?? 0,
          periodDays: 0,
          openingValue: 0,
          closingValue: 0,
          netFlows: 0,
          returnPct: null,
          annualizedReturnPct: null,
          benchmark: null,
          alpha: null,
          annualizedAlpha: null,
        };
        if (!w.resolved) return { ...empty, available: false, reason: w.reason };
        try {
          const r = await run(w.resolved);
          return {
            ...empty,
            available: true,
            periodDays: r.periodDays,
            openingValue: r.openingValue,
            closingValue: r.closingValue,
            netFlows: r.netFlows,
            returnPct: r.returnPct,
            annualizedReturnPct: r.annualizedReturnPct,
            xirrNote: r.xirrNote,
            returnReason: r.returnReason,
            benchmark: r.benchmark
              ? {
                  code: r.benchmark.code,
                  name: r.benchmark.name,
                  xirr: r.benchmark.xirr,
                  interim: r.benchmark.interim,
                }
              : null,
            alpha: r.alpha,
            annualizedAlpha: r.annualizedAlpha,
          };
        } catch (e: any) {
          // One horizon the engine cannot value must not blank the others.
          return { ...empty, available: false, reason: e?.message ?? 'Could not be measured' };
        }
      }),
    );

    const withBenchmark = columns.find((c) => c.benchmark);
    return {
      asOf: columns[columns.length - 1].to,
      market,
      benchmark: withBenchmark?.benchmark
        ? { code: withBenchmark.benchmark.code, name: withBenchmark.benchmark.name }
        : null,
      fundedOn: funded?.fundedOn ?? null,
      columns,
    };
  }

  /**
   * The matrix's year-to-date column alone, for a list of clients. Same window,
   * same engine, same reason when there is none, so the Dashboard's YTD and the
   * Performance page's cannot differ.
   *
   * Each account is two valuations and an index, so a few run at a time, and a
   * figure is reused for as long as the quotes behind it are.
   */
  async clientsYtd(clients: ReadonlyArray<{ id: string; inceptionDate: Date }>, market: Market): Promise<ClientYtd[]> {
    const now = Date.now();
    const due = clients.filter((c) => (this.ytdCache.get(c.id)?.expires ?? 0) <= now);
    if (due.length) {
      const funding = await loadAccountFunding(this.prisma, due.map((c) => c.id));
      const queue = [...due];
      const worker = async () => {
        for (let c = queue.shift(); c; c = queue.shift()) {
          const value = await this.clientYtd(c, market, funding.get(c.id)!);
          this.ytdCache.set(c.id, { value, expires: quoteWindowEnd() });
        }
      };
      await Promise.all(Array.from({ length: 4 }, worker));
    }
    return clients.map((c) => this.ytdCache.get(c.id)!.value);
  }

  private ytdCache = new Map<string, { value: ClientYtd; expires: number }>();

  private async clientYtd(
    client: { id: string; inceptionDate: Date },
    market: Market,
    funding: AccountFunding,
  ): Promise<ClientYtd> {
    const w = matrixWindows(
      new Date(),
      market,
      funding.inception?.floor ?? client.inceptionDate,
      funding.inception?.fundedOn,
    ).find((x) => x.key === 'FYTD')!;
    const none = (reason: string): ClientYtd => ({
      clientId: client.id,
      label: w.label,
      returnPct: null,
      from: null,
      clampedToInception: false,
      reason,
    });
    if (!w.resolved) return none(w.reason ?? 'Could not be measured');
    if (!funding.inception) return none('Nothing has been invested yet.');
    try {
      const r = await this.performanceBaseline.periodReturn(client.id, w.resolved, undefined, 'ALL', funding);
      return {
        clientId: client.id,
        label: w.label,
        returnPct: r.returnPct,
        from: w.resolved.from,
        clampedToInception: w.resolved.clampedToInception,
        reason: r.returnPct === null ? (r.returnReason ?? 'Could not be measured') : undefined,
      };
    } catch (e: any) {
      // One account the engine cannot value must not blank the column.
      return none(e?.message ?? 'Could not be measured');
    }
  }

  /* ── Equity curve ───────────────────────────────────────────────────────── */

  async clientEquityCurve(
    clientId: string,
    resolved: ResolvedPeriod,
    benchmark?: string,
    scope: AssetScope = 'ALL',
  ): Promise<EquityCurve> {
    const headline = await this.performanceBaseline.periodReturn(clientId, resolved, benchmark, scope);
    return this.equityCurve([{ id: clientId }], resolved, headline, scope);
  }

  async familyEquityCurve(
    familyId: string,
    resolved: ResolvedPeriod,
    actor: Actor,
    benchmark?: string,
    scope: AssetScope = 'ALL',
  ): Promise<EquityCurve> {
    // Ownership is asserted in here, before any member is valued.
    const headline = await this.familyPerformance.periodReturn(familyId, resolved, actor, benchmark, scope);
    const members = headline.members.map((m) => ({
      id: m.clientId,
      // Booked the way the headline books it: the arriving balance is capital
      // on the entry date, so it adds nothing to the line.
      arrival: m.entryDate ? { date: m.entryDate, value: m.closingValue } : undefined,
    }));
    return this.equityCurve(members, resolved, headline, scope);
  }

  /**
   * The window's growth-of-100 line for one account or several measured as one.
   *
   * Both ends are the headline's own figures. Only the sessions between them
   * are valued here, from one ledger replay per account and one close series
   * per symbol.
   */
  private async equityCurve(
    members: Array<{ id: string; arrival?: { date: Date; value: number } }>,
    { from, to }: ResolvedPeriod,
    headline: Pick<
      PeriodReturn,
      'openingValue' | 'closingValue' | 'returnPct' | 'returnReason' | 'benchmark' | 'fundedOn'
    >,
    scope: AssetScope,
  ): Promise<EquityCurve> {
    const bm = headline.benchmark;
    const base = { from, to, benchmark: bm ? { code: bm.code, name: bm.name } : null };
    if (headline.returnPct === null) {
      return { ...base, points: [], reason: headline.returnReason ?? 'The return over this period could not be measured.' };
    }

    const index = bm ? await this.benchmarkHistory.levelSeries(bm.code, from, to) : null;
    const dates = curveDates(from, to, index?.sessions ?? null);
    if (dates.length < 2) return { ...base, points: [], reason: 'This period has not run for a full day yet.' };

    const [accounts, unlisted] = await Promise.all([
      Promise.all(
        members.map(async (m) => {
          const [timeline, ledger, baseline] = await Promise.all([
            this.reconstruction.positionTimeline(m.id, dates),
            this.prisma.transaction.findMany({
              where: { clientId: m.id, date: { gt: from } },
              select: { ticker: true, type: true, amount: true, date: true },
              orderBy: { date: 'asc' },
            }),
            this.prisma.portfolioBaseline.findUnique({
              where: { clientId: m.id },
              select: { baselineDate: true },
            }),
          ]);
          return {
            arrival: m.arrival,
            timeline: timeline.map((day) => day.filter((p) => inAssetScope(p.ticker, scope))),
            ledger: scopeLedger(ledger, scope) as LedgerEntry[],
            isHouseBaseline: isBulkImportClient({ baselineDate: baseline?.baselineDate }),
          };
        }),
      ),
      loadPreListingWindows(this.prisma),
    ]);

    const tickers = accounts.flatMap((a) => a.timeline.flatMap((day) => day.map((p) => p.ticker)));
    // One book by construction: a household counts its home-book members only.
    const owner = members[0] && (await this.prisma.client.findUnique({ where: { id: members[0].id }, select: { market: true } }));
    const closes = await this.prices.closeSeries(
      tickers,
      from,
      to,
      dates.slice(0, -1).map((d) => d.toISOString().slice(0, 10)),
      bookCurrencyOf(owner),
    );

    const last = dates.length - 1;
    const values = dates.map((date, i) => {
      if (i === 0) return headline.openingValue;
      if (i === last) return headline.closingValue;
      return accounts.reduce((sum, a) => {
        if (a.arrival) return sum + (date >= a.arrival.date ? a.arrival.value : 0);
        return (
          sum +
          a.timeline[i].reduce((s, p) => {
            // Cost stands in before a demerged company lists, and where no
            // price exists at all: the two rules reconstruct() applies.
            const close = isPreListing(unlisted, p.ticker, date) ? null : closes.get(p.ticker)?.at(date);
            return s + (close ? p.quantity * close : p.costBasisTotal);
          }, 0)
        );
      }, 0);
    });

    const now = new Date();
    const flowsThrough = (i: number): CashFlow[] =>
      accounts
        .flatMap((a): CashFlow[] => {
          if (a.arrival) {
            return dates[i] >= a.arrival.date ? [{ date: a.arrival.date, amount: -a.arrival.value }] : [];
          }
          return valuedWindowFlows(a.ledger, 'TRANSACTIONAL', from, dates[i], undefined, a.isHouseBaseline, now);
        })
        .sort((x, y) => x.date.getTime() - y.date.getTime());

    return {
      ...base,
      points: buildEquityCurve({
        dates,
        values,
        flowsThrough,
        indexLevel: index?.level ?? null,
        closing: { portfolio: headline.returnPct, benchmark: bm?.interim ?? null },
        fundedOn: headline.fundedOn ?? undefined,
      }),
    };
  }

  /* ── Attribution ────────────────────────────────────────────────────────── */

  async clientAttribution(
    clientId: string,
    resolved: ResolvedPeriod,
    scope: AssetScope = 'ALL',
  ): Promise<SecurityAttribution> {
    const account = await this.account({ id: clientId }, resolved, scope);
    return attributeSecurities({ from: resolved.from, to: resolved.to, accounts: [account] });
  }

  async familyAttribution(
    familyId: string,
    resolved: ResolvedPeriod,
    actor: Actor,
    scope: AssetScope = 'ALL',
  ): Promise<SecurityAttribution> {
    const family = await this.prisma.family.findUnique({
      where: { id: familyId },
      select: {
        id: true,
        ownerId: true,
        market: true,
        clients: { select: { id: true, createdAt: true, market: true } },
      },
    });
    // The attribution lists every member's positions: same 404 rule as the sheet.
    assertOwns(actor, family, 'Family');
    if (!family) throw new NotFoundException(`Family ${familyId} not found`);

    // Home-book members, as on the household sheet it explains (common/family-book.ts).
    const members = homeBookMembers(family, family.clients);
    const accounts = await Promise.all(members.map((c) => this.account(c, resolved, scope)));
    return attributeSecurities({ from: resolved.from, to: resolved.to, accounts });
  }

  /**
   * One account over the window: its two valuations (the same calls the period
   * engines make) and its ledger, plus the late-entrant date a household would
   * book for it.
   */
  private async account(
    member: { id: string; createdAt?: Date },
    { from, to }: ResolvedPeriod,
    scope: AssetScope = 'ALL',
  ): Promise<AttributionAccount> {
    const [opening, closing, allRows, baseline] = await Promise.all([
      this.history.getPortfolioAsOf(member.id, from).then((p) => scopePortfolio(p, scope)),
      this.history.getPortfolioAsOf(member.id, to).then((p) => scopePortfolio(p, scope)),
      // No upper bound: valuedWindowFlows applies the valuation bounds.
      this.prisma.transaction.findMany({
        where: { clientId: member.id, date: { gt: from } },
        select: { ticker: true, type: true, amount: true, date: true },
        orderBy: { date: 'asc' },
      }),
      this.prisma.portfolioBaseline.findUnique({
        where: { clientId: member.id },
        select: { baselineDate: true },
      }),
    ]);
    const isHouseBaseline = isBulkImportClient({ baselineDate: baseline?.baselineDate });
    const ledger = scopeLedger(allRows, scope);

    const entryDate = member.createdAt
      ? lateEntrantDate(
          {
            openingValue: opening.holdingsValue,
            closingValue: closing.holdingsValue,
            flows: valuedWindowFlows(ledger, 'TRANSACTIONAL', from, to, undefined, isHouseBaseline),
            createdAt: member.createdAt,
          },
          from,
          to,
        )
      : null;

    return {
      opening: opening.positions,
      closing: closing.positions,
      openingHoldingsValue: opening.holdingsValue,
      closingHoldingsValue: closing.holdingsValue,
      ledger,
      isHouseBaseline,
      entryDate: entryDate ?? undefined,
    };
  }
}
