import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { PortfolioHistoryService } from './portfolio-history.service';
import { BenchmarkHistoryService, BenchmarkWindowResult } from './benchmark-history.service';
import { CashFlow, capitalStartDate } from '../analytics/calculators/xirr';
import { XirrGap, measureXirr } from '../analytics/calculators/measured-xirr';
import {
  FundedInception,
  LedgerIntegrity,
  combineIntegrity,
  earliestFunding,
} from '../analytics/calculators/ledger-integrity';
import { AccountFunding, loadAccountFunding } from './account-funding';
import { AccountingMethod, isBulkImportClient, valuedWindowFlows } from '../analytics/calculators/flows';
import { AssetScope } from '../common/asset-class';
import { scopeLedger, scopePortfolio } from './asset-scope';
import { ResolvedPeriod } from './periods';
import { Market, benchmarksFor, currencyForMarket } from '../common/market-scope';
import { Actor, assertOwns } from '../common/ownership-scope';
import { homeBookMembers } from '../common/family-book';

/**
 * One account valued at both ends of a window, with its external flows inside
 * it, all in the account's own currency. The input to the household engine
 * (and, converted, to the Global Consolidated one).
 */
export interface MeasuredAccount<C extends { id: string; name: string } = { id: string; name: string; createdAt?: Date | null }> {
  client: C;
  openingValue: number;
  closingValue: number;
  flows: CashFlow[];
  /** When the account's money arrived, and how much of its book the ledger explains. */
  funded?: FundedInception | null;
  integrity?: LedgerIntegrity;
}

/**
 * One member account's contribution to the household figure.
 *
 * Reported alongside the household number rather than instead of it: the
 * aggregate answers "how is this family doing", and this table answers the
 * immediate follow-up, "which account moved it". Each member's `returnPct` is
 * that account measured on its own — the same figure its own client sheet
 * shows — so a reader can cross-check a member row against the individual page
 * and get the same number back.
 */
export interface FamilyMemberPerformance {
  clientId: string;
  clientName: string;

  openingValue: number;
  closingValue: number;
  netFlows: number;

  /**
   * The account's own period money-weighted return, or null when it cannot be
   * solved for this member alone.
   *
   * An account funded mid-window (zero opening, first purchase inside it) IS
   * measured: its return runs from the day its capital arrived, so a single
   * deposit reads exactly gain ÷ capital. Null is reserved for an account with
   * neither an opening value nor a recorded inflow — a late entrant whose
   * balance is imputed at its closing value, which has no return to measure.
   * A null does NOT remove the member from the household total.
   */
  returnPct: number | null;
  /** The same rate per annum. Null when `xirrGap` says why. */
  annualizedReturnPct: number | null;
  xirrGap?: XirrGap | null;
  xirrNote?: string | null;
  returnReason?: string;

  /**
   * What the account gained over the window, net of its own flows — including
   * a late entrant's arriving balance, so member gains sum to the household's.
   */
  gain: number;

  /**
   * Set when this member's measurement window opens later than the
   * household's, because the account itself starts later.
   */
  entryDate?: Date;

  /**
   * When this account's capital first arrived, if after the window opened —
   * its first purchase, or its entry date as a late entrant. Drives the
   * "Since …" label and is the start of its period return.
   */
  sinceDate?: Date;

  /** Share of the household's closing value — what this account is, as a weight. */
  weight: number;
}

export interface FamilyPeriodReturn {
  familyId: string;
  familyName: string;
  market: Market;
  currency: string;

  period: string;
  label: string;
  from: Date;
  to: Date;
  clampedToInception: boolean;
  nominalFrom?: Date;
  daysClamped: number;
  openPeriod: boolean;
  periodDays: number;

  /** Sum over members of their opening value at the window's start. */
  openingValue: number;
  /** Sum over members of their closing value at the window's end. */
  closingValue: number;
  /**
   * Net external money into the HOUSEHOLD over the window.
   *
   * Covers both real member deposits/withdrawals and the arrival of an account
   * that joins mid-window — see `householdFlows`, where the two are
   * deliberately treated as the same kind of event.
   */
  netFlows: number;

