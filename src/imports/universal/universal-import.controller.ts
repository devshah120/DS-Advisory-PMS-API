import { Body, Controller, Delete, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../../common/auth/roles.guard';
import { Actor } from '../../common/ownership-scope';
import { CommitImportDto, PreviewImportDto, RenamePresetDto, SavePresetDto } from './dto/universal-import.dto';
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
