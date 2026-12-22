import { Module } from '@nestjs/common';
import { PrismaModule } from '../common/prisma/prisma.module';
import { DashboardModule } from '../dashboard/dashboard.module';
import { HoldingsModule } from '../holdings/holdings.module';
import { PortfolioReconstructionModule } from '../portfolio-reconstruction/portfolio-reconstruction.module';
import { FxModule } from '../fx/fx.module';
import { ConsolidatedController } from './consolidated.controller';
import { ConsolidatedService } from './consolidated.service';

/**
 * Global Consolidated view (both books, one base currency). Reads through the
 * single-book services and converts; it owns no data of its own.
 */
@Module({
  imports: [PrismaModule, DashboardModule, HoldingsModule, PortfolioReconstructionModule, FxModule],
  controllers: [ConsolidatedController],
  providers: [ConsolidatedService],
})
export class ConsolidatedModule {}
