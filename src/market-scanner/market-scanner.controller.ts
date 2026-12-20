import { BadRequestException, Controller, Get, HttpCode, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../common/auth/roles.guard';
import { Actor } from '../common/ownership-scope';
import { MarketScannerService } from './market-scanner.service';
import { UsMarketScannerService } from './us-market-scanner.service';

type AuthedRequest = { user: Actor };

const STAFF = [Role.SUPER_ADMIN, Role.ADMIN, Role.PORTFOLIO_MANAGER, Role.RESEARCH_ANALYST];

/**
 * Which scan a request is for. `US` is NYSE and Nasdaq; `IN` or `INDIA` is NSE
 * and BSE. Absent means India, which is what a page built before the US scan
 * asks for. Anything else is refused rather than quietly served the wrong
 * market's stocks.
 */
export function scannerMarket(value: unknown): 'US' | 'INDIA' {
  if (value === undefined || value === null || value === '') return 'INDIA';
  const v = String(value).trim().toUpperCase();
  if (v === 'US') return 'US';
  if (v === 'IN' || v === 'INDIA') return 'INDIA';
  throw new BadRequestException(`Unknown market "${value}": use US or IN`);
}

@Controller('market-scanner')
@UseGuards(JwtAuthGuard, RolesGuard)
export class MarketScannerController {
  constructor(
    private scanner: MarketScannerService,
    private us: UsMarketScannerService,
  ) {}

  /** The last scan. The market data is everyone's; holders and watchlist are the caller's own. */
  @Get()
  view(@Req() req: AuthedRequest, @Query('market') market?: string) {
    return scannerMarket(market) === 'US' ? this.us.view(req.user) : this.scanner.view(req.user);
  }

  @Get('refresh')
  status(@Query('market') market?: string) {
    return scannerMarket(market) === 'US' ? this.us.refreshStatus() : this.scanner.refreshStatus();
  }

  /**
   * Fetches any sessions not yet stored and scans again, in the background.
   * Takes no actor: like the event calendar, it writes shared market data only.
   */
  @Post('refresh')
  @Roles(...STAFF)
  @HttpCode(202)
  refresh(@Query('market') market?: string) {
    const service = scannerMarket(market) === 'US' ? this.us : this.scanner;
    void service.refresh();
    return service.refreshStatus();
  }
}
