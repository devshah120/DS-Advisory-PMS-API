import { Injectable } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { ZerodhaService } from './zerodha.service';

/**
 * A login covers the whole day, so one in the morning is enough: these runs
 * collect the day's trades after the close. The evening run is a second chance,
 * since Zerodha forgets the trades overnight. Every day of the week, because
 * the exchanges do open on some weekends; with nobody logged in it does nothing.
 */
@Injectable()
export class ZerodhaScheduler {
  constructor(private zerodha: ZerodhaService) {}

  @Cron('0 10 16 * * *', { timeZone: 'Asia/Kolkata' })
  afterClose(): Promise<void> {
    return this.zerodha.syncAll();
  }

  @Cron('0 30 20 * * *', { timeZone: 'Asia/Kolkata' })
  evening(): Promise<void> {
    return this.zerodha.syncAll();
  }
}
