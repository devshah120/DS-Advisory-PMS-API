import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { parseMarket } from '../common/market-scope';
import { Actor } from '../common/ownership-scope';
import { PortfolioSummaryService } from './portfolio-summary.service';

@Controller('portfolio')
@UseGuards(JwtAuthGuard)
export class PortfolioSummaryController {
  constructor(private summaries: PortfolioSummaryService) {}

  /** Invested value, cash, total AUM, cost and P&L for one book, with each account's own. */
  @Get('summary')
  summary(@Req() req: { user: Actor }, @Query('market') market?: string) {
    return this.summaries.getPortfolioSummary(parseMarket(market), req.user);
  }
}
