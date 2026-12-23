import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { MarketModule } from '../../market/market.module';
import { HoldingsModule } from '../../holdings/holdings.module';
import { TransactionsModule } from '../../transactions/transactions.module';
import { MutualFundImportController } from './mutual-fund-import.controller';
import { MutualFundImportService } from './mutual-fund-import.service';

@Module({
  imports: [PrismaModule, MarketModule, HoldingsModule, TransactionsModule],
  controllers: [MutualFundImportController],
  providers: [MutualFundImportService],
  // The universal file import matches funds through the same resolver.
  exports: [MutualFundImportService],
})
export class MutualFundImportModule {}
