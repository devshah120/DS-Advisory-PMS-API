import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import {
  Actor,
  assertCanAccessClient,
  assertOwns,
  canAccessClient,
  clientWhere,
} from '../common/ownership-scope';
import {
  ALL_MARKETS,
  Market,
  benchmarksFor,
  currencyForMarket,
  displaySymbol,
} from '../common/market-scope';
import { AssetScope } from '../common/asset-class';
import { DashboardService } from '../dashboard/dashboard.service';
import { HoldingsService } from '../holdings/holdings.service';
import { FamilyPerformanceService, lateEntrantDate } from '../portfolio-reconstruction/family-performance.service';
import { BenchmarkHistoryService, BenchmarkWindowResult } from '../portfolio-reconstruction/benchmark-history.service';
import { ResolvedPeriod, availablePeriods } from '../portfolio-reconstruction/periods';
import { FxSpot, FxSpotService } from '../fx/fx-spot.service';
import { BaseCurrency, baseMarketFor, conversionFactor } from '../fx/fx-convert';
import {
  ConsolidatedAccount,
  ConsolidatedMember,
  WindowSolve,
  attributeCurrency,
  consolidatedMembers,
  solveWindow,
} from './currency-attribution';
import { householdFlows } from '../portfolio-reconstruction/family-performance.service';
import { loadAccountFunding, loadSubjectInception } from '../portfolio-reconstruction/account-funding';
import { earliestFunding } from '../analytics/calculators/ledger-integrity';

/**
 * The Global Consolidated view: both books, in one base currency.
 *
 * Nothing here re-implements a valuation. Every figure comes from the same
 * single-book engine its own page uses — the dashboard rollup, the live-priced
 * holdings, the household performance engine — and is then converted. That
 * keeps a book's figure in the Global view equal to its own page's figure
 * times the rate, which is the first thing a reviewer will check.
 */

/** Who is being consolidated: the caller's whole book, one household, or one account. */
export type SubjectRef = { kind: 'book' } | { kind: 'family'; id: string } | { kind: 'client'; id: string };

export function parseSubject(raw: string | undefined): SubjectRef {
  if (!raw || raw === 'book') return { kind: 'book' };
  const [kind, id] = raw.split(':');
  if ((kind === 'family' || kind === 'client') && id) return { kind, id };
  throw new BadRequestException(`Unknown subject "${raw}" — expected book, family:<id> or client:<id>`);
}

interface SubjectClient {
  id: string;
  name: string;
  market: Market;
  createdAt: Date;
  inceptionDate: Date;
  cashBalance: number;
}

interface ResolvedSubject {
  kind: SubjectRef['kind'];
  id: string | null;
  name: string;
  clients: SubjectClient[];
}

export interface BookSplit {
  market: Market;
  currency: string;
  /** Rate applied: one unit of `currency` in the base currency. */
  factor: number;
  accounts: number;
  marketValue: number;
  cash: number;
  portfolioValue: number;
  marketValueBase: number;
  cashBase: number;
  portfolioValueBase: number;
  /** Share of the consolidated portfolio value, 0–1. */
  weight: number;
}

const SUBJECT_CLIENT_SELECT = {
  id: true,
  name: true,
  market: true,
  ownerId: true,
  createdAt: true,
  inceptionDate: true,
  cashBalance: true,
} as const;

const CLOSED_POSITION_EPSILON = 1e-9;

@Injectable()
export class ConsolidatedService {
  constructor(
    private prisma: PrismaService,
    private fx: FxSpotService,
    private dashboard: DashboardService,
    private holdings: HoldingsService,
    private familyPerformance: FamilyPerformanceService,
    private benchmarkHistory: BenchmarkHistoryService,
  ) {}

  // ── Subjects ──────────────────────────────────────────────────────────────

