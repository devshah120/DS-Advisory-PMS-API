import { BadRequestException, Controller, Get, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { FxSpotService } from './fx-spot.service';
import { FxRateService } from '../reports/tax/fx-rate.service';
import { TRADE_CURRENCIES } from '../common/trade-currency';

const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/**
 * The rates figures are converted at: both USD/INR series, for the header and
 * the consolidated sheets to name, and any pair on any date, for booking a
 * trade in a currency that is not the book's. Reference data only:
 * no client data, so nothing to scope.
 */
@Controller('fx')
@UseGuards(JwtAuthGuard)
export class FxController {
  constructor(
    private spot: FxSpotService,
    private sbi: FxRateService,
  ) {}

  /** `date` is YYYY-MM-DD; absent, today or later means the live rate. */
  @Get('rate')
  rate(@Query('from') from = '', @Query('to') to = '', @Query('date') date?: string) {
    const pair = [from, to].map((c) => String(c).trim().toUpperCase());
    const unknown = pair.find((c) => !TRADE_CURRENCIES.has(c));
    if (unknown !== undefined) throw new BadRequestException(`Unknown currency "${unknown}"`);

    const now = new Date();
    let on = now;
    if (date) {
      on = new Date(`${date}T00:00:00.000Z`);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(on.getTime())) {
        throw new BadRequestException('date must be YYYY-MM-DD');
      }
    }
    return this.spot.pair(pair[0], pair[1], on > now ? now : on);
  }

  @Get('usdinr')
  async usdInr() {
    const [spot, sbiLookup] = await Promise.all([
      this.spot.latest(),
      this.sbi.lookup(todayIst()).catch((): null => null),
    ]);
    const card = sbiLookup?.(todayIst()) ?? null;
    return {
      spot,
      // The tax rate, shown beside spot so nobody mistakes one for the other.
      sbiTtBuy: card ? { rate: card.rate, rateDate: card.rateDate, source: 'SBI TT buying card' } : null,
    };
  }
}
