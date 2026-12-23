/**
 * The Corporate Action Engine, wired.
 *
 * ── What this module imports, and what that says about coupling ─────────────
 *
 * PrismaModule, historical prices and config. The engine reads Holding, Transaction, Client
 * and AppSetting through Prisma directly and writes its own three collections;
 * it does NOT import HoldingsModule, TransactionsModule, ReportsModule or
 * PortfolioReconstructionModule, and none of them import it.
 *
 * That is what "modular and independent" (the brief's own words) buys: this
 * module can be removed from app.module.ts and every existing feature keeps
 * working, because nothing existing depends on it. The integration runs the
 * other way — the engine writes ordinary Transaction rows in the shape the
 * existing replay already understands, so Historical Reports and Performance
 * pick up corporate actions without either module knowing this one exists.
 *
 * ── Provider order is the fallback order (PART 32) ──────────────────────────
 *
 * The array bound to CORPORATE_ACTION_PROVIDERS is ordered by priority. Adding
 * an SEC or company-IR adapter later means writing the class and putting it
 * ABOVE FmpCorporateActionProvider here — no other file changes.
 */
import { Module } from '@nestjs/common';
import { PrismaModule } from '../common/prisma/prisma.module';
import { ConfigModule } from '../config/config.module';
import { HistoricalPriceModule } from '../historical-price/historical-price.module';
import { ImportHistoryService } from '../imports/universal/import-history.service';
import { CorporateActionAuditService } from './audit.service';
import { CorporateActionScheduler } from './corporate-action.scheduler';
import { CorporateActionService } from './corporate-action.service';
import { CorporateActionValidator } from './corporate-action.validator';
import { CorporateActionsController } from './corporate-actions.controller';
import { DemergerService } from './demerger.service';
import { DemergersController } from './demergers.controller';
import { CorporateActionUndoService } from './hub/corporate-action-undo.service';
import { CorporateActionsHubController } from './hub/corporate-actions-hub.controller';
import { CorporateActionsHubService } from './hub/corporate-actions-hub.service';
import { DemergerProcessor } from './processors/demerger.processor';
import { BonusProcessor } from './processors/bonus.processor';
import { BuybackProcessor } from './processors/buyback.processor';
import { DelistingProcessor } from './processors/delisting.processor';
import { DividendProcessor } from './processors/dividend.processor';
import { MergerProcessor } from './processors/merger.processor';
import { ProcessorRegistry } from './processors/processor.registry';
import { RightsIssueProcessor } from './processors/rights-issue.processor';
import { SpinOffProcessor } from './processors/spin-off.processor';
import { StockSplitProcessor } from './processors/stock-split.processor';
import { TickerChangeProcessor } from './processors/ticker-change.processor';
import { FmpCorporateActionProvider } from './providers/fmp-corporate-action.provider';
import { YahooCorporateActionProvider } from './providers/yahoo-corporate-action.provider';
import { CORPORATE_ACTION_PROVIDERS } from './providers/corporate-actions.tokens';
import { ReconciliationService } from './reconciliation.service';
import { AlphaVantageAdapter } from './sync/alpha-vantage.adapter';
import { ApiClient } from './sync/api-client';
import { CorporateActionSyncService } from './sync/corporate-action-sync.service';
import { EodhdAdapter } from './sync/eodhd.adapter';
import { MassiveAdapter } from './sync/massive.adapter';
import { QuotaService } from './sync/quota.service';
import { SecEdgarAdapter } from './sync/sec-edgar.adapter';
import { SyncConfig } from './sync/sync-config';

@Module({
  // Historical prices: the scheduler confirms a single-source split from the
  // ex-date price move before booking it (split-confirmation.ts).
  imports: [PrismaModule, HistoricalPriceModule, ConfigModule],
  controllers: [CorporateActionsController, DemergersController, CorporateActionsHubController],
  providers: [
    CorporateActionService,
    CorporateActionValidator,
    ReconciliationService,
    CorporateActionAuditService,
    CorporateActionScheduler,
    ProcessorRegistry,
    DemergerService,

    StockSplitProcessor,
    BonusProcessor,
    DividendProcessor,
    RightsIssueProcessor,
    SpinOffProcessor,
    MergerProcessor,
    TickerChangeProcessor,
    DelistingProcessor,
    DemergerProcessor,
    BuybackProcessor,

    // The Hub: free data sources within their limits, review, apply and undo.
    SyncConfig,
    QuotaService,
    ApiClient,
    MassiveAdapter,
    EodhdAdapter,
    AlphaVantageAdapter,
    SecEdgarAdapter,
    CorporateActionSyncService,
    CorporateActionsHubService,
    CorporateActionUndoService,
    // Holds no state of its own, so it is provided here rather than importing
    // the whole import module for it.
    ImportHistoryService,

    FmpCorporateActionProvider,
    YahooCorporateActionProvider,
    {
      provide: CORPORATE_ACTION_PROVIDERS,
      // Priority order — highest-tier source first. An SEC/company-IR adapter
      // belongs above FMP when one is written. Yahoo comes after FMP: it fills
      // the symbols and history the FMP plan refuses, and FMP's pay dates win
      // wherever both report the same event.
      useFactory: (fmp: FmpCorporateActionProvider, yahoo: YahooCorporateActionProvider) => [
        fmp,
        yahoo,
      ],
      inject: [FmpCorporateActionProvider, YahooCorporateActionProvider],
    },
  ],
  /**
   * Exported so a future consumer (a report section, say) can read corporate
   * actions without reaching into Prisma itself. Nothing exports the
   * PROCESSORS: applying an action is this module's responsibility alone, and
   * a caller that could invoke a processor directly could bypass the
   * transaction, the ledger and the idempotency key.
   */
  exports: [CorporateActionService],
})
export class CorporateActionsModule {}
