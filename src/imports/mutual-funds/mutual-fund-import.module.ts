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
})
export class MutualFundImportModule {}
