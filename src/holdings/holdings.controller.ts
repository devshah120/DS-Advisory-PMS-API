import {
  Controller,
  Get,
  Post,
  Body,
  Patch,
  Param,
  Delete,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  Query,
  Req,
  Res,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { HoldingsService } from './holdings.service';
import { CreateHoldingDto } from './dto/create-holding.dto';
import { UpdateHoldingDto } from './dto/update-holding.dto';
import { UpdateLotDto } from './dto/update-lot.dto';
import { SetSectorDto } from './dto/set-sector.dto';
import { ClassificationService } from './classification.service';
import { SectorClassifierService } from '../services/sectorClassifierService';
import { ContractNoteService } from './contract-note/contract-note.service';
import { CommitContractNoteDto } from './dto/commit-contract-note.dto';
import { parseMarket } from '../common/market-scope';
import { parseAsOfDate } from '../portfolio-reconstruction/holdings-as-of';
import { Actor } from '../common/ownership-scope';
import { AuditService } from '../audit/audit.service';

type AuthedRequest = { user: Actor };

// A generous ceiling: a bulk position file is small, but this stops an
// oversized upload from being buffered into memory.
const MAX_IMPORT_BYTES = 5 * 1024 * 1024;

// Minimal shape of a Multer memory-storage file. Declared locally so the
// project doesn't need @types/multer just for this one endpoint.
interface UploadedExcel {
  buffer: Buffer;
  originalname: string;
  size: number;
}

@Controller('holdings')
@UseGuards(JwtAuthGuard)
export class HoldingsController {
  constructor(
    private holdingsService: HoldingsService,
    private classification: ClassificationService,
    private sectorClassifier: SectorClassifierService,
    private contractNotes: ContractNoteService,
    private audit: AuditService,
  ) {}

  @Post()
  create(@Body() createHoldingDto: CreateHoldingDto, @Req() req: AuthedRequest) {
    return this.holdingsService.create(createHoldingDto, req.user);
  }

  /**
   * Streams the sample import workbook. Kept above `@Get(':id')` so the literal
   * path isn't captured as an `id`.
   */
  @Get('import/template')
  downloadTemplate(@Res() res: Response) {
    const buffer = this.holdingsService.buildImportTemplate();
    res.set({
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': 'attachment; filename="transactions-import-sample.xlsx"',
      'Content-Length': buffer.length,
    });
    res.end(buffer);
  }

  @Post('import')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_BYTES } }),
  )
  async importHoldings(@Req() req: AuthedRequest, @UploadedFile() file?: UploadedExcel) {
    if (!file) throw new BadRequestException('No file uploaded (expected field "file")');
    // The actor scopes the name→client index the parser resolves rows against,
    // so a blotter naming someone else's client fails that row rather than
    // writing into their book.
    const result = await this.holdingsService.bulkImport(file.buffer, req.user);
    // No clientId: one blotter can name many clients; each row's outcome is kept.
    await this.audit.recordImport(req.user, 'Transaction blotter import', result, { fileName: file.originalname });
    return result;
  }

  /**
   * Reads a broker contract note (PDF) and returns its trades with each ISIN
   * resolved to a symbol. Writes nothing — the user reviews the rows and picks
   * the client, then posts them to `import/contract-note`.
   */
  @Post('import/contract-note/preview')
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: MAX_IMPORT_BYTES } }),
  )
  previewContractNote(
    @Req() req: AuthedRequest,
    @UploadedFile() file?: UploadedExcel,
    @Body('password') password?: string,
  ) {
    if (!file) throw new BadRequestException('No file uploaded (expected field "file")');
    return this.contractNotes.preview(file.buffer, file.originalname, password || undefined, req.user);
  }

  /** Books the reviewed contract-note trades. Already-imported trades are skipped. */
  @Post('import/contract-note')
  async commitContractNote(@Body() dto: CommitContractNoteDto, @Req() req: AuthedRequest) {
    const result = await this.contractNotes.commit(dto, req.user);
    await this.audit.recordImport(req.user, 'Contract note import', result, { clientId: dto.clientId });
    return result;
  }

  @Get()
  findAll(@Req() req: AuthedRequest, @Query('market') market?: string) {
    // Market is unscoped when absent (both books); ownership never is.
    return this.holdingsService.findAll(
      market ? parseMarket(market) : undefined,
      req.user
    );
  }

  @Get('client/:clientId')
  findByClient(@Param('clientId') clientId: string, @Req() req: AuthedRequest) {
    return this.holdingsService.findByClient(clientId, req.user);
  }

  @Get('ticker/:ticker')
  getByTicker(@Param('ticker') ticker: string, @Req() req: AuthedRequest) {
    return this.holdingsService.getByTicker(ticker, req.user);
  }

  @Get('client/:clientId/sectors')
  getSectorExposure(
    @Param('clientId') clientId: string,
    @Req() req: AuthedRequest
  ) {
    return this.holdingsService.getSectorExposure(clientId, req.user);
  }

  @Get('client/:clientId/as-of-date/:date')
  async getPortfolioAsOfDate(
    @Param('clientId') clientId: string,
    @Param('date') dateStr: string,
    @Req() req: AuthedRequest,
  ) {
    return this.holdingsService.getPortfolioAsOfDate(clientId, parseAsOfDate(dateStr), req.user);
  }

  /**
   * Every symbol in the caller's book that still has no sector, largest
   * exposure first, plus the sector vocabulary to choose from.
   *
   * Mounted above `@Get(':id')` so the literal segment is matched as a route
   * rather than swallowed as a holding id.
   */
  @Get('classification/unclassified')
  unclassified(@Req() req: AuthedRequest, @Query('market') market?: string) {
    return this.classification.queue(
      req.user,
      market ? parseMarket(market) : undefined,
    );
  }

  /**
   * Classify one SYMBOL — not one holding row.
   *
   * The decision lands on InstrumentProfile, which every allocation reader
   * already prefers over the Holding row, so it covers every account that holds
   * the symbol today and every account that buys it later.
   */
  @Patch('classification/:symbol/sector')
  setSector(
    @Param('symbol') symbol: string,
    @Body() dto: SetSectorDto,
    @Req() req: AuthedRequest,
  ) {
    return this.classification.setSector(symbol, dto.sector, req.user);
  }

  /**
   * Re-run the automatic classifier over the caller's unmapped symbols
   * (Miscellaneous or no sector) — the Sector Allocation page's
   * "Re-classify Unmapped" button. Manual sectors are never touched.
   */
  @Post('classification/reclassify-unmapped')
  reclassifyUnmapped(@Req() req: AuthedRequest, @Query('market') market?: string) {
    return this.sectorClassifier.reclassifyForActor(
      req.user,
      market ? parseMarket(market) : undefined,
    );
  }

  /**
   * The lot routes sit above `@Get(':id')` so the literal `lots` segment is
   * matched as a route rather than swallowed as a holding id, the same reason
   * `import/template` and `classification/unclassified` are mounted early.
   *
   * Every one of these writes to the transaction ledger and then rebuilds the
   * position from it, because a holding here is a summary of its fills — see
   * the note on updateLot in the service.
   */
  @Post(':id/lots')
  addLot(
    @Param('id') id: string,
    @Body() dto: UpdateLotDto,
    @Req() req: AuthedRequest,
  ) {
    return this.holdingsService.addLot(id, dto, req.user);
  }

  @Patch(':id/lots/:lotId')
  updateLot(
    @Param('id') id: string,
    @Param('lotId') lotId: string,
    @Body() dto: UpdateLotDto,
    @Req() req: AuthedRequest,
  ) {
    return this.holdingsService.updateLot(id, lotId, dto, req.user);
  }

  @Delete(':id/lots/:lotId')
  removeLot(
    @Param('id') id: string,
    @Param('lotId') lotId: string,
    @Req() req: AuthedRequest,
  ) {
    return this.holdingsService.removeLot(id, lotId, req.user);
  }

  @Get(':id')
  findOne(@Param('id') id: string, @Req() req: AuthedRequest) {
    return this.holdingsService.findOne(id, req.user);
  }

  @Patch(':id')
  update(
    @Param('id') id: string,
    @Body() updateHoldingDto: UpdateHoldingDto,
    @Req() req: AuthedRequest
  ) {
    return this.holdingsService.update(id, updateHoldingDto, req.user);
  }

  @Delete(':id')
  remove(@Param('id') id: string, @Req() req: AuthedRequest) {
    return this.holdingsService.remove(id, req.user);
  }
}
