import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { MarketScannerService } from './market-scanner.service';
import { UsMarketScannerService } from './us-market-scanner.service';

/**
 * The nightly scan, at 7 PM IST once the exchanges have published the day.
 *
 * The later runs pick up a file that was late. When nothing is outstanding they
 * cost one request, and re-scan what is stored. Every day of the week, because
 * the exchanges do open on weekends: Budget Sunday (1 Feb 2026) and Diwali
 * Muhurat trading (8 Nov 2026) were both full entries in the price history.
 */
@Injectable()
export class MarketScannerScheduler {
  constructor(
    private scanner: MarketScannerService,
    private us: UsMarketScannerService,
  ) {}

  /**
   * The US scan, after the 4 PM ET close (2:30 AM IST in winter, 1:30 AM in
   * summer). New York time, so daylight saving moves it with the market. The
   * second run catches a bar Yahoo settled late. Weekdays only: NYSE does not
   * open at weekends, and on a holiday the run finds nothing new and rescans.
   */
  @Cron('0 30 16 * * 1-5', { timeZone: 'America/New_York' })
  usClose(): Promise<void> {
    return this.us.refresh();
  }

  @Cron('0 30 18 * * 1-5', { timeZone: 'America/New_York' })
  usLate(): Promise<void> {
    return this.us.refresh();
  }

  @Cron('0 0 19 * * *', { timeZone: 'Asia/Kolkata' })
  evening(): Promise<void> {
    return this.scanner.refresh();
  }

  @Cron('0 0 21,23 * * *', { timeZone: 'Asia/Kolkata' })
  late(): Promise<void> {
    return this.scanner.refresh();
  }
}
