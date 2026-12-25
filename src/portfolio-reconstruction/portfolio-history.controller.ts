import {
  BadRequestException,
  Controller,
  Get,
  Param,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { PortfolioHistoryService } from './portfolio-history.service';
import { PerformanceBaselineService, PerformancePeriod } from './performance-baseline.service';
import { PerformanceInsightsService } from './performance-insights.service';
import { availablePeriods, resolvePeriod } from './periods';
import { Market, parseMarket } from '../common/market-scope';
import { PrismaService } from '../common/prisma/prisma.service';
import { Actor, assertCanAccessClient } from '../common/ownership-scope';
import { parseAssetScope } from '../common/asset-class';
import { SecurityNamesService } from './security-names.service';
import { loadSubjectInception } from './account-funding';

type AuthedRequest = { user: Actor };

/**
 * PART 7 / PART 9's read side: "portfolio as it existed on any date after
 * the baseline", served identically whether a snapshot exists or has to be
 * reconstructed. File export (Excel/PDF) is out of scope for this pass —
 * this controller returns the same DTO an exporter would consume later.
 */
@Controller('clients/:clientId/portfolio-history')
@UseGuards(JwtAuthGuard)
export class PortfolioHistoryController {
  constructor(
    private history: PortfolioHistoryService,
    private performanceBaseline: PerformanceBaselineService,
    private insights: PerformanceInsightsService,
    private prisma: PrismaService,
    private names: SecurityNamesService,
  ) {}

  /**
   * The reporting calendar for a client, taken from the CLIENT RECORD rather
   * than from a `?market=` query param.
   *
   * The param would work, but it can be stale or absent — and getting it wrong
   * is not a cosmetic error: it would report an Indian mandate's Q2 on the
   * calendar quarter, silently mislabelling a statutory FY figure. The client's
   * own market is the fact of the matter, so it is what decides. An explicit
   * param is still honoured as an override for the rare cross-book comparison.
   */
  private async marketFor(clientId: string, override?: string): Promise<Market> {
    if (override) return parseMarket(override);
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { market: true },
    });
    return parseMarket(client?.market);
  }

  /**
   * Where this account's history opens: the day its money arrived (see
   * fundedInception), so a client funded after the house floor (periods.ts) is
   * never credited with, or clamped to, history it cannot have. The typed
   * `Client.inceptionDate` stands in only while the account holds nothing. An
   * account holding positions at the 30-June close opens there.
   */
  private async clientInceptionFor(clientId: string): Promise<Date | undefined> {
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { id: true, inceptionDate: true },
    });
    return client ? (await loadSubjectInception(this.prisma, [client])).floor : undefined;
  }

  /**
   * Every route here is mounted under `clients/:clientId` and serves that
   * mandate's history, so each one gates on ownership first.
   *
   * Checked in the controller rather than in the two services below because
   * both are also driven by the snapshot scheduler, which has no logged-in user
   * — putting the guard here keeps the request path locked without forcing an
   * optional-actor parameter through the reconstruction layer.
   */
  private async assertAccess(clientId: string, actor: Actor) {
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { id: true, ownerId: true },
    });
    assertCanAccessClient(actor, client);
  }

  @Get('as-of/:date')
  async asOf(
    @Param('clientId') clientId: string,
    @Param('date') date: string,
    @Req() req: AuthedRequest,
  ) {
    await this.assertAccess(clientId, req.user);
    const parsed = this.parseDate(date);
    const portfolio = await this.history.getPortfolioAsOf(clientId, parsed);
    return { ...portfolio, positions: await this.names.withNames(portfolio.positions, (p) => p.ticker) };
  }

  /**
   * The period vocabulary the sheet's dropdown renders — inception, the rolling
   * windows, and every quarter from inception to today, newest first. Served
   * from the backend rather than hard-coded in the UI so the list cannot drift
   * from what `resolvePeriod` will actually accept.
   */
  @Get('periods')
  async periods(
    @Param('clientId') clientId: string,
    @Req() req: AuthedRequest,
    @Query('market') market?: string,
  ) {
    await this.assertAccess(clientId, req.user);
    const [resolvedMarket, clientInception] = await Promise.all([
      this.marketFor(clientId, market),
      this.clientInceptionFor(clientId),
    ]);
    return availablePeriods(new Date(), resolvedMarket, clientInception);
  }

  /**
   * ?period=INCEPTION|MTD|QTD|YTD|Q3-CY26|…, or ?from=YYYY-MM-DD&to=YYYY-MM-DD
   * for a custom range.
   *
   * Every window is clamped so it can never open before the LATER of the house
   * floor and this client's own `inceptionDate` (see periods.ts). Returns the
   * opening/closing portfolio value and the simple return over the window, plus
   * the benchmark over the same window.
   */
  @Get('return')
  async periodReturn(
    @Param('clientId') clientId: string,
    @Req() req: AuthedRequest,
    @Query('period') period?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('market') market?: string,
    /** Optional: compare against another benchmark in the client's book (not saved). */
    @Query('benchmark') benchmark?: string,
    /** all | equity | mf — measure the whole book or one sleeve of it. */
    @Query('scope') scope?: string,
  ) {
    await this.assertAccess(clientId, req.user);

    const to_ = to ? this.parseDate(to) : undefined;
    const from_ = from ? this.parseDate(from) : undefined;

    // An explicit ?from= with no ?period= is the custom-range call.
    const code: PerformancePeriod = period ?? (from_ ? 'CUSTOM' : 'INCEPTION');

    const [resolvedMarket, clientInception] = await Promise.all([
      this.marketFor(clientId, market),
      this.clientInceptionFor(clientId),
    ]);

    const resolved = resolvePeriod(code, {
      from: from_,
      to: to_,
      market: resolvedMarket,
      clientInception,
    });
    return this.performanceBaseline.periodReturn(clientId, resolved, benchmark, parseAssetScope(scope));
  }

  /**
   * The multi-period matrix (1M, 3M, 6M, FYTD/YTD, 1Y, 3Y, since inception) to
   * `?asOf=` (default today), against `?benchmark=` or the client's own index.
   * Horizons that reach back before inception come back `available: false`.
   */
  @Get('matrix')
  async matrix(
    @Param('clientId') clientId: string,
    @Req() req: AuthedRequest,
    @Query('asOf') asOf?: string,
    @Query('benchmark') benchmark?: string,
    /** all | equity | mf — measure the whole book or one sleeve of it. */
    @Query('scope') scope?: string,
  ) {
    await this.assertAccess(clientId, req.user);
    const [market, clientInception] = await Promise.all([
      this.marketFor(clientId),
      this.clientInceptionFor(clientId),
    ]);
    return this.insights.clientMatrix(
      clientId,
      asOf ? this.parseDate(asOf) : new Date(),
      market,
      clientInception,
      benchmark,
      parseAssetScope(scope),
    );
  }

  /**
   * Security-level attribution over the same window `return` measures:
   * ?period=… or ?from=&to=. Every security's net gain and its contribution to
   * the book, reconciling to the window's Net Gain.
   */
  @Get('attribution')
  async attribution(
    @Param('clientId') clientId: string,
    @Req() req: AuthedRequest,
    @Query('period') period?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    /** all | equity | mf — measure the whole book or one sleeve of it. */
    @Query('scope') scope?: string,
  ) {
    await this.assertAccess(clientId, req.user);
    const from_ = from ? this.parseDate(from) : undefined;
    const [market, clientInception] = await Promise.all([
      this.marketFor(clientId),
      this.clientInceptionFor(clientId),
    ]);
    const resolved = resolvePeriod(period ?? (from_ ? 'CUSTOM' : 'INCEPTION'), {
      from: from_,
      to: to ? this.parseDate(to) : undefined,
      market,
      clientInception,
    });
    const result = await this.insights.clientAttribution(clientId, resolved, parseAssetScope(scope));
    return {
      ...result,
      rows: await this.names.withNames(result.rows, (r) => r.symbol),
      top: await this.names.withNames(result.top, (r) => r.symbol),
      bottom: await this.names.withNames(result.bottom, (r) => r.symbol),
    };
  }

  /**
   * The cumulative growth-of-100 line over the same window `return` measures,
   * ending on that window's own period return and benchmark.
   */
  @Get('equity-curve')
  async equityCurve(
    @Param('clientId') clientId: string,
    @Req() req: AuthedRequest,
    @Query('period') period?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('benchmark') benchmark?: string,
    /** all | equity | mf — measure the whole book or one sleeve of it. */
    @Query('scope') scope?: string,
  ) {
    await this.assertAccess(clientId, req.user);
    const from_ = from ? this.parseDate(from) : undefined;
    const [market, clientInception] = await Promise.all([
      this.marketFor(clientId),
      this.clientInceptionFor(clientId),
    ]);
    const resolved = resolvePeriod(period ?? (from_ ? 'CUSTOM' : 'INCEPTION'), {
      from: from_,
      to: to ? this.parseDate(to) : undefined,
      market,
      clientInception,
    });
    return this.insights.clientEquityCurve(clientId, resolved, benchmark, parseAssetScope(scope));
  }

  private parseDate(raw: string): Date {
    const parsed = new Date(`${raw}T00:00:00.000Z`);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException(`Invalid date "${raw}" — expected YYYY-MM-DD`);
    }
    return parsed;
  }
}
