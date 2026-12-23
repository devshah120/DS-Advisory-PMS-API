import { Module } from '@nestjs/common';
import { PrismaModule } from '../common/prisma/prisma.module';
import { HoldingsModule } from '../holdings/holdings.module';
import { MarketModule } from '../market/market.module';
import { ExchangeFilesService } from './exchange-files.service';
import { MarketScannerController } from './market-scanner.controller';
import { MarketScannerScheduler } from './market-scanner.scheduler';
import { MarketScannerService } from './market-scanner.service';
import { UsMarketScannerService } from './us-market-scanner.service';

@Module({
  // HoldingsModule supplies IsinResolverService, whose NSE security masters
  // carry company names as the companies write them. MarketModule supplies the
  // market caps of BSE-only shares.
  imports: [PrismaModule, HoldingsModule, MarketModule],
  controllers: [MarketScannerController],
  providers: [MarketScannerService, UsMarketScannerService, MarketScannerScheduler, ExchangeFilesService],
})
export class MarketScannerModule {}
