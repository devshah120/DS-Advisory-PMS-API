import { BadRequestException, Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Actor } from '../common/ownership-scope';
import { parseAssetScope } from '../common/asset-class';
import { resolvePeriod } from '../portfolio-reconstruction/periods';
import { baseMarketFor, parseBaseCurrency } from '../fx/fx-convert';
import { ConsolidatedService, parseSubject } from './consolidated.service';

type AuthedRequest = { user: Actor };

/**
 * The Global Consolidated view: both books in one base currency.
 *
 *   ?base=INR|USD          the reporting currency (default INR)
 *   ?subject=book          the caller's whole book (every account they can open)
 *           =family:<id>   one household, members from either book
 *           =client:<id>   one account, converted
 */
@Controller('consolidated')
@UseGuards(JwtAuthGuard)
export class ConsolidatedController {
  constructor(private consolidated: ConsolidatedService) {}

  @Get('overview')
  overview(@Req() req: AuthedRequest, @Query('base') base?: string) {
    return this.consolidated.overview(parseBaseCurrency(base), req.user);
  }

  @Get('market-overview')
  marketOverview(@Req() req: AuthedRequest) {
    return this.consolidated.marketOverview(req.user);
  }

  @Get('holdings')
  holdings(@Req() req: AuthedRequest, @Query('base') base?: string, @Query('subject') subject?: string) {
    return this.consolidated.holdingsView(parseBaseCurrency(base), parseSubject(subject), req.user);
  }

  @Get('performance/periods')
  periods(@Req() req: AuthedRequest, @Query('base') base?: string, @Query('subject') subject?: string) {
    return this.consolidated.periods(parseBaseCurrency(base), parseSubject(subject), req.user);
  }

  /** ?period=INCEPTION|QTD|FYTD|… or ?from=&to= — same vocabulary as the household sheet. */
  @Get('performance/return')
  async periodReturn(
    @Req() req: AuthedRequest,
    @Query('base') baseRaw?: string,
    @Query('subject') subjectRaw?: string,
    @Query('period') period?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('benchmark') benchmark?: string,
    @Query('scope') scope?: string,
  ) {
    const base = parseBaseCurrency(baseRaw);
    const subject = parseSubject(subjectRaw);
    const from_ = from ? parseDate(from) : undefined;
    const resolved = resolvePeriod(period ?? (from_ ? 'CUSTOM' : 'INCEPTION'), {
      from: from_,
      to: to ? parseDate(to) : undefined,
      market: baseMarketFor(base),
      clientInception: await this.consolidated.inceptionFor(subject, req.user),
    });
    return this.consolidated.periodReturn(base, subject, resolved, req.user, benchmark, parseAssetScope(scope));
  }
}

function parseDate(raw: string): Date {
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(`Invalid date "${raw}" — expected YYYY-MM-DD`);
  }
  return parsed;
}
