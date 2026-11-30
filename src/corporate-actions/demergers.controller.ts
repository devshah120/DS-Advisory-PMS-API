/**
 * The Event Center's demerger endpoints.
 *
 * On its own `/demergers` prefix rather than under `/corporate-actions`, whose
 * `GET :id` route would otherwise capture `GET /corporate-actions/demergers`.
 *
 * Booking, amending and rolling back are ADMIN-only: a demerger rewrites cost
 * basis and creates positions across every client in the firm (processing is
 * deliberately unscoped, see CorporateActionService.affectedHoldings), so it is
 * a firm-level trigger, not a manager's. Staff may read and preview, but every
 * read is scoped to the caller's own clients: a scheme's ledger spans every
 * manager's book, and listing it whole leaked other managers' client names
 * and share counts into the Event Center.
 */
import { Body, Controller, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../common/auth/roles.guard';
import { parseMarket } from '../common/market-scope';
import { Actor } from '../common/ownership-scope';
import { DemergerService } from './demerger.service';
import { DemergerDto, ExecuteDemergerDto, RollbackDemergerDto } from './dto/demerger.dto';

type AuthedRequest = {
  user: Actor;
  ip?: string;
  headers: Record<string, string | string[] | undefined>;
};

const STAFF = [Role.SUPER_ADMIN, Role.ADMIN, Role.PORTFOLIO_MANAGER, Role.RESEARCH_ANALYST];
const ADMINS = [Role.SUPER_ADMIN, Role.ADMIN];

@Controller('demergers')
@UseGuards(JwtAuthGuard, RolesGuard)
export class DemergersController {
  constructor(private demergers: DemergerService) {}

  @Get()
  @Roles(...STAFF)
  list(@Req() req: AuthedRequest, @Query('market') market?: string) {
    return this.demergers.list(req.user, market ? parseMarket(market) : undefined);
  }

  @Get(':id')
  @Roles(...STAFF)
  detail(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.demergers.detail(id, req.user);
  }

  /** Dry run: findings and every client's lots, nothing written. */
  @Post('preview')
  @Roles(...STAFF)
  preview(@Req() req: AuthedRequest, @Body() dto: DemergerDto) {
    return this.demergers.preview(dto, req.user);
  }

  @Post()
  @Roles(...ADMINS)
  create(@Req() req: AuthedRequest, @Body() dto: ExecuteDemergerDto) {
    return this.demergers.create(dto, req.user, dto.execute ?? true, requestContext(req));
  }

  /** Corrects a demerger's terms: rolls the booking back and re-runs it. */
  @Put(':id')
  @Roles(...ADMINS)
  amend(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: DemergerDto) {
    return this.demergers.amend(id, dto, req.user, requestContext(req));
  }

  @Post(':id/rollback')
  @Roles(...ADMINS)
  rollback(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: RollbackDemergerDto) {
    return this.demergers.rollback(id, req.user, dto.reason, requestContext(req));
  }
}

function requestContext(req: AuthedRequest) {
  const forwarded = req.headers['x-forwarded-for'];
  const ip = Array.isArray(forwarded) ? forwarded[0] : (forwarded ?? req.ip);
  const agent = req.headers['user-agent'];
  return {
    ipAddress: typeof ip === 'string' ? ip.split(',')[0].trim() : null,
    userAgent: Array.isArray(agent) ? agent[0] : (agent ?? null),
  };
}
