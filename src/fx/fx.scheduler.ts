import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { FxSpotService } from './fx-spot.service';
import { FxRateService } from '../reports/tax/fx-rate.service';

/**
 * The nightly FX job: both USD/INR series brought up to date once a day.
 *
 *   - Spot (`USDINR=X` price bars) values the Global Consolidated view. Before
 *     this job it was only filled when a benchmark or report happened to ask
 *     for a date, so it could sit weeks behind.
 *   - The SBI TT buying card (`fx_rates`) is the tax rate. It already syncs
 *     lazily when a tax report finds the table behind; running it nightly too
 *     means the first report of the morning does not pay for the download.
 *
 * 21:00 IST: after SBI's card for the day is out and after the Indian close.
 * Each half fails on its own — a GitHub outage must not stop the spot refresh.
 */
@Injectable()
export class FxScheduler {
  private readonly logger = new Logger(FxScheduler.name);

  constructor(
    private spot: FxSpotService,
    private sbi: FxRateService,
  ) {}

  @Cron('0 0 21 * * *', { name: 'fx-nightly', timeZone: 'Asia/Kolkata' })
  async nightly(): Promise<void> {
    try {
      await this.spot.refresh();
    } catch (error) {
      this.logger.warn(`USD/INR spot refresh failed: ${(error as Error).message}`);
    }
    try {
      const result = await this.sbi.sync();
      this.logger.log(`SBI TT cards: ${result.added} added, latest ${result.latestDate ?? 'none'}`);
    } catch (error) {
      this.logger.warn(`SBI TT card sync failed: ${(error as Error).message}`);
    }
  }
}
