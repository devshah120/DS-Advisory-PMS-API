import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { HoldingsModule } from '../../holdings/holdings.module';
import { ReconciliationModule } from '../../reconciliation/reconciliation.module';
import { KiteClient } from './kite.client';
import { ZerodhaCallbackController, ZerodhaController } from './zerodha.controller';
import { ZerodhaScheduler } from './zerodha.scheduler';
import { ZerodhaService } from './zerodha.service';

@Module({
  imports: [PrismaModule, HoldingsModule, ReconciliationModule],
  controllers: [ZerodhaController, ZerodhaCallbackController],
  providers: [ZerodhaService, KiteClient, ZerodhaScheduler],
})
export class ZerodhaModule {}
