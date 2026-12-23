import { Module } from '@nestjs/common';
import { PrismaModule } from '../../common/prisma/prisma.module';
import { FxModule } from '../../fx/fx.module';
import { HoldingsModule } from '../../holdings/holdings.module';
import { MarketModule } from '../../market/market.module';
import { TransactionsModule } from '../../transactions/transactions.module';
import { MutualFundImportModule } from '../mutual-funds/mutual-fund-import.module';
import { ImportChangeRecorder } from './import-change-recorder.service';
import { ImportHistoryService } from './import-history.service';
import { ImportPresetsService } from './import-presets.service';
import { SecurityMatcherService } from './security-matcher.service';
import { UniversalImportController } from './universal-import.controller';
import { UniversalImportService } from './universal-import.service';

/**
 * Universal file import: any broker's CSV or Excel export, mapped in the
 * browser, previewed against the book, and booked through HoldingsService and
 * TransactionsService. Saved mappings are in import_mapping_presets, confirmed
 * imports in import_batches, and the rows each one changed (which is what undo
 * works from) in import_batch_changes.
 */
@Module({
  imports: [PrismaModule, HoldingsModule, TransactionsModule, MarketModule, MutualFundImportModule, FxModule],
  controllers: [UniversalImportController],
  providers: [UniversalImportService, ImportHistoryService, ImportChangeRecorder, ImportPresetsService, SecurityMatcherService],
})
export class UniversalImportModule {}
