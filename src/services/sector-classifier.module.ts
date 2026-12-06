import { Module } from '@nestjs/common';
import { PrismaModule } from '../common/prisma/prisma.module';
import { MarketModule } from '../market/market.module';
import { SectorClassifierService } from './sectorClassifierService';
import { SectorClassifierScheduler } from './sector-classifier.scheduler';

/**
 * The security classification engine on its own, so the backfill script can
 * boot it without the rest of the API (and without ScheduleModule, so the
 * weekly cron does not register inside a one-off process).
 */
@Module({
  imports: [PrismaModule, MarketModule],
  providers: [SectorClassifierService, SectorClassifierScheduler],
  exports: [SectorClassifierService],
})
export class SectorClassifierModule {}