  /**
   * The accounts a subject covers, every one checked against the caller.
   *
   * A household's members are taken from BOTH books — that is the point of
   * the Global view — but each is still filtered through canAccessClient, so
   * a login limited to one book never sees the other book's member even when
   * it sits in a household that login owns.
   */
  async resolveSubject(ref: SubjectRef, actor: Actor): Promise<ResolvedSubject> {
    if (ref.kind === 'book') {
      const clients = await this.prisma.client.findMany({
        where: clientWhere(actor),
        select: SUBJECT_CLIENT_SELECT,
        orderBy: { name: 'asc' },
      });
      return { kind: 'book', id: null, name: 'All accounts', clients: clients.map(asSubjectClient) };
    }

    if (ref.kind === 'family') {
      const family = await this.prisma.family.findUnique({
        where: { id: ref.id },
        select: {
          id: true,
          name: true,
          ownerId: true,
          clients: { select: SUBJECT_CLIENT_SELECT, orderBy: { name: 'asc' } },
        },
      });
      assertOwns(actor, family, 'Family');
      if (!family) throw new NotFoundException('Family not found');
      return {
        kind: 'family',
        id: family.id,
        name: family.name,
        clients: family.clients.filter((c) => canAccessClient(actor, c)).map(asSubjectClient),
      };
    }

    const client = await this.prisma.client.findUnique({
      where: { id: ref.id },
      select: SUBJECT_CLIENT_SELECT,
    });
    assertCanAccessClient(actor, client, 'Client');
    return { kind: 'client', id: client!.id, name: client!.name, clients: [asSubjectClient(client!)] };
  }

  private allowedMarkets(actor: Actor): Market[] {
    const own = (actor.markets ?? []).filter((m): m is Market => (ALL_MARKETS as string[]).includes(m));
    return own.length ? ALL_MARKETS.filter((m) => own.includes(m)) : ALL_MARKETS;
  }

  private factorFor(base: BaseCurrency, fx: FxSpot) {
    return (market: Market) => conversionFactor(currencyForMarket(market), base, fx.rate);
  }

  // ── Dashboard ─────────────────────────────────────────────────────────────

  /**
   * The dashboard rollup for every book the caller may open, converted into
   * the base currency at today's spot rate.
   *
   * Each book is computed by the dashboard's own getOverview and only then
   * converted, so the India slice here is exactly the India dashboard × rate.
   * Lists are merged and re-ranked: the top three movers of the union are
   * always among the two books' own top threes.
   */
  async overview(base: BaseCurrency, actor: Actor) {
    const markets = this.allowedMarkets(actor);
    const [fx, ...books] = await Promise.all([
      this.fx.latest(),
      ...markets.map((m) => this.dashboard.getOverview(m, actor)),
    ]);
    const factorOf = this.factorFor(base, fx);

    const split = books.map((b) => {
      const f = factorOf(b.market);
      return {
        market: b.market,
        currency: b.currency,
        factor: f,
        accounts: b.numClients,
        holdings: b.numHoldings,
        marketValue: b.holdingsValue,
        cash: b.totalCash,
        // The book's AUM: holdings and cash.
        portfolioValue: b.totalAUM,
        marketValueBase: b.holdingsValue * f,
        cashBase: b.totalCash * f,
        portfolioValueBase: b.totalAUM * f,
        weight: 0,
      };
    });
    // AUM is holdings plus cash, as on each book's own dashboard.
    const holdingsValue = split.reduce((s, b) => s + b.marketValueBase, 0);
    const totalCash = split.reduce((s, b) => s + b.cashBase, 0);
    const totalAUM = holdingsValue + totalCash;
    for (const b of split) b.weight = totalAUM > 0 ? b.portfolioValueBase / totalAUM : 0;

    // Movers: the % is the security's own, so it needs no conversion; the
    // price stays in the security's currency and says which.
    const movers = books.flatMap((b) =>
      [...b.topGainers, ...b.topLosers].map((m) => ({
        ...m,
        market: b.market,
        currency: b.currency,
        marketValue: m.marketValue * factorOf(b.market),
      })),
    );
    const ranked = [...movers].sort((a, b) => b.changePercent - a.changePercent);

    const topHoldings = books
      .flatMap((b) =>
        b.topHoldings.map((h) => ({
          ...h,
          market: b.market,
          currency: b.currency,
          nativeMarketValue: h.marketValue,
          marketValue: h.marketValue * factorOf(b.market),
          weight: 0,
        })),
      )
      .sort((a, b) => b.marketValue - a.marketValue);
    for (const h of topHoldings) h.weight = totalAUM > 0 ? h.marketValue / totalAUM : 0;

    return {
      view: 'GLOBAL' as const,
      baseCurrency: base,
      currency: base,
      fx,
      totalAUM,
      holdingsValue,
      totalCash,
      numClients: split.reduce((s, b) => s + b.accounts, 0),
      numHoldings: split.reduce((s, b) => s + b.holdings, 0),
      books: split,
      topGainers: ranked.filter((m) => m.changePercent > 0).slice(0, 3),
      topLosers: ranked
        .filter((m) => m.changePercent < 0)
        .reverse()
        .slice(0, 3),
      sectorAllocation: mergeSectorSlices(
        books.map((b) => ({ slices: b.sectorAllocation, factor: factorOf(b.market) })),
      ),
      topHoldings,
      clientMovers: books
        .flatMap((b) =>
          b.clientMovers.map((c) => ({
            ...c,
            market: b.market,
            currency: b.currency,
            marketValue: c.marketValue * factorOf(b.market),
          })),
        )
        .sort((a, b) => b.changePercent - a.changePercent),
    };
  }

