import { Controller, Get, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { FxSpotService } from './fx-spot.service';
import { FxRateService } from '../reports/tax/fx-rate.service';

const todayIst = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);

/**
 * Both USD/INR rates as they stand, for the header and the consolidated
 * sheets to say which rate a figure was converted at. Reference data only:
 * no client data, so nothing to scope.
 */
@Controller('fx')
@UseGuards(JwtAuthGuard)
export class FxController {
  constructor(
    private spot: FxSpotService,
    private sbi: FxRateService,
  ) {}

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
