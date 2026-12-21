import { Module } from '@nestjs/common';
import { PrismaModule } from '../common/prisma/prisma.module';
import { MarketModule } from '../market/market.module';
import { SectorClassifierModule } from './sector-classifier.module';
import { OpenFigiService } from './openFigiService';
import { EdgarCusipService } from './edgarCusipService';
import { SecurityMasterService } from './securityMasterService';
import { SecurityMasterController } from './security-master.controller';
import { SecurityMasterScheduler } from './security-master.scheduler';

/**
 * The manual security master (Edit Security dialog) and the OpenFIGI and SEC
 * EDGAR resolvers beneath it. Imported by HoldingsModule, whose reads overlay
 * the master and hand failed quotes to the resolver, and by the backfill script.
 */
@Module({
  imports: [PrismaModule, MarketModule, SectorClassifierModule],
  controllers: [SecurityMasterController],
  providers: [OpenFigiService, EdgarCusipService, SecurityMasterService, SecurityMasterScheduler],
  exports: [OpenFigiService, SecurityMasterService],
})
export class SecurityMasterModule {}
