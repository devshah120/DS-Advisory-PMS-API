import { Body, Controller, Param, Post, Req, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../common/auth/roles.guard';
import { Actor } from '../common/ownership-scope';
import { ReconciliationService } from './reconciliation.service';
import {
  ReconciliationAdjustmentDto,
  ReconciliationContextDto,
  ReconciliationTradeDto,
} from './dto/reconciliation.dto';

type AuthedRequest = { user: Actor };

/**
 * A client login can read its own book but must not book trades into it from
 * a statement. The fixes are staff-only. Ownership of the mandate is still
 * checked by each write path.
 */
const STAFF = [Role.SUPER_ADMIN, Role.ADMIN, Role.PORTFOLIO_MANAGER, Role.RESEARCH_ANALYST];

@Controller('reconciliation')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(...STAFF)
export class ReconciliationController {
  constructor(private service: ReconciliationService) {}

  /**
   * The Orbit360 side of a reconciliation: the book replayed to `date`, with ISINs,
   * plus symbol mapping and quotes for what the statement lists. POST because
   * the statement's identifiers can run to hundreds and do not fit a URL.
   */
  @Post('client/:clientId/context')
  context(@Param('clientId') clientId: string, @Body() dto: ReconciliationContextDto, @Req() req: AuthedRequest) {
    return this.service.context(clientId, dto, req.user);
  }

  @Post('client/:clientId/trade')
  trade(@Param('clientId') clientId: string, @Body() dto: ReconciliationTradeDto, @Req() req: AuthedRequest) {
    return this.service.recordTrade(clientId, dto, req.user);
  }

  @Post('client/:clientId/adjustment')
  adjustment(
    @Param('clientId') clientId: string,
    @Body() dto: ReconciliationAdjustmentDto,
    @Req() req: AuthedRequest,
  ) {
    return this.service.recordAdjustment(clientId, dto, req.user);
  }
}
