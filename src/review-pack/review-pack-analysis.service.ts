import { Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { PerformanceBaselineService } from '../portfolio-reconstruction/performance-baseline.service';
import { FamilyPerformanceService } from '../portfolio-reconstruction/family-performance.service';
import { PerformanceInsightsService } from '../portfolio-reconstruction/performance-insights.service';
import { SecurityNamesService } from '../portfolio-reconstruction/security-names.service';
import { SecurityAttribution, SecurityAttributionRow } from '../portfolio-reconstruction/security-attribution';
import { ResolvedPeriod } from '../portfolio-reconstruction/periods';
import {
  isBulkImportClient,
  isImportArtifact,
  rowsBetweenValuations,
  valuationCutoff,
} from '../analytics/calculators/flows';
import { Actor, assertCanAccessClient, assertOwns } from '../common/ownership-scope';
import { Market, currencyForMarket } from '../common/market-scope';
import { homeBookMembers } from '../common/family-book';
import { securityDisplayName } from '../common/security-display-name';
import {
  CommentaryInput,
  ContributorRow,
  PortfolioActivity,
  PortfolioAnalysis,
  ReviewSubjectKind,
  SECTOR_CHANGE_MIN,
  SectorRow,
  TradedPosition,
} from './review-pack.types';

interface SubjectMeta {
  id: string;
  name: string;
  market: Market;
  currency: string;
}

/** The fields both period engines report under the same names. */
interface MeasuredWindow {
  /** Securities only: idle cash has no vote on a return. */
  openingValue: number;
  closingValue: number;
  netFlows: number;
  returnPct: number | null;
  returnReason?: string;
  benchmark: { name: string; interim: number | null } | null;
}

const UNCLASSIFIED = 'Unclassified';

/** Rows in each half of the contributors and draggers table. */
const RANKED_ROWS = 3;

/** Cash payments. They are reported as dividend income, not as corporate actions. */
const CASH_PAYMENTS = new Set(['DIVIDEND', 'SPECIAL_DIVIDEND', 'CASH_DISTRIBUTION', 'RETURN_OF_CAPITAL']);

/**
 * Assembles the verified PortfolioAnalysis for one subject/period.
 *
 * Nothing here values a book or solves a return. The return, the flows and the
 * gain come from the engine behind the subject's Performance page, and every
 * per-security figure from the attribution on that page, so a review pack and
 * a performance statement for the same window cannot disagree.
 *
 * They used to. This service kept its own arithmetic, which read trades booked
 * after the window closed and the 1-July import rows as purchases inside it: a
 * Q3 pack put one holding's contribution at -12.72% where the Performance page
 * had -2.36%, and printed the money a client added as investment gain.
 */
@Injectable()
export class ReviewPackAnalysisService {
  constructor(
    private prisma: PrismaService,
    private performance: PerformanceBaselineService,
    private familyPerformance: FamilyPerformanceService,
    private insights: PerformanceInsightsService,
    private names: SecurityNamesService,
  ) {}

  async analyse(
    subjectType: ReviewSubjectKind,
    subjectId: string,
    resolved: ResolvedPeriod,
    actor: Actor,
  ): Promise<PortfolioAnalysis> {
    return subjectType === 'family'
      ? this.analyseFamily(subjectId, resolved, actor)
      : this.analyseClient(subjectId, resolved, actor);
  }

  private async analyseClient(clientId: string, resolved: ResolvedPeriod, actor: Actor): Promise<PortfolioAnalysis> {
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { id: true, name: true, market: true, currency: true, ownerId: true, cashBalance: true },
    });
    assertCanAccessClient(actor, client, 'Client');
    if (!client) throw new NotFoundException('Client not found');

    const market = client.market as Market;
    const [measured, attribution] = await Promise.all([
      this.performance.periodReturn(clientId, resolved),
      this.insights.clientAttribution(clientId, resolved),
    ]);

    return this.buildAnalysis(
      'client',
      { id: client.id, name: client.name, market, currency: client.currency || currencyForMarket(market) },
      resolved,
      measured,
      attribution,
      [client],
    );
  }

  private async analyseFamily(familyId: string, resolved: ResolvedPeriod, actor: Actor): Promise<PortfolioAnalysis> {
    const family = await this.prisma.family.findUnique({
      where: { id: familyId },
      include: { clients: { select: { id: true, market: true, cashBalance: true } } },
    });
    assertOwns(actor, family, 'Family');
    if (!family) throw new NotFoundException('Family not found');

    // One XIRR over the household's merged flows, never an average of members.
    const [measured, attribution] = await Promise.all([
      this.familyPerformance.periodReturn(familyId, resolved, actor),
      this.insights.familyAttribution(familyId, resolved, actor),
    ]);

    return this.buildAnalysis(
      'family',
      { id: family.id, name: family.name, market: measured.market, currency: measured.currency },
      resolved,
      measured,
      attribution,
      // Home-book members: the pack is in one currency (common/family-book.ts).
      homeBookMembers(family, family.clients),
    );
  }

  private async buildAnalysis(
    subjectType: ReviewSubjectKind,
    subject: SubjectMeta,
    resolved: ResolvedPeriod,
    measured: MeasuredWindow,
    attribution: SecurityAttribution,
    accounts: ReadonlyArray<{ id: string; cashBalance?: number | null }>,
  ): Promise<PortfolioAnalysis> {
    const accountIds = accounts.map((a) => a.id);
    /**
     * The recorded balance, not the cash a ledger replay arrives at. A book
     * with no deposit rows replays every purchase against zero, so replayed
     * cash floors at 0 whatever the client really holds.
     *
     * Only the current balance is kept, so the same amount stands in the
     * opening value. That leaves the flows and the gain exactly as measured;
     * booking the balance as a deposit would report money that never moved.
     */
    const cashValue = accounts.reduce((sum, a) => sum + (a.cashBalance ?? 0), 0);
    const portfolioValueStart = measured.openingValue + cashValue;
    const portfolioValueEnd = measured.closingValue + cashValue;
    const share = (value: number) => (portfolioValueEnd > 0 ? value / portfolioValueEnd : 0);

    const [activityOf, actions] = await Promise.all([
      this.tradesInWindow(accountIds, resolved),
      this.corporateActions(accountIds, resolved),
    ]);
    const nameOf = await this.namesFor([
      ...attribution.rows.map((r) => r.symbol),
      ...actions.map((a) => a.symbol),
    ]);
    const named = (symbol: string) => ({ symbol, company: nameOf(symbol) });

    const held = attribution.rows
      .filter((r) => r.closingValue > 0)
      .sort((a, b) => b.closingValue - a.closingValue);
    const largest = (n: number) => share(held.slice(0, n).reduce((sum, r) => sum + r.closingValue, 0));

    const ranked = (rows: SecurityAttributionRow[]): ContributorRow[] =>
      rows.slice(0, RANKED_ROWS).map((r) => ({
        ...named(r.symbol),
        returnPct: r.returnPct,
        pnlContribution: r.gain,
        portfolioContributionPct: r.contribution,
        weight: share(r.closingValue),
      }));

    const sectorAllocation = this.sectorRows(attribution.rows, portfolioValueStart, portfolioValueEnd);
    const moved = sectorAllocation.filter((s) => s.changePct !== null && Math.abs(s.changePct) >= SECTOR_CHANGE_MIN);
    const byChange = [...moved].sort((a, b) => b.changePct! - a.changePct!);
    const rise = byChange[0];
    const fall = byChange[byChange.length - 1];

    const paid = attribution.rows.filter((r) => r.income > 0).sort((a, b) => b.income - a.income);

    const portfolioReturnPct = measured.returnPct;
    const benchmarkReturnPct = measured.benchmark?.interim ?? null;

    let dataQuality: PortfolioAnalysis['dataQuality'] = 'HIGH';
    const warnings: string[] = [];
    if (portfolioReturnPct === null) {
      dataQuality = 'LOW';
      warnings.push(measured.returnReason ?? 'Portfolio return could not be measured for this period.');
    } else if (benchmarkReturnPct === null) {
      dataQuality = 'MEDIUM';
      warnings.push('Benchmark return could not be measured for this period.');
    }

    return {
      subjectType,
      subjectId: subject.id,
      subjectName: subject.name,
      market: subject.market,
      currency: subject.currency,

      periodCode: resolved.period,
      periodLabel: resolved.label,
      periodStart: resolved.from,
      periodEnd: resolved.to,
      openPeriod: resolved.openPeriod,

      portfolioValueStart,
      portfolioValueEnd,
      netFlows: measured.netFlows,

      portfolioReturnPct,
      returnUnavailableReason: portfolioReturnPct === null ? measured.returnReason : undefined,

      benchmarkName: measured.benchmark?.name ?? null,
      benchmarkReturnPct,
      differencePct:
        portfolioReturnPct !== null && benchmarkReturnPct !== null ? portfolioReturnPct - benchmarkReturnPct : null,

      investmentGainLoss: measured.closingValue - measured.openingValue - measured.netFlows,

      cashWeight: share(cashValue),
      cashValue,

      topHoldings: held.slice(0, 5).map((r) => ({ ...named(r.symbol), weight: share(r.closingValue) })),
      topContributors: ranked(attribution.top),
      topDetractors: ranked(attribution.bottom),

      sectorAllocation,
      largestSectorIncrease: rise && rise.changePct! > 0 ? rise : null,
      largestSectorDecrease: fall && fall.changePct! < 0 ? fall : null,

      activity: activityOf(attribution.rows, named),

      concentration: {
        numberOfHoldings: held.length,
        numberOfSectors: sectorAllocation.filter((s) => s.weight > 0 && s.sector !== UNCLASSIFIED).length,
        top1WeightPct: largest(1),
        top5WeightPct: largest(5),
        top10WeightPct: largest(10),
      },

      dividends: {
        totalAmount: paid.reduce((sum, r) => sum + r.income, 0),
        payers: paid.map((r) => ({ ...named(r.symbol), amount: r.income })),
      },
      corporateActions: actions.map((a) => ({ ...a, ...named(a.symbol) })),

      dataQuality,
      warnings,
    };
  }

  /** Every symbol's display name, read once for the whole pack. */
  private async namesFor(symbols: string[]): Promise<(symbol: string) => string> {
    const rows = await this.names.withNames(
      [...new Set(symbols)].map((symbol) => ({ symbol })),
      (r) => r.symbol,
    );
    const names = new Map(rows.map((r) => [r.symbol, securityDisplayName(r.symbol, r.name)]));
    return (symbol) => names.get(symbol) ?? securityDisplayName(symbol);
  }

  /** Sector weights at both ends, on the whole portfolio with cash, as the allocation panel prints them. */
  private sectorRows(rows: SecurityAttributionRow[], openTotal: number, closeTotal: number): SectorRow[] {
    const bySector = new Map<string, { open: number; close: number }>();
    for (const r of rows) {
      const key = r.sector || UNCLASSIFIED;
      const s = bySector.get(key) ?? { open: 0, close: 0 };
      s.open += r.openingValue;
      s.close += r.closingValue;
      bySector.set(key, s);
    }
    return [...bySector.entries()]
      .map(([sector, v]): SectorRow => {
        const weight = closeTotal > 0 ? v.close / closeTotal : 0;
        const previousWeight = v.open > 0 && openTotal > 0 ? v.open / openTotal : null;
        return {
          sector,
          weight,
          previousWeight,
          changePct: previousWeight !== null ? weight - previousWeight : null,
          portfolioContributionPct: null,
        };
      })
      .sort((a, b) => b.weight - a.weight);
  }

  /**
   * What was bought and sold inside the window, bounded and filtered as the
   * return's own flows are (see valuedWindowFlows): a 1-July import row is an
   * opening position, and a trade after the close belongs to the next pack.
   */
  private async tradesInWindow(accountIds: string[], { from, to }: ResolvedPeriod) {
    const [ledger, baselines] = await Promise.all([
      this.prisma.transaction.findMany({
        where: { clientId: { in: accountIds }, type: { in: ['BUY', 'SELL'] }, date: { gt: from } },
        select: { clientId: true, ticker: true, type: true, amount: true, date: true },
        orderBy: { date: 'asc' },
      }),
      this.prisma.portfolioBaseline.findMany({
        where: { clientId: { in: accountIds } },
        select: { clientId: true, baselineDate: true },
      }),
    ]);
    const imported = new Map(baselines.map((b) => [b.clientId, isBulkImportClient(b)]));
    const now = new Date();
    const trades = rowsBetweenValuations(ledger, to, valuationCutoff(from, now), valuationCutoff(to, now)).filter(
      (t) => t.ticker && !isImportArtifact(t, imported.get(t.clientId) ?? false),
    );

    const bySymbol = new Map<string, { bought: number; sold: number }>();
    for (const t of trades) {
      const s = bySymbol.get(t.ticker!) ?? { bought: 0, sold: 0 };
      if (t.type === 'BUY') s.bought += Math.abs(t.amount);
      else s.sold += Math.abs(t.amount);
      bySymbol.set(t.ticker!, s);
    }

    return (rows: SecurityAttributionRow[], named: (symbol: string) => TradedPosition): PortfolioActivity => {
      const activity: PortfolioActivity = {
        newPositions: [],
        exitedPositions: [],
        addedTo: [],
        trimmed: [],
        openedAndClosed: [],
        tradeCount: trades.length,
      };
      // Largest first: that is the order a sentence names them in.
      const size = (r: SecurityAttributionRow) => Math.max(r.openingValue, r.closingValue);
      for (const r of [...rows].sort((a, b) => size(b) - size(a))) {
        const t = bySymbol.get(r.symbol);
        // Shares that arrived by a demerger or a rename were not bought.
        if (!t) continue;
        const opened = r.openingValue > 0;
        const closed = r.closingValue > 0;
        if (!opened && closed) activity.newPositions.push(named(r.symbol));
        else if (opened && !closed) activity.exitedPositions.push(named(r.symbol));
        else if (!opened) activity.openedAndClosed.push(named(r.symbol));
        else if (t.bought > t.sold) activity.addedTo.push(named(r.symbol));
        else if (t.sold > t.bought) activity.trimmed.push(named(r.symbol));
      }
      return activity;
    };
  }

  /** Splits, demergers and the like that were applied to these accounts in the window. */
  private async corporateActions(
    accountIds: string[],
    { from, to }: ResolvedPeriod,
  ): Promise<Array<{ symbol: string; actionType: string; effectiveDate: Date }>> {
    if (accountIds.length === 0) return [];
    const rows = await this.prisma.corporateActionLedger.findMany({
      where: {
        clientId: { in: accountIds },
        status: 'APPLIED',
        corporateAction: { effectiveDate: { gt: from, lte: to } },
      },
      select: { symbol: true, corporateAction: { select: { actionType: true, effectiveDate: true } } },
    });

    // A household can hold one name in several accounts; the action happened once.
    const once = new Map<string, { symbol: string; actionType: string; effectiveDate: Date }>();
    for (const { symbol, corporateAction: a } of rows) {
      if (CASH_PAYMENTS.has(a.actionType)) continue;
      once.set(`${symbol}|${a.actionType}|${a.effectiveDate.getTime()}`, {
        symbol,
        actionType: a.actionType,
        effectiveDate: a.effectiveDate,
      });
    }
    return [...once.values()].sort((a, b) => a.effectiveDate.getTime() - b.effectiveDate.getTime());
  }

  /** Shapes the verified analysis into the compact, AI-facing input. */
  buildCommentaryInput(analysis: PortfolioAnalysis): CommentaryInput {
    const contributor = (c: ContributorRow) => ({
      company: c.company,
      portfolioContributionPct: c.portfolioContributionPct,
      weight: c.weight,
    });
    const companies = (rows: ReadonlyArray<{ company: string }>) => rows.map((r) => r.company);
    const { activity } = analysis;

    return {
      subjectType: analysis.subjectType,
      subjectName: analysis.subjectName,
      marketRegion: analysis.market,
      currency: analysis.currency,

      periodStart: analysis.periodStart.toISOString().slice(0, 10),
      periodEnd: analysis.periodEnd.toISOString().slice(0, 10),

      portfolioValueStart: analysis.portfolioValueStart,
      portfolioValueEnd: analysis.portfolioValueEnd,
      netFlows: analysis.netFlows,
      portfolioReturn: analysis.portfolioReturnPct,
      benchmarkName: analysis.benchmarkName,
      benchmarkReturn: analysis.benchmarkReturnPct,
      performanceDifference: analysis.differencePct,

      numberOfHoldings: analysis.concentration.numberOfHoldings,
      numberOfSectors: analysis.concentration.numberOfSectors,
      cashWeight: analysis.cashWeight,

      topHoldings: analysis.topHoldings.map((h) => ({ company: h.company, weight: h.weight })),
      topContributors: analysis.topContributors.map(contributor),
      topDetractors: analysis.topDetractors.map(contributor),

      sectorAllocation: analysis.sectorAllocation
        .filter((s) => s.weight > 0 && s.sector !== UNCLASSIFIED)
        .slice(0, 3)
        .map((s) => ({ sector: s.sector, weight: s.weight })),
      sectorChanges: [analysis.largestSectorIncrease, analysis.largestSectorDecrease]
        .filter((s): s is SectorRow => s !== null)
        .map((s) => ({ sector: s.sector, changePct: s.changePct ?? 0 })),

      activity: {
        newPositions: companies(activity.newPositions),
        exitedPositions: companies(activity.exitedPositions),
        addedTo: companies(activity.addedTo),
        trimmed: companies(activity.trimmed),
        openedAndClosed: companies(activity.openedAndClosed),
        tradeCount: activity.tradeCount,
      },

      dividendPayers: companies(analysis.dividends.payers),
      corporateActions: analysis.corporateActions.map((c) => ({ company: c.company, actionType: c.actionType })),

      concentration: analysis.concentration,

      dataQuality: analysis.dataQuality,
      warnings: analysis.warnings,
    };
  }
}
