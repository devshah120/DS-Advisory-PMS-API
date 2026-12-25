import { Market } from '../common/market-scope';

/**
 * Shared shapes for the Review Pack engine.
 *
 * These are the contracts between ReviewPackAnalysisService (verified numbers,
 * from the engines behind the Performance page) and everything downstream that
 * turns them into prose. Nothing in this file is ever populated by an AI call — see
 * CommentaryInput below, which is the ONLY thing handed to a provider.
 */

export type ReviewSubjectKind = 'client' | 'family';

export type DataQuality = 'HIGH' | 'MEDIUM' | 'LOW';

export interface ContributorRow {
  symbol: string;
  /** The security's clean name (common/security-display-name.ts), never a ticker with its suffix. */
  company: string;
  /** The holding's own return over the window, for context only — never the ranking key. */
  returnPct: number | null;
  /** P&L over the window, in the subject's currency — THE ranking key (spec §11/§59). */
  pnlContribution: number;
  /** pnlContribution over the book's capital base, as the Performance page states it. */
  portfolioContributionPct: number | null;
  /** Closing weight in the portfolio. */
  weight: number;
}

export interface SectorRow {
  sector: string;
  weight: number;
  previousWeight: number | null;
  changePct: number | null;
  portfolioContributionPct: number | null;
}

/** One security the subject traded, by company name. */
export interface TradedPosition {
  symbol: string;
  company: string;
}

/**
 * What was actually traded in the window, read from the ledger's BUY and SELL
 * rows and never from weights: a holding's weight falls when new money goes
 * elsewhere, and that is not a sale.
 */
export interface PortfolioActivity {
  /** Bought in the window and still held; not held when it opened. */
  newPositions: TradedPosition[];
  /** Held when the window opened and sold out of. */
  exitedPositions: TradedPosition[];
  /** Held throughout, bought more than sold. */
  addedTo: TradedPosition[];
  /** Held throughout, sold more than bought. */
  trimmed: TradedPosition[];
  /** Bought and sold out of inside the window. */
  openedAndClosed: TradedPosition[];
  /** BUY and SELL rows in the window. */
  tradeCount: number;
}

export interface ConcentrationMetrics {
  numberOfHoldings: number;
  numberOfSectors: number;
  top1WeightPct: number;
  top5WeightPct: number;
  top10WeightPct: number;
}

export interface DividendSummary {
  totalAmount: number;
  /** Who paid, largest amount first. */
  payers: Array<{ symbol: string; company: string; amount: number }>;
}

/** An applied corporate action other than a dividend, which has its own sentence. */
export interface CorporateActionSummary {
  symbol: string;
  company: string;
  actionType: string;
  effectiveDate: Date;
}

/**
 * The verified analysis for one subject/period — every field here traces back
 * to PerformanceEngine, BenchmarkHistoryService or arithmetic over Holding/
 * Transaction/CorporateActionLedger rows. This is the object
 * ReviewPackAnalysisService returns and CommentaryInput is built FROM.
 */
export interface PortfolioAnalysis {
  subjectType: ReviewSubjectKind;
  subjectId: string;
  subjectName: string;
  market: Market;
  currency: string;

  periodCode: string;
  periodLabel: string;
  periodStart: Date;
  periodEnd: Date;
  openPeriod: boolean;

  /** Securities plus cash. Opening + netFlows + investmentGainLoss = closing. */
  portfolioValueStart: number;
  portfolioValueEnd: number;
  /** Money put in (positive) or taken out (negative) over the window. */
  netFlows: number;

  /** Money-weighted (XIRR), de-annualized to the window. Null when unmeasurable. */
  portfolioReturnPct: number | null;
  returnUnavailableReason?: string;

  benchmarkName: string | null;
  benchmarkReturnPct: number | null;
  /** portfolioReturnPct - benchmarkReturnPct. Null unless both sides exist. */
  differencePct: number | null;

  investmentGainLoss: number;

  cashWeight: number;
  /** The recorded balance (Client.cashBalance), the figure Holdings and Clients show. */
  cashValue: number;

  topHoldings: Array<{ symbol: string; company: string; weight: number }>;
  topContributors: ContributorRow[];
  topDetractors: ContributorRow[];

  sectorAllocation: SectorRow[];
  largestSectorIncrease: SectorRow | null;
  largestSectorDecrease: SectorRow | null;

  activity: PortfolioActivity;

  concentration: ConcentrationMetrics;

  dividends: DividendSummary;
  corporateActions: CorporateActionSummary[];

  dataQuality: DataQuality;
  warnings: string[];
}

/** A sector's weight has to move this much before the commentary may mention it. */
export const SECTOR_CHANGE_MIN = 0.02;

// ─────────────────────────────────────────────────────────────────────────────
// AI-facing contract. CommentaryInput is the ONLY object ever sent to a
// provider — never a Prisma row, never raw transactions or price history.
//
// Securities appear in it by company name only. A provider that is never given
// a ticker cannot print one.
//
// It carries no market data: the Market & Macro section is written by
// macro/macro-commentary.service.ts, and no provider contributes to it.
// ─────────────────────────────────────────────────────────────────────────────

export interface CommentaryInput {
  subjectType: ReviewSubjectKind;
  subjectName: string;
  marketRegion: Market;
  currency: string;

  periodStart: string;
  periodEnd: string;

  portfolioValueStart: number;
  portfolioValueEnd: number;
  netFlows: number;
  portfolioReturn: number | null;
  benchmarkName: string | null;
  benchmarkReturn: number | null;
  performanceDifference: number | null;

  numberOfHoldings: number;
  /** Named sectors only: "Unclassified" is a gap in the data, not a sector. */
  numberOfSectors: number;
  cashWeight: number;

  topHoldings: Array<{ company: string; weight: number }>;
  topContributors: Array<{ company: string; portfolioContributionPct: number | null; weight: number }>;
  topDetractors: Array<{ company: string; portfolioContributionPct: number | null; weight: number }>;

  sectorAllocation: Array<{ sector: string; weight: number }>;
  sectorChanges: Array<{ sector: string; changePct: number }>;

  activity: {
    newPositions: string[];
    exitedPositions: string[];
    addedTo: string[];
    trimmed: string[];
    openedAndClosed: string[];
    tradeCount: number;
  };

  /** Who paid a dividend, largest amount first. */
  dividendPayers: string[];
  corporateActions: Array<{ company: string; actionType: string }>;

  concentration: ConcentrationMetrics;

  dataQuality: DataQuality;
  warnings: string[];
}

/** The AI's required output shape — spec §37. Anything else is rejected. */
export interface AICommentaryOutput {
  portfolio_commentary: string;
  positioning_commentary: string;
  headline: string;
  key_points: string[];
}
