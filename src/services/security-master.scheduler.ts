import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { SecurityMasterService } from './securityMasterService';

/**
 * Weekly OpenFIGI pass over every CUSIP/ISIN holding still missing a name or
 * sector. Sunday 02:00 UTC, half an hour ahead of the sector classifier
 * (sector-classifier.scheduler.ts), so the run that follows sees the names this
 * one filled. Identifiers OpenFIGI could not answer are retried after a week.
 */
@Injectable()
export class SecurityMasterScheduler {
  private readonly logger = new Logger(SecurityMasterScheduler.name);
  private running = false;

  constructor(private securities: SecurityMasterService) {}

  @Cron('0 0 2 * * 0')
  async weekly(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.securities.resolveIdentifiers();
    } catch (error) {
      this.logger.error(`Weekly OpenFIGI resolve failed: ${(error as Error).message}`);
    } finally {
      this.running = false;
    }
  }
}