  /** THE headline: money-weighted return for the household as one account. */
  returnPct: number | null;
  annualizedReturnPct: number | null;
  /** Why there is no XIRR p.a. (see PeriodReturn.xirrGap), and the same in words. */
  xirrGap?: XirrGap | null;
  xirrNote?: string | null;
  /** The day the household's first account was funded. */
  fundedOn?: Date | null;
  returnReason?: string;
  /** (closing − opening) / opening. A reconciliation line, never the headline. */
  simpleReturnPct: number | null;

  /** The household's index over the same window, priced on the same flows. */
  benchmark: BenchmarkWindowResult | null;
  alpha: number | null;
  /** XIRR p.a. − benchmark XIRR p.a.; the headline alpha on windows of a year or more. */
  annualizedAlpha: number | null;
  /**
   * The household's own index (the members' shared benchmark, else the book
   * default). Differs from `benchmark.code` while comparing against another.
   */
  assignedBenchmarkCode: string | null;

  memberCount: number;
  members: FamilyMemberPerformance[];

  /**
   * Members whose measurement window opens after the household's, with the
   * date each one enters. Surfaced so the sheet can say so in words rather
   * than leaving a reader to wonder why the parts do not look like the whole.
   */
  lateEntrants: Array<{ clientId: string; clientName: string; entryDate: Date }>;
}

/**
 * The date a member joined the household mid-window, or null when it did not.
 *
 * An account with nothing at the window's open but something at its close, and
 * no flow inside the window to explain it, joined mid-window: its balance
 * arrived as capital rather than as return. `createdAt` dates the arrival when
 * it falls inside the window. Exported so the household's security attribution
 * books the same arrival on the same date and its gains still sum to the
 * household's.
 */
export function lateEntrantDate(
  m: { openingValue: number; closingValue: number; flows: ReadonlyArray<unknown>; createdAt?: Date | null },
  from: Date,
  to: Date,
): Date | null {
  if (m.openingValue > 0 || m.closingValue <= 0 || m.flows.length > 0) return null;
  const created = m.createdAt;
  return created && created > from && created < to ? created : null;
}

/**
 * Performance for a FAMILY, computed as though the household were one account.
 *
 * The decision that governs everything here: the household return is solved
 * ONCE, on the household's combined cash-flow series. It is NOT an average of
 * the members' returns, weighted or otherwise.
 *
 * That distinction is not a refinement, it is the difference between a right
 * and a wrong number. A weighted mean of member XIRRs answers no question — it
 * has no reading as a rate of return on the family's money, because each
 * member's rate is already normalised by its own capital and its own timing.
 * Two accounts that each returned 10% do not make a household that returned
 * 10% if one held ten times the capital for half as long. Solving one XIRR
 * over the merged flows is the only construction under which the household
 * figure means what the individual figures mean.
 *
 * MEMBERS THAT START MID-WINDOW. An account that opens after the window does
 * is handled the way the engine already handles any other capital arriving
 * mid-period: it enters the household's flow series as a deposit, dated the
 * day it joins. Nothing is excluded and no window is shortened. This is what
 * "treat the whole family as one account" requires — a household that took on
 * a new account in August has genuinely received money in August, and its
 * return for the quarter should reflect having held that money for part of the
 * quarter rather than all of it. The alternatives (dropping the member, or
 * clamping the whole household back to its latest entrant) would either
 * understate the family's assets or throw away real measured performance from
 * every other account.
 *
 * BENCHMARK. One index for the household, resolved from the family's market —
 * not blended per member. It is priced on the household's own flow series, so
 * the index is bought and sold on exactly the days the family's money moved,
 * including the day a new account joined. Alpha is therefore like-for-like:
 * same money, same days, both sides money-weighted.
 */
@Injectable()
export class FamilyPerformanceService {
  constructor(
    private prisma: PrismaService,
    private history: PortfolioHistoryService,
    private benchmarkHistory: BenchmarkHistoryService,
  ) {}

