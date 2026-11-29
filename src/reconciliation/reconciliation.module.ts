import { Module } from '@nestjs/common';
import { PrismaModule } from '../common/prisma/prisma.module';
import { HoldingsModule } from '../holdings/holdings.module';
import { MarketModule } from '../market/market.module';
import { TransactionsModule } from '../transactions/transactions.module';
import { ReconciliationController } from './reconciliation.controller';
import { ReconciliationService } from './reconciliation.service';

/**
 * Holdings reconciliation against a broker or depository statement. Reads the
 * as-of replay and the ISIN masters from HoldingsModule, and books fixes
 * through HoldingsService.recordTrade and TransactionsService. Nothing depends
 * on this module.
 */
@Module({
  imports: [PrismaModule, HoldingsModule, MarketModule, TransactionsModule],
  controllers: [ReconciliationController],
  providers: [ReconciliationService],
})
export class ReconciliationModule {}
