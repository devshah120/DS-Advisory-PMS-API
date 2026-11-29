import { Body, Controller, Delete, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { Actor } from '../../common/ownership-scope';
import { FxRateService } from './fx-rate.service';
import { ScheduleFaService } from './schedule-fa.service';
import { TaxReferenceService } from './tax-reference.service';

type AuthedRequest = { user: Actor };

/**
 * The tax reports' own routes: Schedule FA, and the two pieces of firm-wide
 * reference data the tax figures rest on — 31-Jan-2018 FMVs and SBI TT rates.
 *
 * The capital-gains statement itself (with Schedule 112A and the tax
 * estimate) stays on ReportsController at /reports/capital-gains/:clientId.
 */
@Controller('reports')
@UseGuards(JwtAuthGuard)
export class TaxReportsController {
  constructor(
    private scheduleFa: ScheduleFaService,
    private fxRates: FxRateService,
    private reference: TaxReferenceService,
  ) {}

  /**
   * Table A3 for one US-book client. `?year=2026` is the CALENDAR year;
   * omitted means the current one (provisional until 31-December).
   */
  @Get('schedule-fa/:clientId')
  scheduleFaReport(
    @Param('clientId') clientId: string,
    @Req() req: AuthedRequest,
    @Query('year') year?: string,
  ) {
    const parsed = year ? Number(year) : undefined;
    return this.scheduleFa.forClient(
      clientId,
      req.user,
      parsed !== undefined && Number.isInteger(parsed) ? parsed : undefined,
    );
  }

  /** Every 31-Jan-2018 FMV on file. */
  @Get('tax/fmv-2018')
  listFmv() {
    return this.reference.listFmv();
  }

  /** Sets one symbol's FMV. Body: `{ symbol: "RELIANCE.NS", fmv: 961.5 }`. */
  @Put('tax/fmv-2018')
  setFmv(@Req() req: AuthedRequest, @Body() body: { symbol?: unknown; fmv?: unknown }) {
    return this.reference.setFmv(req.user, body?.symbol, body?.fmv);
  }

  @Delete('tax/fmv-2018/:symbol')
  deleteFmv(@Req() req: AuthedRequest, @Param('symbol') symbol: string) {
    return this.reference.deleteFmv(req.user, symbol);
  }

  /** How far the stored SBI card runs, for the Schedule FA status line. */
  @Get('fx/usd-inr/status')
  fxStatus() {
    return this.fxRates.status();
  }

  /** `?from=2026-01-01&to=2026-12-31` — the stored cards in a window. */
  @Get('fx/usd-inr')
  fxRange(@Query('from') from: string, @Query('to') to: string) {
    return this.fxRates.range(from, to);
  }

  /** Pulls any new cards from the archive now, rather than on the next lookup. */
  @Post('fx/usd-inr/sync')
  fxSync(@Req() req: AuthedRequest) {
    this.reference.assertCanEdit(req.user);
    return this.fxRates.sync();
  }

  /** A card the archive lacks, entered by hand. Body: `{ rate: 83.12 }`. */
  @Put('fx/usd-inr/:date')
  fxManual(
    @Req() req: AuthedRequest,
    @Param('date') date: string,
    @Body() body: { rate?: unknown },
  ) {
    this.reference.assertCanEdit(req.user);
    return this.fxRates.setManual(date, Number(body?.rate));
  }
}
