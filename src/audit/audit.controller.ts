import { Controller, Get, Query, Req, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { RequirePermission } from '../common/auth/permissions';
import { Actor } from '../common/ownership-scope';
import { AuditService } from './audit.service';

/** Read-only by construction: there is no write route on the audit trail. */
@Controller('audit-logs')
@UseGuards(JwtAuthGuard)
export class AuditController {
  constructor(private audit: AuditService) {}

  @Get()
  @RequirePermission('audit.read')
  list(
    @Req() req: { user: Actor },
    @Query('action') action?: string,
    @Query('entityType') entityType?: string,
    @Query('clientId') clientId?: string,
    @Query('userId') userId?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.audit.list(req.user, {
      action,
      entityType,
      clientId,
      userId,
      from,
      to,
      page: Number(page) || 1,
      limit: Number(limit) || 50,
    });
  }
}
