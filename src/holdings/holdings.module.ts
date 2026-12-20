import { Module } from '@nestjs/common';
import { HoldingsService } from './holdings.service';
import { ClassificationService } from './classification.service';
import { ContractNoteService } from './contract-note/contract-note.service';
import { IsinResolverService } from './contract-note/isin-resolver.service';
import { HoldingsController } from './holdings.controller';
import { PrismaModule } from '../common/prisma/prisma.module';
import { MarketModule } from '../market/market.module';
import { PortfolioReconstructionModule } from '../portfolio-reconstruction/portfolio-reconstruction.module';
import { SectorClassifierModule } from '../services/sector-classifier.module';
import { SecurityMasterModule } from '../services/security-master.module';

@Module({
  // PortfolioReconstructionModule supplies the replay the as-of-date statement
  // is built from, so it cannot drift from the one Performance values with.
  // SectorClassifierModule backs the Sector Allocation "Re-classify Unmapped"
  // button and registers the weekly retry. SecurityMasterModule is the Edit
  // Security dialog and the OpenFIGI resolver a failed quote is handed to.
  imports: [PrismaModule, MarketModule, PortfolioReconstructionModule, SectorClassifierModule, SecurityMasterModule],
  controllers: [HoldingsController],
  providers: [HoldingsService, ClassificationService, ContractNoteService, IsinResolverService],
  // IsinResolverService is shared with the tax reports (ISIN, name and ETF
  // class per symbol for Schedule 112A) so the NSE masters download once.
  exports: [HoldingsService, ClassificationService, IsinResolverService],
})
export class HoldingsModule {}