  async periodReturn(
    familyId: string,
    resolved: ResolvedPeriod,
    actor: Actor,
    /** Compare against this code for this request only. Must be in the family's book. */
    benchmarkOverride?: string,
    /** One sleeve only (see asset-scope.ts); 'ALL' is the whole household. */
    scope: AssetScope = 'ALL',
    /** Every member's funding, when a caller measuring several windows has it. */
    knownFunding?: Map<string, AccountFunding>,
  ): Promise<FamilyPeriodReturn> {
    const family = await this.prisma.family.findUnique({
      where: { id: familyId },
      include: {
        clients: {
          // accountingMethod is selected because it decides which ledger rows
          // are flows for this member's window - a transactional book's BUYs,
          // a cash-flow book's deposits. See buildWindowFlows.
          select: {
            id: true,
            name: true,
            market: true,
            createdAt: true,
            benchmarkId: true,
            accountingMethod: true,
          },
          orderBy: { name: 'asc' },
        },
      },
    });
    // Same 404-for-absent-and-for-someone-else's rule as the other family
    // routes: a household's performance discloses its member roster.
    assertOwns(actor, family, 'Family');
    if (!family) throw new NotFoundException(`Family ${familyId} not found`);

    // This sheet is in the home book's currency, so it measures the home-book
    // members only. A household spanning both books is measured whole, in a
    // base currency, by the Global Consolidated sheet (common/family-book.ts).
    family.clients = homeBookMembers(family, family.clients);

    const { from, to } = resolved;
    const market = family.market as Market;
    const periodDays = Math.max(1, Math.round((to.getTime() - from.getTime()) / 86_400_000));

    const override = benchmarkOverride?.trim().toUpperCase() || undefined;
    if (override && !benchmarksFor(market).some((b) => b.code === override)) {
      throw new BadRequestException(
        `${override} is not a benchmark in the ${market} book. Choose one of: ${benchmarksFor(market)
          .map((b) => b.code)
          .join(', ')}`,
      );
    }

    if (family.clients.length === 0) {
      return this.emptyHousehold(family, resolved, periodDays, market);
    }

    // Value every member at both ends of the window, in parallel. Each call
    // goes through the same snapshot-first / reconstruct-fallback path a single
    // client's sheet uses, so a member's contribution here and that member's
    // own page are answered by the same code rather than by two engines.
    const funding = knownFunding ?? (await loadAccountFunding(this.prisma, family.clients.map((c) => c.id), scope));
    const measured = await Promise.all(
      family.clients.map((c) => this.measureAccount(c, from, to, scope, funding.get(c.id))),
    );

    const openingValue = measured.reduce((s, m) => s + m.openingValue, 0);
    const closingValue = measured.reduce((s, m) => s + m.closingValue, 0);

    /**
     * An account with nothing at the window's open but something at its close,
     * and no deposit inside the window to explain it, joined the household
     * mid-window. Its balance arrived as capital rather than as return, so it
     * is carried into the flow series as a deposit on its entry date.
     *
     * `createdAt` supplies that date when it falls inside the window — the
     * account record's own start is the best evidence available of when the
     * money joined. Where it does not, the account is left as an ordinary
     * zero-opening member, which credits the household with having held the
     * money for the whole window: the conservative direction, understating the
     * return rather than flattering it.
     */
    const lateEntrants: FamilyPeriodReturn['lateEntrants'] = [];
    for (const m of measured) {
      const entryDate = lateEntrantDate({ ...m, createdAt: m.client.createdAt }, from, to);
      if (entryDate) {
        lateEntrants.push({ clientId: m.client.id, clientName: m.client.name, entryDate });
      }
    }

    const flows = householdFlows(measured, lateEntrants, from, to, openingValue, closingValue);

    /**
     * One benchmark for the whole household, taken from the family's book.
     *
     * Deliberately NOT blended across members' individual `benchmarkId`s: the
     * family is being measured as one account, and one account has one index.
     * Where every member already shares the book's default (the Indian book's
     * NIFTY 50) this is the same index each is measured against on its own
     * page, which keeps a member row and the household row comparable.
     */
    const householdId = this.householdBenchmarkId(family.clients);
    const [benchmark, assigned] = await Promise.all([
      this.benchmarkHistory.windowReturn(override, householdId, flows, to, market),
      override
        ? this.benchmarkHistory.resolveCode(householdId, market)
        : Promise.resolve(null),
    ]);
    const assignedBenchmarkCode = override ? assigned : benchmark?.code ?? null;

    // The single-client engine's own helper, so a one-member family reports
    // exactly what that member's own sheet reports.
    const solved = measureXirr(flows, to, {
      openedOn: from,
      fundedOn: earliestFunding(measured.map((m) => m.funded ?? null))?.fundedOn,
      integrity: combineIntegrity(measured),
    });
    const returnPct = solved.periodReturn;
    const annualizedReturnPct = solved.annualized;

    const netFlows = flows.slice(1, -1).reduce((sum, f) => sum - f.amount, 0);

    return {
      familyId: family.id,
      familyName: family.name,
      market,
      currency: currencyForMarket(market),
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
      xirrGap: solved.gap,
      xirrNote: solved.note,
      fundedOn: earliestFunding(measured.map((m) => m.funded ?? null))?.fundedOn ?? null,
      returnReason: solved.solverReason ?? (returnPct === null ? solved.note ?? undefined : undefined),
      simpleReturnPct: openingValue > 0 ? (closingValue - openingValue) / openingValue : null,
      benchmark,
      alpha:
        returnPct !== null && benchmark?.interim != null ? returnPct - benchmark.interim : null,
      annualizedAlpha:
        annualizedReturnPct !== null && benchmark?.xirr != null
          ? annualizedReturnPct - benchmark.xirr
          : null,
      assignedBenchmarkCode,
      memberCount: family.clients.length,
      members: memberRows(measured, lateEntrants, from, to, closingValue),
      lateEntrants,
    };
  }

