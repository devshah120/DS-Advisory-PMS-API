import { Module } from '@nestjs/common';
import { HistoricalPriceModule } from '../historical-price/historical-price.module';
import { ReportsModule } from '../reports/reports.module';
import { FxSpotService } from './fx-spot.service';
import { FxScheduler } from './fx.scheduler';
import { FxController } from './fx.controller';

/**
 * USD/INR for the Global Consolidated view. The spot rate is read through
 * HistoricalPriceService (price bars); the SBI tax card stays owned by
 * ReportsModule, which exports it, and is only refreshed from here.
 */
@Module({
  imports: [HistoricalPriceModule, ReportsModule],
  controllers: [FxController],
  providers: [FxSpotService, FxScheduler],
  exports: [FxSpotService],
})
export class FxModule {}
