import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Logger,
  Param,
  Post,
  Put,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../../common/auth/roles.guard';
import { Actor } from '../../common/ownership-scope';
import { AuditService } from '../../audit/audit.service';
import { AutoBookDto, IgnoreTradesDto, SaveConnectionDto, SetSymbolDto, TradeKeysDto } from './zerodha.dto';
import { LoginError, ZerodhaService } from './zerodha.service';

type AuthedRequest = { user: Actor };

/** A year of heavy trading is a few thousand lines. */
const MAX_TRADEBOOK_BYTES = 5 * 1024 * 1024;

/** Staff only, like the reconciliation it feeds: a client must not book trades into its own book. */
@Controller('broker/zerodha')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN, Role.ADMIN, Role.PORTFOLIO_MANAGER, Role.RESEARCH_ANALYST)
export class ZerodhaController {
  constructor(
    private zerodha: ZerodhaService,
    private audit: AuditService,
  ) {}

  @Get()
  overview(@Req() req: AuthedRequest) {
    return this.zerodha.overview(req.user);
  }

  @Get(':clientId')
  detail(@Param('clientId') clientId: string, @Req() req: AuthedRequest) {
    return this.zerodha.detail(clientId, req.user);
  }

  @Put(':clientId')
  save(@Param('clientId') clientId: string, @Body() dto: SaveConnectionDto, @Req() req: AuthedRequest) {
    return this.zerodha.save(clientId, dto, req.user);
  }

  @Delete(':clientId')
  disconnect(@Param('clientId') clientId: string, @Req() req: AuthedRequest) {
    return this.zerodha.disconnect(clientId, req.user);
  }

  @Put(':clientId/auto-book')
  autoBook(@Param('clientId') clientId: string, @Body() dto: AutoBookDto, @Req() req: AuthedRequest) {
    return this.zerodha.setAutoBook(clientId, dto.autoBook, req.user);
  }

  @Post(':clientId/sync')
  sync(@Param('clientId') clientId: string, @Req() req: AuthedRequest) {
    return this.zerodha.sync(clientId, req.user);
  }

  @Post(':clientId/recheck')
  recheck(@Param('clientId') clientId: string, @Req() req: AuthedRequest) {
    return this.zerodha.recheck(clientId, req.user);
  }

  @Post(':clientId/tradebook')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_TRADEBOOK_BYTES } }))
  tradebook(
    @Param('clientId') clientId: string,
    @Req() req: AuthedRequest,
    @UploadedFile() file?: { buffer: Buffer; originalname: string },
  ) {
    if (!file) throw new BadRequestException('No file uploaded (expected field "file")');
    return this.zerodha.importTradebook(clientId, file.buffer, file.originalname, req.user);
  }

  @Post(':clientId/book')
  async book(@Param('clientId') clientId: string, @Body() dto: TradeKeysDto, @Req() req: AuthedRequest) {
    const result = await this.zerodha.book(clientId, dto.keys, req.user);
    // `detail` is the whole sync screen; the audit line keeps only the outcome.
    const { detail: _detail, ...outcome } = (result ?? {}) as Record<string, unknown>;
    await this.audit.recordImport(req.user, 'Zerodha trade booking', outcome, { clientId });
    return result;
  }

  @Post(':clientId/ignore')
  ignore(@Param('clientId') clientId: string, @Body() dto: IgnoreTradesDto, @Req() req: AuthedRequest) {
    return this.zerodha.ignore(clientId, dto.keys, dto.ignored, req.user);
  }

  @Post(':clientId/symbol')
  symbol(@Param('clientId') clientId: string, @Body() dto: SetSymbolDto, @Req() req: AuthedRequest) {
    return this.zerodha.setSymbol(clientId, dto.key, dto.symbol, req.user);
  }
}

/** Both arguments are fixed texts of ours; nothing from the request is ever printed. */
const page = (title: string, text: string) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;color:#1B365D;background:#F5F7FA;margin:0;display:grid;place-items:center;min-height:100vh}
main{background:#fff;border:1px solid #DDE3EA;border-radius:12px;padding:28px;margin:16px;max-width:400px}h1{font-size:20px;margin:0 0 8px}p{margin:0;color:#44546A}</style>
</head><body><main><h1>${title}</h1><p>${text}</p></main></body></html>`;

/**
 * Where Zerodha sends the browser after a login. Public, because the person
 * logging in is usually the client on their own phone, with no Orbit360 account.
 * See ZerodhaService.signState for what makes that safe.
 */
@Controller('broker/zerodha-callback')
export class ZerodhaCallbackController {
  private readonly logger = new Logger(ZerodhaCallbackController.name);

  constructor(private zerodha: ZerodhaService) {}

  @Get()
  @Header('Content-Type', 'text/html; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  @Header('Referrer-Policy', 'no-referrer')
  async callback(@Query('state') state?: string, @Query('request_token') token?: string): Promise<string> {
    if (typeof state !== 'string' || typeof token !== 'string' || !state || !token) {
      return page('Login not completed', 'Please open the login link again.');
    }
    try {
      await this.zerodha.completeLogin(state, token);
      return page('Connected', 'Your holdings and trades are being read for today. You can close this page.');
    } catch (error) {
      if (error instanceof LoginError) return page('Login not completed', error.message);
      this.logger.error(error);
      return page('Login not completed', 'Please try again in a few minutes.');
    }
  }
}
