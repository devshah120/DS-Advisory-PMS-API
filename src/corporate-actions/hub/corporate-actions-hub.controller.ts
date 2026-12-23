/**
 * The Corporate Actions Hub's routes, on their own prefix so that a name such
 * as "queue" can never be read as an action id.
 *
 * An action applies to every manager's clients, so reviewing, applying and
 * undoing one is for the firm-wide roles. Any staff login may look up its own
 * client: check a security, or bring a newly imported client up to date.
 */
import { Body, Controller, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../../common/auth/roles.guard';
import { AuthedRequest, requestContext } from '../corporate-actions.controller';
import { ApplyDto, ApproveDto, CatchUpDto, CsvDto, EditsDto, ImportCheckDto, ManualEventDto, RejectDto, SyncDto, SyncTickerDto, UndoDto } from './corporate-actions-hub.dto';
import { CorporateActionsHubService } from './corporate-actions-hub.service';

const ADMINS = [Role.SUPER_ADMIN, Role.ADMIN];
const STAFF = [...ADMINS, Role.PORTFOLIO_MANAGER, Role.RESEARCH_ANALYST];

@Controller('corporate-actions-hub')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(...ADMINS)
export class CorporateActionsHubController {
  constructor(private hub: CorporateActionsHubService) {}

  @Get('health')
  health() {
    return this.hub.health();
  }

  @Get('queue')
  queue() {
    return this.hub.queue();
  }

  @Get('history')
  history() {
    return this.hub.history();
  }

  @Get('filings')
  filings(@Query('all') all?: string) {
    return this.hub.filings(all === 'true');
  }

  @Post('sync')
  sync(@Body() dto: SyncDto) {
    return this.hub.startSync(dto.scope);
  }

  @Post('sync/ticker')
  @Roles(...STAFF)
  syncTicker(@Body() dto: SyncTickerDto) {
    return this.hub.syncTicker(dto.symbol);
  }

  @Post('csv')
  csv(@Body() dto: CsvDto) {
    return this.hub.importCsv(dto);
  }

  @Post('events')
  addEvent(@Req() req: AuthedRequest, @Body() dto: ManualEventDto) {
    return this.hub.addEvent(dto, req.user, requestContext(req));
  }

  @Post('filings/:id/dismiss')
  dismissFiling(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.hub.dismissFiling(id, req.user);
  }

  /* ── One client ────────────────────────────────────────────────────────── */

  @Post('import-check')
  @Roles(...STAFF)
  importCheck(@Body() dto: ImportCheckDto) {
    return this.hub.importCheck(dto);
  }

  @Get('catch-up/:clientId')
  @Roles(...STAFF)
  catchUp(@Req() req: AuthedRequest, @Param('clientId') clientId: string) {
    return this.hub.catchUp(clientId, req.user);
  }

  @Post('catch-up')
  @Roles(...STAFF)
  applyCatchUp(@Req() req: AuthedRequest, @Body() dto: CatchUpDto) {
    return this.hub.applyCatchUp(dto, req.user, requestContext(req));
  }

  /* ── One action ────────────────────────────────────────────────────────── */

  @Get(':id')
  detail(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.hub.detail(id, req.user);
  }

  @Patch(':id')
  edit(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: EditsDto) {
    return this.hub.edit(id, dto, req.user, requestContext(req));
  }

  @Post(':id/approve')
  approve(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: ApproveDto) {
    return this.hub.approve(id, dto, req.user, requestContext(req));
  }

  @Post(':id/preview')
  preview(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: ApplyDto) {
    return this.hub.preview(id, dto, req.user);
  }

  @Post(':id/apply')
  apply(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: ApplyDto) {
    return this.hub.apply(id, dto, req.user, requestContext(req));
  }

  @Post(':id/cross-check')
  crossCheck(@Param('id') id: string) {
    return this.hub.crossCheck(id);
  }

  @Post(':id/reject')
  reject(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: RejectDto) {
    return this.hub.reject(id, dto.reason, req.user, requestContext(req));
  }

  @Post(':id/reopen')
  reopen(@Req() req: AuthedRequest, @Param('id') id: string) {
    return this.hub.reopen(id, req.user, requestContext(req));
  }

  @Post(':id/undo-check')
  undoCheck(@Param('id') id: string, @Body() dto: UndoDto) {
    return this.hub.undoCheck(id, dto.clientIds);
  }

  @Post(':id/undo')
  undo(@Req() req: AuthedRequest, @Param('id') id: string, @Body() dto: UndoDto) {
    return this.hub.undo(id, dto.clientIds, req.user, requestContext(req));
  }
}