  /**
   * One account over the window, in its own currency: securities value at both
   * ends and its external flows in between. The household sheet and the Global
   * Consolidated sheet both measure members through this, so an account
   * contributes the same figures to either.
   */
  async measureAccount<C extends { id: string; name: string }>(
    c: C,
    from: Date,
    to: Date,
    scope: AssetScope = 'ALL',
    /** Already loaded by a caller measuring several accounts or windows. */
    knownFunding?: AccountFunding,
  ): Promise<MeasuredAccount<C>> {
    // The cash-flow method is retired product-wide: every member is
    // measured transactionally regardless of what is stored, matching
    // PerformanceService and PerformanceBaselineService. A member left
    // as CASH_FLOW in the database must not compute differently in the
    // household view than on their own Performance page.
    const method: AccountingMethod = 'TRANSACTIONAL';
    const [funding, openPortfolio, closePortfolio, flows] = await Promise.all([
      knownFunding ?? loadAccountFunding(this.prisma, [c.id], scope).then((m) => m.get(c.id)!),
      this.history.getPortfolioAsOf(c.id, from).then((p) => scopePortfolio(p, scope)),
      this.history.getPortfolioAsOf(c.id, to).then((p) => scopePortfolio(p, scope)),
      this.memberFlows(c.id, from, to, method, scope),
    ]);
    return {
      client: c,
      // Securities only, both ends — idle cash has no vote on a reported
      // return. See the long note on PerformanceBaselineService.openingValue:
      // a member's maintained cash balance never reaches the flow series, so
      // leaving it inside the window's valuations made every "set cash" /
      // "add cash" / "withdraw cash" edit register as household performance.
      // The household must obey the same rule as the member's own sheet, or
      // one member topping up their cash would move the family's number.
      openingValue: openPortfolio.holdingsValue,
      closingValue: closePortfolio.holdingsValue,
      flows,
      funded: funding.inception,
      integrity: funding.integrity,
    };
  }