  /** Both books' index strips (each in its own currency) and the commodities once. */
  async marketOverview(actor: Actor) {
    const markets = this.allowedMarkets(actor);
    const strips = await Promise.all(markets.map((m) => this.dashboard.marketOverview(m)));
    const seen = new Set<string>();
    return strips.flat().filter((q) => (seen.has(q.symbol) ? false : (seen.add(q.symbol), true)));
  }

  // ── Holdings ──────────────────────────────────────────────────────────────

  /**
   * The subject's positions across both books, each valued at its live price
   * in its own currency and converted at today's spot rate.
   *
   * Merged by symbol WITHIN a book (cost blended Σ(qty × avgCost) ÷ Σ(qty),
   * as the household roll-up does). A symbol is never merged across books: an
   * Indian and a US listing are different securities priced in different
   * currencies.
   *
   * Unrealised P&L is reported in the security's own currency and translated
   * at today's rate. It is the asset P&L; the currency's contribution needs
   * the date of every purchase and is on the Performance sheet, which has them.
   */
  async holdingsView(base: BaseCurrency, ref: SubjectRef, actor: Actor) {
    const [fx, subject] = await Promise.all([this.fx.latest(), this.resolveSubject(ref, actor)]);
    const factorOf = this.factorFor(base, fx);
    const ids = new Set(subject.clients.map((c) => c.id));
    const clientMarket = new Map(subject.clients.map((c) => [c.id, c.market]));

    const rows = ids.size
      ? (await this.holdings.findAll(undefined, actor)).filter((h) => ids.has(h.clientId))
      : [];

    type Merged = {
      key: string;
      ticker: string;
      displayTicker: string;
      company: string;
      sector: string;
      industry: string;
      assetCategory: string | null;
      instrumentType: string | null;
      market: Market;
      currency: string;
      quantity: number;
      invested: number;
      currentPrice: number;
      marketValue: number;
      realizedPnL: number;
      priceFetchFailed: boolean;
      holders: Array<{ clientId: string; clientName: string; quantity: number; marketValue: number }>;
    };
    const merged = new Map<string, Merged>();
    const nameOf = new Map(subject.clients.map((c) => [c.id, c.name]));

    for (const h of rows) {
      if (Math.abs(h.quantity) <= CLOSED_POSITION_EPSILON) continue;
      const market = clientMarket.get(h.clientId)!;
      const key = `${market}:${h.ticker}`;
      const marketValue = h.quantity * h.currentPrice;
      const cur: Merged = merged.get(key) ?? {
        key,
        ticker: h.ticker,
        displayTicker: displaySymbol(h.ticker),
        company: h.company,
        sector: h.sector || 'Uncategorized',
        industry: h.industry || 'Unclassified',
        assetCategory: (h.assetCategory as string | null) ?? null,
        instrumentType: (h.instrumentType as string | null) ?? null,
        market,
        currency: currencyForMarket(market),
        quantity: 0,
        invested: 0,
        currentPrice: h.currentPrice,
        marketValue: 0,
        realizedPnL: 0,
        priceFetchFailed: false,
        holders: [],
      };
      cur.quantity += h.quantity;
      cur.invested += h.quantity * h.averageCost;
      cur.marketValue += marketValue;
      cur.realizedPnL += h.realizedPnL ?? 0;
      cur.currentPrice = h.currentPrice;
      cur.priceFetchFailed ||= !!h.priceFetchFailed;
      cur.holders.push({
        clientId: h.clientId,
        clientName: nameOf.get(h.clientId) ?? 'Unknown',
        quantity: h.quantity,
        marketValue,
      });
      merged.set(key, cur);
    }

    const positions = [...merged.values()]
      .map((p) => {
        const f = factorOf(p.market);
        const unrealizedPnL = p.marketValue - p.invested;
        return {
          key: p.key,
          ticker: p.ticker,
          displayTicker: p.displayTicker,
          company: p.company,
          sector: p.sector,
          industry: p.industry,
          assetCategory: p.assetCategory,
          instrumentType: p.instrumentType,
          market: p.market,
          currency: p.currency,
          quantity: p.quantity,
          averageCost: p.quantity !== 0 ? p.invested / p.quantity : 0,
          currentPrice: p.currentPrice,
          marketValue: p.marketValue,
          costBasis: p.invested,
          unrealizedPnL,
          unrealizedPnLPercent: p.invested !== 0 ? (unrealizedPnL / p.invested) * 100 : 0,
          realizedPnL: p.realizedPnL,
          marketValueBase: p.marketValue * f,
          unrealizedPnLBase: unrealizedPnL * f,
          accounts: p.holders.length,
          priceFetchFailed: p.priceFetchFailed,
          holders: p.holders
            .map((x) => ({ ...x, marketValueBase: x.marketValue * f }))
            .sort((a, b) => b.marketValue - a.marketValue),
        };
      })
      .sort((a, b) => b.marketValueBase - a.marketValueBase);

    const books: BookSplit[] = ALL_MARKETS.map((market) => {
      const f = factorOf(market);
      const accounts = subject.clients.filter((c) => c.market === market);
      const marketValue = positions.filter((p) => p.market === market).reduce((s, p) => s + p.marketValue, 0);
      const cash = accounts.reduce((s, c) => s + c.cashBalance, 0);
      return {
        market,
        currency: currencyForMarket(market),
        factor: f,
        accounts: accounts.length,
        marketValue,
        cash,
        portfolioValue: marketValue + cash,
        marketValueBase: marketValue * f,
        cashBase: cash * f,
        portfolioValueBase: (marketValue + cash) * f,
        weight: 0,
      };
    }).filter((b) => b.accounts > 0);
    const portfolioValue = books.reduce((s, b) => s + b.portfolioValueBase, 0);
    for (const b of books) b.weight = portfolioValue > 0 ? b.portfolioValueBase / portfolioValue : 0;

    return {
      baseCurrency: base,
      currency: base,
      fx,
      subject: { kind: subject.kind, id: subject.id, name: subject.name },
      accounts: subject.clients.map((c) => ({
        id: c.id,
        name: c.name,
        market: c.market,
        currency: currencyForMarket(c.market),
        cash: c.cashBalance,
        cashBase: c.cashBalance * factorOf(c.market),
      })),
      books,
      positions,
      totals: {
        marketValue: books.reduce((s, b) => s + b.marketValueBase, 0),
        cash: books.reduce((s, b) => s + b.cashBase, 0),
        portfolioValue,
        unrealizedPnL: positions.reduce((s, p) => s + p.unrealizedPnLBase, 0),
      },
    };
  }

