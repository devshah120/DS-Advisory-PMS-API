import { Module } from '@nestjs/common';
import { ReportsService } from './reports.service';
import { CapitalGainsService } from './capital-gains.service';
import { ReportsController } from './reports.controller';
import { PrismaModule } from '../common/prisma/prisma.module';
import { PortfolioReconstructionModule } from '../portfolio-reconstruction/portfolio-reconstruction.module';
import { HoldingsModule } from '../holdings/holdings.module';
import { MarketModule } from '../market/market.module';
import { HistoricalPriceModule } from '../historical-price/historical-price.module';
import { FeeCloseScheduler } from './fee-close.scheduler';
import { FxRateService } from './tax/fx-rate.service';
import { ScheduleFaService } from './tax/schedule-fa.service';
import { TaxReferenceService } from './tax/tax-reference.service';
import { TaxReportsController } from './tax/tax-reports.controller';

@Module({
  // PortfolioReconstructionModule supplies PortfolioHistoryService — the
  // snapshot-first/reconstruct-fallback read path a closed quarter's fee is
  // valued from. It already exports it for this exact use.
  //
  // HoldingsModule supplies IsinResolverService (NSE masters: ISIN, name and
  // ETF class per symbol) and MarketModule the price history, both for the
  // tax reports.
  imports: [PrismaModule, PortfolioReconstructionModule, HoldingsModule, MarketModule, HistoricalPriceModule],
  controllers: [ReportsController, TaxReportsController],
  providers: [
    ReportsService,
    CapitalGainsService,
    FeeCloseScheduler,
    FxRateService,
    TaxReferenceService,
    ScheduleFaService,
  ],
  exports: [ReportsService, CapitalGainsService, FxRateService],
})
export class ReportsModule {}
