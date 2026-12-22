import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Post,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { Actor } from '../../common/ownership-scope';
import { AuditService } from '../../audit/audit.service';
import { CommitMutualFundsDto } from './dto/commit-mutual-funds.dto';
import { ImportMode, MutualFundImportService } from './mutual-fund-import.service';
import { ColumnMapping } from './mf-statement';

type AuthedRequest = { user: Actor };

/** A detailed CAS for a family with years of SIPs runs to a few MB. */
const MAX_STATEMENT_BYTES = 15 * 1024 * 1024;

interface UploadedStatement {
  buffer: Buffer;
  originalname: string;
  mimetype?: string;
  size: number;
}

function parseMapping(raw: unknown): Partial<ColumnMapping> | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' ? (value as Partial<ColumnMapping>) : undefined;
  } catch {
    throw new BadRequestException('mapping must be JSON');
  }
}

@Controller('imports/mutual-funds')
@UseGuards(JwtAuthGuard)
export class MutualFundImportController {
  constructor(
    private imports: MutualFundImportService,
    private audit: AuditService,
  ) {}

  /**
   * Reads any mutual fund statement (CAS PDF, any PDF with a holdings or
   * transaction table, CSV, Excel) and returns its rows resolved to AMFI
   * schemes. Writes nothing. Multipart fields besides `file`:
   *   password  — for an encrypted PDF (a CAS uses the PAN)
   *   mapping   — JSON column mapping, when the reviewer remapped columns
   *   mode      — 'transactions' | 'holdings', overriding detection
   *   clientId  — flags rows already on that client's ledger
   * The file is held in memory for the request only and never stored.
   */
  @Post('preview')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_STATEMENT_BYTES } }))
  preview(
    @Req() req: AuthedRequest,
    @UploadedFile() file?: UploadedStatement,
    @Body('password') password?: string,
    @Body('mapping') mapping?: string,
    @Body('mode') mode?: string,
    @Body('clientId') clientId?: string,
  ) {
    if (!file) throw new BadRequestException('No file uploaded (expected field "file")');
    return this.imports.preview(
      file.buffer,
      file.originalname,
      file.mimetype,
      {
        password: password || undefined,
        mapping: parseMapping(mapping),
        mode: mode === 'transactions' || mode === 'holdings' ? (mode as ImportMode) : undefined,
        clientId: clientId || undefined,
      },
      req.user,
    );
  }

  /** Books the reviewed rows. Rows already on the ledger are skipped. */
  @Post('commit')
  async commit(@Body() dto: CommitMutualFundsDto, @Req() req: AuthedRequest) {
    const result = await this.imports.commit(dto, req.user);
    await this.audit.recordImport(req.user, 'Mutual fund statement import', result, { clientId: dto.clientId });
    return result;
  }

  /** Scheme search for resolving a row by hand: name, ISIN or AMFI code. */
  @Get('schemes')
  schemes(@Query('q') q?: string) {
    return this.imports.searchSchemes(q ?? '');
  }
}
