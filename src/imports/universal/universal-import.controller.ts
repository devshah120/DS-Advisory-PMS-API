import { Body, Controller, Delete, Get, Param, Patch, Post, Query, Req, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../../common/auth/roles.guard';
import { Actor } from '../../common/ownership-scope';
import { CommitImportDto, ImportHistoryQueryDto, PreviewImportDto, RenamePresetDto, SavePresetDto } from './dto/universal-import.dto';
import { ImportHistoryService } from './import-history.service';
import { ImportPresetsService } from './import-presets.service';
import { UniversalImportService } from './universal-import.service';

type AuthedRequest = { user: Actor };

/** Every route ends in booking trades, so none is open to a client login. */
const STAFF = [Role.SUPER_ADMIN, Role.ADMIN, Role.PORTFOLIO_MANAGER, Role.RESEARCH_ANALYST];

@Controller('imports/universal')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(...STAFF)
export class UniversalImportController {
  constructor(
    private imports: UniversalImportService,
    private presets: ImportPresetsService,
    private history: ImportHistoryService,
  ) {}

  /** Matches the mapped rows to clients, securities and the book. Writes nothing. */
  @Post('preview')
  preview(@Body() dto: PreviewImportDto, @Req() req: AuthedRequest) {
    return this.imports.preview(dto, req.user);
  }

  /** Books the rows ticked in the preview, up to 100 a request. */
  @Post('commit')
  commit(@Body() dto: CommitImportDto, @Req() req: AuthedRequest) {
    return this.imports.commit(dto, req.user);
  }

  /** Upload History: past imports, newest first. */
  @Get('history')
  listHistory(@Query() query: ImportHistoryQueryDto, @Req() req: AuthedRequest) {
    return this.history.list({ ...query, clientIds: query.clientIds?.split(',').filter(Boolean) }, req.user);
  }

  /** The rows one import inserted, updated or closed. */
  @Get('history/:id')
  importChanges(@Param('id') id: string, @Req() req: AuthedRequest) {
    return this.history.changes(id, req.user);
  }

  /** What undoing it would do, and anything standing in the way. Writes nothing. */
  @Get('history/:id/undo')
  checkUndo(@Param('id') id: string, @Req() req: AuthedRequest) {
    return this.history.check(id, req.user);
  }

  @Post('history/:id/undo')
  undo(@Param('id') id: string, @Req() req: AuthedRequest) {
    return this.history.rollback(id, req.user);
  }

  @Get('presets')
  listPresets(@Req() req: AuthedRequest) {
    return this.presets.list(req.user);
  }

  @Post('presets')
  savePreset(@Body() dto: SavePresetDto, @Req() req: AuthedRequest) {
    return this.presets.save(dto, req.user);
  }

  @Patch('presets/:id')
  renamePreset(@Param('id') id: string, @Body() dto: RenamePresetDto, @Req() req: AuthedRequest) {
    return this.presets.rename(id, dto.name, req.user);
  }

  @Delete('presets/:id')
  removePreset(@Param('id') id: string, @Req() req: AuthedRequest) {
    return this.presets.remove(id, req.user);
  }
}
