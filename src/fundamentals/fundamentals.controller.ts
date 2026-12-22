import { Controller, Get, Post, Param, Query, Req, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../common/auth/roles.guard';
import { FundamentalService } from './fundamental.service';
import { ApiRepository } from './api.repository';
import { RefreshScheduler } from './refresh.scheduler';
import { Actor } from '../common/ownership-scope';

type AuthedRequest = { user: Actor };

/** Super Admin only (user decision 2026-12-22). */
@Controller('fundamentals')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
export class FundamentalsController {
  constructor(
    private fundamentalService: FundamentalService,
    private repository: ApiRepository,
    private refreshScheduler: RefreshScheduler,
  ) {}

  /** Every symbol the engine has fundamentals for, scored under `strategy` (default GARP). Powers the Fundamentals watchlist. */
  @Get()
  list(
    @Req() req: AuthedRequest,
    @Query('strategy') strategy?: string,
    @Query('symbols') symbols?: string,
  ) {
    return this.fundamentalService.list(
      strategy,
      symbols ? symbols.split(',') : undefined,
      req.user,
    );
  }

  /** Every strategy currently authored in ScoringRule — lets the UI populate a strategy switcher without hardcoding the list. */
  @Get('strategies')
  strategies() {
    return this.repository.listStrategies();
  }

  @Get(':symbol')
  getOne(@Param('symbol') symbol: string, @Query('strategy') strategy?: string) {
    return this.fundamentalService.getBySymbol(symbol, strategy);
  }

  /**
   * Manual trigger for the same pipeline the daily cron runs — useful right
   * after adding a new holding/watchlist ticker rather than waiting for 1am.
   *
   * Unscoped by design: it refreshes the shared snapshot table for every
   * manager's universe, like the news and events refreshes. It writes ticker
   * fundamentals, not client data.
   */
  @Post('refresh')
  refresh() {
    return this.refreshScheduler.refreshAll();
  }
}
