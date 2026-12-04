import { Controller, Get, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../common/auth/roles.guard';
import { Actor } from '../common/ownership-scope';
import { MarketScannerService } from './market-scanner.service';

type AuthedRequest = { user: Actor };

const STAFF = [Role.SUPER_ADMIN, Role.ADMIN, Role.PORTFOLIO_MANAGER, Role.RESEARCH_ANALYST];

@Controller('market-scanner')
@UseGuards(JwtAuthGuard, RolesGuard)
export class MarketScannerController {
  constructor(private scanner: MarketScannerService) {}

  /** The last scan. The market data is everyone's; holders and watchlist are the caller's own. */
  @Get()
  view(@Req() req: AuthedRequest) {
    return this.scanner.view(req.user);
  }

  @Get('refresh')
  status() {
    return this.scanner.refreshStatus();
  }

  /**
   * Fetches any sessions not yet stored and scans again, in the background.
   * Takes no actor: like the event calendar, it writes shared market data only.
   */
  @Post('refresh')
  @Roles(...STAFF)
  @HttpCode(202)
  refresh() {
    void this.scanner.refresh();
    return this.scanner.refreshStatus();
  }
}
