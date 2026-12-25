import { Module } from '@nestjs/common';
import { PrismaModule } from '../common/prisma/prisma.module';
import { MarketModule } from '../market/market.module';
import { PortfolioSummaryController } from './portfolio-summary.controller';
import { PortfolioSummaryService } from './portfolio-summary.service';

@Module({
  imports: [PrismaModule, MarketModule],
  controllers: [PortfolioSummaryController],
  providers: [PortfolioSummaryService],
  exports: [PortfolioSummaryService],
})
export class PortfolioSummaryModule {}
