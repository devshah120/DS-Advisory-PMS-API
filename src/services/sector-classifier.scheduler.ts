import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SectorClassifierService } from './sectorClassifierService';

/**
 * Weekly retry of every unmapped security (Miscellaneous or no sector).
 *
 * Sunday 02:30 UTC (08:00 IST): both markets are shut, so the provider calls
 * compete with nothing, and Monday's screens open on the result. Weekly rather
 * than nightly because a sector changes on a listing or a provider update, not
 * with the market; a new holding is classified the moment it is booked, from
 * the master record, so it does not wait for this run.
 */
@Injectable()
export class SectorClassifierScheduler {
  private readonly logger = new Logger(SectorClassifierScheduler.name);
  private running = false;

  constructor(private classifier: SectorClassifierService) {}

  @Cron('0 30 2 * * 0')
  async weekly(): Promise<void> {
    if (this.running) {
      this.logger.warn('Weekly sector classification skipped — previous run still in progress');
      return;
    }
    this.running = true;
    try {
      await this.classifier.reclassifyUnmapped();
    } catch (error) {
      this.logger.error(`Weekly sector classification failed: ${(error as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