  // ── Performance ───────────────────────────────────────────────────────────

  /** The periods the subject can be measured over, on the base currency's calendar. */
  async periods(base: BaseCurrency, ref: SubjectRef, actor: Actor) {
    const subject = await this.resolveSubject(ref, actor);
    return availablePeriods(new Date(), baseMarketFor(base), (await loadSubjectInception(this.prisma, subject.clients)).floor);
  }

  /** The subject's own start, for resolvePeriod's inception clamp. */
  async inceptionFor(ref: SubjectRef, actor: Actor): Promise<Date | undefined> {
    return (await loadSubjectInception(this.prisma, (await this.resolveSubject(ref, actor)).clients)).floor;
  }

  /**
   * The subject's money-weighted return in the base currency over `resolved`,
   * split into asset return and FX effect, with the household benchmark of
   * the base currency's book priced on the same base-currency flows.
   *
   * Treated as ONE account across every book, exactly as a household is
   * within one: one XIRR over the merged, converted flows, never an average of
   * the parts (see FamilyPerformanceService).
   */
  async periodReturn(
    base: BaseCurrency,
    ref: SubjectRef,
    resolved: ResolvedPeriod,
    actor: Actor,
    benchmarkOverride?: string,
    scope: AssetScope = 'ALL',
  ) {
    const subject = await this.resolveSubject(ref, actor);
    const { from, to } = resolved;
    const baseMarket = baseMarketFor(base);
    const periodDays = Math.max(1, Math.round((to.getTime() - from.getTime()) / 86_400_000));

    const override = benchmarkOverride?.trim().toUpperCase() || undefined;
    if (override && !benchmarksFor(baseMarket).some((b) => b.code === override)) {
      throw new BadRequestException(
        `${override} is not a ${base} benchmark. Choose one of: ${benchmarksFor(baseMarket)
          .map((b) => b.code)
          .join(', ')}`,
      );
    }

    // Each account in its own currency, by the household engine's own measure.
    const funding = await loadAccountFunding(this.prisma, subject.clients.map((c) => c.id), scope);
    const measured = await Promise.all(
      subject.clients.map((c) => this.familyPerformance.measureAccount(c, from, to, scope, funding.get(c.id))),
    );
    const accounts: ConsolidatedAccount[] = measured.map((m) => ({
      ...m,
      currency: currencyForMarket(m.client.market),
    }));

    const lateEntrants = measured
      .map((m) => ({ m, entryDate: lateEntrantDate({ ...m, createdAt: m.client.createdAt }, from, to) }))
      .filter((x): x is { m: (typeof measured)[number]; entryDate: Date } => x.entryDate !== null)
      .map(({ m, entryDate }) => ({ clientId: m.client.id, clientName: m.client.name, entryDate }));

    // Every date a rate is needed for, looked up in one pass.
    const rateOn = await this.fx.lookup([from, to, ...accounts.flatMap((a) => a.flows.map((f) => f.date))]);
    const factorAt = (currency: string, date: Date) => conversionFactor(currency, base, rateOn(date).rate);
    const opening = rateOn(from);
    const closing = rateOn(to);

    const attribution = attributeCurrency(accounts, lateEntrants, factorAt, from, to);
    const benchmark: BenchmarkWindowResult | null = subject.clients.length
      ? await this.benchmarkHistory.windowReturn(override, null, attribution.flows, to, baseMarket)
      : null;
    const assignedBenchmarkCode = override
      ? await this.benchmarkHistory.resolveCode(null, baseMarket)
      : benchmark?.code ?? null;

    const { total, asset } = attribution;
    const members: ConsolidatedMember[] = consolidatedMembers(
      accounts,
      attribution.spot,
      lateEntrants,
      from,
      to,
      attribution.closingValue,
    );

    // Each book on its own: its own-currency return and its base-currency one.
    const books = ALL_MARKETS.map((market) => {
      const own = accounts.filter((a) => (a.client as SubjectClient).market === market);
      if (!own.length) return null;
      const ownEntrants = lateEntrants.filter((e) => own.some((a) => a.client.id === e.clientId));
      const ownSpot = attribution.spot.filter((a) => own.some((o) => o.client.id === a.client.id));
      const sumOf = (xs: ConsolidatedAccount[], k: 'openingValue' | 'closingValue') =>
        xs.reduce((s, a) => s + a[k], 0);
      const local = solveWindow(
        householdFlows(own, ownEntrants, from, to, sumOf(own, 'openingValue'), sumOf(own, 'closingValue')),
        from,
        to,
        own,
      );
      const spotFlows = householdFlows(
        ownSpot,
        ownEntrants,
        from,
        to,
        sumOf(ownSpot, 'openingValue'),
        sumOf(ownSpot, 'closingValue'),
      );
      const inBase = solveWindow(spotFlows, from, to, ownSpot);
      const netFlowsBase = spotFlows.slice(1, -1).reduce((s, f) => s - f.amount, 0);
      return {
        market,
        currency: currencyForMarket(market),
        accounts: own.length,
        openingValueLocal: sumOf(own, 'openingValue'),
        closingValueLocal: sumOf(own, 'closingValue'),
        openingValue: sumOf(ownSpot, 'openingValue'),
        closingValue: sumOf(ownSpot, 'closingValue'),
        netFlows: netFlowsBase,
        gain: sumOf(ownSpot, 'closingValue') - sumOf(ownSpot, 'openingValue') - netFlowsBase,
        weight: attribution.closingValue > 0 ? sumOf(ownSpot, 'closingValue') / attribution.closingValue : 0,
        local: pickSolve(local),
        base: pickSolve(inBase),
      };
    }).filter((b): b is NonNullable<typeof b> => b !== null);

    const fxMove = opening.rate > 0 ? closing.rate / opening.rate - 1 : null;

    return {
      // The household sheet's own fields, so the shared headline and
      // reconciliation components render this unchanged.
      familyId: subject.id ?? 'book',
      familyName: subject.name,
      subjectKind: subject.kind,
      market: baseMarket,
      currency: base,
      baseCurrency: base,
      period: resolved.period,
      label: resolved.label,
      from,
      to,
      clampedToInception: resolved.clampedToInception,
      nominalFrom: resolved.nominalFrom,
      daysClamped: resolved.daysClamped,
      openPeriod: resolved.openPeriod,
      periodDays,
      openingValue: attribution.openingValue,
      closingValue: attribution.closingValue,
      netFlows: attribution.netFlows,
      returnPct: total.returnPct,
      annualizedReturnPct: total.annualizedReturnPct,
      xirrGap: total.gap,
      xirrNote: total.note,
      fundedOn: earliestFunding(accounts.map((a) => a.funded ?? null))?.fundedOn ?? null,
      returnReason:
        total.reason ?? (subject.clients.length ? undefined : 'There are no accounts to consolidate.'),
      simpleReturnPct:
        attribution.openingValue > 0
          ? (attribution.closingValue - attribution.openingValue) / attribution.openingValue
          : null,
      benchmark,
      alpha:
        total.returnPct !== null && benchmark?.interim != null ? total.returnPct - benchmark.interim : null,
      annualizedAlpha:
        total.annualizedReturnPct !== null && benchmark?.xirr != null
          ? total.annualizedReturnPct - benchmark.xirr
          : null,
      assignedBenchmarkCode,
      memberCount: members.length,
      members,
      lateEntrants,

      // What the Global view adds.
      currencyAttribution: {
        assetReturnPct: asset.returnPct,
        assetAnnualizedReturnPct: asset.annualizedReturnPct,
        fxEffectPct: attribution.fxEffectPct,
        fxEffectAnnualizedPct: attribution.fxEffectAnnualizedPct,
        gain: attribution.gain,
        assetGain: attribution.assetGain,
        fxGain: attribution.fxGain,
      },
      fx: {
        pair: 'USDINR' as const,
        source: closing.source,
        opening: { rate: opening.rate, rateDate: opening.rateDate, status: opening.status },
        closing: { rate: closing.rate, rateDate: closing.rateDate, status: closing.status },
        /** USD against INR over the window: + means the dollar strengthened. */
        usdChangePct: fxMove,
      },
      books,
    };
  }
}