  /**
   * One member's real external flows inside the window.
   *
   * Delegates to the shared `buildWindowFlows` so a member contributes the
   * SAME flows to the household series that its own sheet is solved on - the
   * property the household figure depends on, since it is one XIRR over the
   * merged flows rather than an average of member returns.
   *
   * The method matters: this previously looked only for CASH_DEPOSIT /
   * CASH_WITHDRAWAL rows, which a transactional book never has, so every
   * member contributed an empty flow list and the household's fresh capital
   * was reported as household return. See buildWindowFlows.
   */
  private async memberFlows(
    clientId: string,
    from: Date,
    to: Date,
    method: AccountingMethod,
    scope: AssetScope = 'ALL',
  ): Promise<CashFlow[]> {
    const [rows, baseline] = await Promise.all([
      // No upper bound: valuedWindowFlows applies the valuation bounds, which
      // reach past `to` (see PerformanceBaselineService.windowFlows).
      this.prisma.transaction.findMany({
        where: { clientId, date: { gt: from } },
        orderBy: { date: 'asc' },
      }),
      this.prisma.portfolioBaseline.findUnique({
        where: { clientId },
        select: { baselineDate: true },
      }),
    ]);

    // The import-artifact filter only applies when this member has a STORED
    // baseline on the house date — the same gate the reconstruction that built
    // this member's opening value uses. A member with no row replays onto an
    // empty baseline, so none of their rows duplicate anything. See
    // isBulkImportClient.
    const isHouseBaseline = isBulkImportClient({ baselineDate: baseline?.baselineDate });

    return valuedWindowFlows(scopeLedger(rows, scope), method, from, to, undefined, isHouseBaseline);
  }

  /**
   * The household's benchmark id.
   *
   * The family is one account and gets one index. Where the members agree, it
   * is the index they agree on; where they do not, null hands the choice to
   * `resolveBenchmark`, which returns the family MARKET'S default — the right
   * answer for a household, rather than one member's override imposed on
   * everyone else's money.
   */
  private householdBenchmarkId(clients: Array<{ benchmarkId: string | null }>): string | null {
    const ids = new Set(clients.map((c) => c.benchmarkId).filter(Boolean) as string[]);
    return ids.size === 1 ? [...ids][0] : null;
  }

  private emptyHousehold(
    family: { id: string; name: string },
    resolved: ResolvedPeriod,
    periodDays: number,
    market: Market,
  ): FamilyPeriodReturn {
    return {
      familyId: family.id,
      familyName: family.name,
      market,
      currency: currencyForMarket(market),
      period: resolved.period,
      label: resolved.label,
      from: resolved.from,
      to: resolved.to,
      clampedToInception: resolved.clampedToInception,
      nominalFrom: resolved.nominalFrom,
      daysClamped: resolved.daysClamped,
      openPeriod: resolved.openPeriod,
      periodDays,
      openingValue: 0,
      closingValue: 0,
      netFlows: 0,
      returnPct: null,
      annualizedReturnPct: null,
      returnReason: 'This household has no member accounts yet.',
      simpleReturnPct: null,
      benchmark: null,
      alpha: null,
      annualizedAlpha: null,
      assignedBenchmarkCode: null,
      memberCount: 0,
      members: [],
      lateEntrants: [],
    };
  }
}

/**
 * The household's flow series — the single input the headline is solved on.
 *
 * Built in the same unit-purchase convention the single-client engine uses
 * (money in negative, money out positive):
 *
 *   1. The summed opening value of every member, at the window's start.
 *   2. Every real member deposit/withdrawal inside the window, on its own
 *      date, from every account, merged into ONE series and sorted. This is
 *      the step that makes the household one account: a transfer out of one
 *      member and into another on the same day nets to zero here, which is
 *      right — the family neither gained nor lost money by moving it.
 *   3. The arriving balance of any account that JOINED mid-window, as a
 *      deposit on its entry date. Capital arriving, exactly like (2).
 *   4. The summed closing value of every member, at the window's end.
 */
