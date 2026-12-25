import { Module } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';
import { ConfigModule } from './config/config.module';
import { PrismaModule } from './common/prisma/prisma.module';
import { AuditModule } from './audit/audit.module';
import { AccessPolicyInterceptor } from './common/auth/permissions';
import { AuthModule } from './auth/auth.module';
import { UsersModule } from './users/users.module';
import { ClientsModule } from './clients/clients.module';
import { FamiliesModule } from './families/families.module';
import { HoldingsModule } from './holdings/holdings.module';
import { MutualFundImportModule } from './imports/mutual-funds/mutual-fund-import.module';
import { UniversalImportModule } from './imports/universal/universal-import.module';
import { TransactionsModule } from './transactions/transactions.module';
import { DashboardModule } from './dashboard/dashboard.module';
import { PortfolioSummaryModule } from './portfolio-summary/portfolio-summary.module';
import { ResearchModule } from './research/research.module';
import { WatchlistModule } from './watchlist/watchlist.module';
import { MarketModule } from './market/market.module';
import { AnalyticsModule } from './analytics/analytics.module';
import { ReportsModule } from './reports/reports.module';
import { EventsModule } from './events/events.module';
import { NewsModule } from './news/news.module';
import { LegacyBaselineModule } from './legacy-baseline/legacy-baseline.module';
import { PortfolioReconstructionModule } from './portfolio-reconstruction/portfolio-reconstruction.module';
import { SubscriptionModule } from './subscription/subscription.module';
import { CorporateActionsModule } from './corporate-actions/corporate-actions.module';
import { ReviewPackModule } from './review-pack/review-pack.module';
import { ReconciliationModule } from './reconciliation/reconciliation.module';
import { MarketScannerModule } from './market-scanner/market-scanner.module';
import { ZerodhaModule } from './broker/zerodha/zerodha.module';
import { FxModule } from './fx/fx.module';
import { ConsolidatedModule } from './consolidated/consolidated.module';
import { SeatLockInterceptor } from './subscription/seat-lock.interceptor';
import { ImpersonationInterceptor } from './auth/impersonation';

@Module({
  imports: [
    ConfigModule,
    AuditModule,
    // Enables @Cron() in SnapshotScheduler (portfolio-reconstruction module).
    // Not used anywhere else in the codebase before this change.
    ScheduleModule.forRoot(),
    PrismaModule,
    AuthModule,
    UsersModule,
    ClientsModule,
    FamiliesModule,
    HoldingsModule,
    MutualFundImportModule,
    // Any broker file, mapped in the browser and booked after a preview. See universal-import.module.ts.
    UniversalImportModule,
    TransactionsModule,
    DashboardModule,
    // The one Total AUM every screen reads. See portfolio-valuation.ts.
    PortfolioSummaryModule,
    ResearchModule,
    WatchlistModule,
    MarketModule,
    AnalyticsModule,
    ReportsModule,
    EventsModule,
    NewsModule,
    LegacyBaselineModule,
    PortfolioReconstructionModule,
    SubscriptionModule,
    // Corporate Action Engine. Depends only on PrismaModule; nothing existing
    // depends on it. It integrates by WRITING ordinary Transaction rows in the
    // shape PortfolioReconstructionService already replays, so Historical
    // Reports and Performance reflect corporate actions without either module
    // importing this one.
    CorporateActionsModule,
    // Automated Client Review Pack. Reads PortfolioReconstructionModule's
    // verified engines; nothing existing depends on it. See review-pack.module.ts.
    ReviewPackModule,
    // Holdings reconciliation against a broker/demat statement. See reconciliation.module.ts.
    ReconciliationModule,
    // 52-week highs/lows and volume shockers across NSE and BSE. See market-scanner.module.ts.
    MarketScannerModule,
    // Holdings and trades read from clients' Zerodha accounts. See zerodha.service.ts.
    ZerodhaModule,
    // USD/INR spot (nightly refresh) and the Global Consolidated view of both books.
    FxModule,
    ConsolidatedModule,
  ],
  // Closes the API to a manager whose seat lapsed. Global, so no controller
  // can forget it; see SeatLockInterceptor for what it lets through.
  providers: [
    { provide: APP_INTERCEPTOR, useClass: SeatLockInterceptor },
    // Keeps a Super Admin acting as a manager out of that person's own
    // password, 2FA, devices and payments. See auth/impersonation.ts.
    { provide: APP_INTERCEPTOR, useClass: ImpersonationInterceptor },
    // Role-based access control: client logins read-only, permission-gated
    // routes (client delete, approvals, audit). See common/auth/permissions.ts.
    { provide: APP_INTERCEPTOR, useClass: AccessPolicyInterceptor },
  ],
})
export class AppModule {}