function pickSolve(s: WindowSolve) {
  return { returnPct: s.returnPct, annualizedReturnPct: s.annualizedReturnPct, reason: s.reason };
}

function asSubjectClient(c: {
  id: string;
  name: string;
  market: string;
  createdAt: Date;
  inceptionDate: Date;
  cashBalance: number;
}): SubjectClient {
  return {
    id: c.id,
    name: c.name,
    market: c.market as Market,
    createdAt: c.createdAt,
    inceptionDate: c.inceptionDate,
    cashBalance: c.cashBalance,
  };
}

/**
 * Merges each book's sector slices into one pie in the base currency.
 *
 * A book's slices carry its own denominator (value ÷ weight), which may
 * include cash; the merged weights divide by the SUM of the converted
 * denominators so the global pie keeps each book's convention.
 */
export function mergeSectorSlices(
  books: Array<{ slices: Array<{ key: string; value: number; weight: number }>; factor: number }>,
): Array<{ key: string; value: number; weight: number }> {
  const values = new Map<string, number>();
  let denominator = 0;
  for (const { slices, factor } of books) {
    const anchor = slices.find((s) => s.weight > 0 && s.value > 0);
    if (anchor) denominator += (anchor.value / anchor.weight) * factor;
    for (const s of slices) values.set(s.key, (values.get(s.key) ?? 0) + s.value * factor);
  }
  return [...values.entries()]
    .map(([key, value]) => ({ key, value, weight: denominator > 0 ? value / denominator : 0 }))
    .sort((a, b) => b.value - a.value);
}