export function householdFlows(
  measured: Array<{ client: { id: string }; closingValue: number; flows: CashFlow[] }>,
  lateEntrants: FamilyPeriodReturn['lateEntrants'],
  from: Date,
  to: Date,
  openingValue: number,
  closingValue: number,
): CashFlow[] {
  const interior: CashFlow[] = measured.flatMap((m) => m.flows);

  for (const entrant of lateEntrants) {
    const m = measured.find((x) => x.client.id === entrant.clientId);
    if (!m) continue;
    // What the account was worth on the day it joined is not knowable without
    // pricing it on that date; its closing value is the amount that must not
    // be booked as household return, and dating it at entry is what stops the
    // family from counting a new account's whole balance as performance. Any
    // growth it earned after joining is still measured, because it is the
    // difference between this dated deposit and the closing total.
    interior.push({ date: entrant.entryDate, amount: -Math.abs(m.closingValue) });
  }

  interior.sort((a, b) => a.date.getTime() - b.date.getTime());

  return [{ date: from, amount: -openingValue }, ...interior, { date: to, amount: closingValue }];
}

/**
 * Per-member rows for the breakdown table.
 *
 * Each member's own return is solved on that member's own flows — the same
 * construction its individual sheet uses — so the two agree. These do NOT
 * sum or average to the household figure above, and are not meant to: the
 * household is solved on merged flows for the reasons in the class doc. The
 * column that DOES reconcile to the household is `gain`, which sums exactly.
 */
export function memberRows(
  measured: Array<{
    client: { id: string; name: string };
    openingValue: number;
    closingValue: number;
    flows: CashFlow[];
    funded?: FundedInception | null;
    integrity?: LedgerIntegrity;
  }>,
  lateEntrants: FamilyPeriodReturn['lateEntrants'],
  from: Date,
  to: Date,
  householdClosing: number,
): FamilyMemberPerformance[] {
  return measured
    .map((m): FamilyMemberPerformance => {
      const entrant = lateEntrants.find((e) => e.clientId === m.client.id);

      // A late entrant's balance enters the HOUSEHOLD series as a deposit on
      // its entry date (see householdFlows). Its member row books the same
      // arrival as a flow, so its gain is what the household credits it with
      // and the Net Gain column sums exactly to the household's.
      const arrival = entrant ? m.closingValue : 0;
      const netFlows = m.flows.reduce((sum, f) => sum - f.amount, 0) + arrival;
      const gain = m.closingValue - m.openingValue - netFlows;

      const memberFlows: CashFlow[] = [
        ...(m.openingValue > 0 ? [{ date: from, amount: -m.openingValue }] : []),
        ...m.flows,
      ];
      const capitalFrom = capitalStartDate(memberFlows);
      const sinceDate =
        m.openingValue > 0 ? undefined : entrant?.entryDate ?? capitalFrom ?? undefined;

      const base = {
        clientId: m.client.id,
        clientName: m.client.name,
        openingValue: m.openingValue,
        closingValue: m.closingValue,
        netFlows,
        gain,
        entryDate: entrant?.entryDate,
        sinceDate,
        weight: householdClosing > 0 ? m.closingValue / householdClosing : 0,
      };

      // Imputed at its closing value, a late entrant's arrival has no
      // recorded cost to measure growth against — any rate would be invented.
      if (entrant) {
        return {
          ...base,
          returnPct: null,
          annualizedReturnPct: null,
          returnReason: 'Joined the household during this period',
        };
      }
      if (!capitalFrom) {
        return {
          ...base,
          returnPct: null,
          annualizedReturnPct: null,
          returnReason: 'No opening value or capital inflow in this window',
        };
      }

      // Solved from the day this account's capital arrived: the window's
      // start when it had an opening value, its first purchase when it was
      // funded mid-window. A single deposit therefore reads exactly
      // gain ÷ capital, and the figure matches the member's own sheet.
      const solved = measureXirr([...memberFlows, { date: to, amount: m.closingValue }], to, {
        openedOn: m.openingValue > 0 ? from : undefined,
        fundedOn: m.funded?.fundedOn,
        integrity: m.integrity,
      });

      return {
        ...base,
        returnPct: solved.periodReturn,
        annualizedReturnPct: solved.annualized,
        xirrGap: solved.gap,
        xirrNote: solved.note,
        returnReason: solved.solverReason,
      };
    })
    .sort((a, b) => b.closingValue - a.closingValue);
}
