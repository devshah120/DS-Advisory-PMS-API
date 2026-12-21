import { Body, Controller, ForbiddenException, Get, Param, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
import { Role } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Actor, clientWhere } from '../common/ownership-scope';
import { PrismaService } from '../common/prisma/prisma.service';
import { parseMarket } from '../common/market-scope';
import { SecurityMasterService } from './securityMasterService';
import { UpdateSecurityDto } from './dto/update-security.dto';

type AuthedRequest = { user: Actor };

/**
 * The Edit Security dialog's endpoints, and the desk's OpenFIGI button.
 *
 * Keyed by SYMBOL, URL-encoded (a CUSIP is plain, but 'M&M.NS' is not). The
 * literal routes sit above ':symbol' so they are not captured as one.
 */
@Controller('securities')
@UseGuards(JwtAuthGuard)
export class SecurityMasterController {
  constructor(
    private securities: SecurityMasterService,
    private prisma: PrismaService,
  ) {}

  /** The dialog's dropdowns: sectors (with custom ones in use), asset classes, cap/types, pricing modes. */
  @Get('options')
  options() {
    return this.securities.options();
  }

  /**
   * Run OpenFIGI over the caller's book: every CUSIP/ISIN still missing a
   * name or sector. The write is firm-wide (a fact about the security), the
   * report lists only the caller's symbols.
   */
  @Post('resolve-identifiers')
  async resolveIdentifiers(@Req() req: AuthedRequest, @Query('market') market?: string) {
    if (String(req.user.role) === Role.VIEWER) throw new ForbiddenException('Client logins cannot resolve securities');
    const rows = await this.prisma.holding.findMany({
      where: { client: { ...clientWhere(req.user), ...(market ? { market: parseMarket(market) } : {}) } },
      select: { ticker: true, quantity: true },
    });
    const symbols = [...new Set(rows.filter((r) => Math.abs(r.quantity) > 1e-9).map((r) => r.ticker))];
    return this.securities.resolveIdentifiers({ symbols, force: true });
  }

  /** A name from OpenFIGI or SEC EDGAR for the dialog to offer. Saves nothing. */
  @Get(':symbol/name-suggestion')
  suggestName(@Param('symbol') symbol: string, @Req() req: AuthedRequest) {
    return this.securities.suggestName(symbol, req.user);
  }

  @Get(':symbol')
  get(@Param('symbol') symbol: string, @Req() req: AuthedRequest) {
    return this.securities.get(symbol, req.user);
  }

  @Put(':symbol')
  update(@Param('symbol') symbol: string, @Body() dto: UpdateSecurityDto, @Req() req: AuthedRequest) {
    return this.securities.update(symbol, dto, req.user);
  }
}
