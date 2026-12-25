import { NotFoundException } from '@nestjs/common';
import { ReviewPackAnalysisService } from './review-pack-analysis.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { PerformanceBaselineService } from '../portfolio-reconstruction/performance-baseline.service';
import { FamilyPerformanceService } from '../portfolio-reconstruction/family-performance.service';
import { PerformanceInsightsService } from '../portfolio-reconstruction/performance-insights.service';
import { SecurityNamesService } from '../portfolio-reconstruction/security-names.service';
import { SecurityAttributionRow } from '../portfolio-reconstruction/security-attribution';
import { ResolvedPeriod } from '../portfolio-reconstruction/periods';
import { Actor } from '../common/ownership-scope';

const SUPER_ADMIN: Actor = { id: 'u_super', role: 'SUPER_ADMIN' };
const OWNING_MANAGER: Actor = { id: 'u_owner', role: 'PORTFOLIO_MANAGER' };
const OTHER_MANAGER: Actor = { id: 'u_other', role: 'PORTFOLIO_MANAGER' };

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

const PERIOD: ResolvedPeriod = {
  period: 'Q3-CY26',
  label: 'Q3 CY26',
  from: day('2026-06-30'),
  to: day('2026-09-30'),
  clampedToInception: false,
  daysClamped: 0,
  openPeriod: false,
};

const NAMES: Record<string, string> = {
  NUE: 'Nucor Corporation',
  CAT: 'Caterpillar, Inc.',
  ANF: 'Abercrombie & Fitch Company',
  COST: 'Costco Wholesale Corporation',
  VIRT: 'Virtu Financial, Inc.',
};

function row(symbol: string, r: Partial<SecurityAttributionRow> = {}): SecurityAttributionRow {
  return {
    symbol,
    sector: 'Industrials',
    openingValue: 10_000,
    closingValue: 10_000,
    netPurchases: 0,
    income: 0,
    gain: 0,
    avgWeight: 0.1,
    returnPct: 0,
    contribution: 0,
    status: 'held',
    ...r,
  };
}

interface Setup {
  rows?: SecurityAttributionRow[];
  measured?: Partial<{ openingValue: number; closingValue: number; netFlows: number; returnPct: number | null }>;
  cashBalance?: number | null;
  ownerId?: string | null;
  ledger?: Array<{ ticker: string; type: string; amount: number; date: Date }>;
  imported?: boolean;
  actions?: Array<{ symbol: string; actionType: string }>;
}

function build(opts: Setup = {}) {
  const rows = opts.rows ?? [];
  const prisma = {
    client: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'c1',
        name: 'Test Client',
        market: 'US',
        currency: 'USD',
        ownerId: opts.ownerId ?? null,
        cashBalance: opts.cashBalance ?? 0,
      }),
    },
    transaction: {
      findMany: jest.fn().mockResolvedValue((opts.ledger ?? []).map((t) => ({ clientId: 'c1', ...t }))),
    },
    portfolioBaseline: {
      findMany: jest.fn().mockResolvedValue(opts.imported ? [{ clientId: 'c1', baselineDate: day('2026-06-30') }] : []),
    },
    corporateActionLedger: {
      findMany: jest.fn().mockResolvedValue(
        (opts.actions ?? []).map((a) => ({
          symbol: a.symbol,
          corporateAction: { actionType: a.actionType, effectiveDate: day('2026-08-10') },
        })),
      ),
    },
  };

  const performance = {
    periodReturn: jest.fn().mockResolvedValue({
      openingValue: 100_000,
      closingValue: 110_000,
      netFlows: 0,
      returnPct: 0.1,
      benchmark: { name: 'S&P 500', interim: 0.06 },
      ...opts.measured,
    }),
  };
  const ranked = [...rows].filter((r) => r.gain !== 0).sort((a, b) => b.gain - a.gain);
  const insights = {
    clientAttribution: jest.fn().mockResolvedValue({
      rows,
      top: ranked.filter((r) => r.gain > 0),
      bottom: ranked.filter((r) => r.gain < 0).reverse(),
    }),
  };
  const names = {
    withNames: jest.fn(async (list: Array<{ symbol: string }>) => list.map((r) => ({ ...r, name: NAMES[r.symbol] ?? null }))),
  };

  const service = new ReviewPackAnalysisService(
    prisma as unknown as PrismaService,
    performance as unknown as PerformanceBaselineService,
    {} as FamilyPerformanceService,
    insights as unknown as PerformanceInsightsService,
    names as unknown as SecurityNamesService,
  );
  return { service, performance, insights };
}

const analyse = (opts: Setup) => build(opts).service.analyse('client', 'c1', PERIOD, SUPER_ADMIN);

describe('ReviewPackAnalysisService', () => {
  // The defect this replaced: the pack had its own arithmetic, and a holding's
  // contribution in it differed from the Performance page's by ten points.
  it('prints the Performance page\'s own return, benchmark and contributions', async () => {
    const { service, performance, insights } = build({
      rows: [row('NUE', { gain: 1_350, contribution: 0.0135 }), row('CAT', { gain: -1_670, contribution: -0.0167 })],
      measured: { returnPct: 0.0233 },
    });
    const a = await service.analyse('client', 'c1', PERIOD, SUPER_ADMIN);

    expect(performance.periodReturn).toHaveBeenCalledWith('c1', PERIOD);
    expect(insights.clientAttribution).toHaveBeenCalledWith('c1', PERIOD);
    expect(a.portfolioReturnPct).toBe(0.0233);
    expect(a.benchmarkReturnPct).toBe(0.06);
    expect(a.topContributors[0]).toMatchObject({ company: 'Nucor', portfolioContributionPct: 0.0135, pnlContribution: 1_350 });
    expect(a.topDetractors[0]).toMatchObject({ company: 'Caterpillar', portfolioContributionPct: -0.0167 });
  });

  it('separates money added from money made, and the three add up to the closing value', async () => {
    const a = await analyse({ measured: { openingValue: 105_617, netFlows: 49_345, closingValue: 157_915 }, cashBalance: 1_000 });
    expect(a.investmentGainLoss).toBe(2_953);
    expect(a.portfolioValueStart + a.netFlows + a.investmentGainLoss).toBe(a.portfolioValueEnd);
    // The recorded balance is in both values, so it is neither a deposit nor a gain.
    expect(a.portfolioValueEnd).toBe(158_915);
    expect(a.cashWeight).toBeCloseTo(1_000 / 158_915, 10);
  });

  it('weighs holdings against the whole portfolio, cash included', async () => {
    const a = await analyse({
      rows: [row('NUE', { closingValue: 60_000 }), row('CAT', { closingValue: 20_000, sector: 'Machinery' })],
      measured: { openingValue: 80_000, closingValue: 80_000 },
      cashBalance: 20_000,
    });
    expect(a.topHoldings.map((h) => [h.company, h.weight])).toEqual([
      ['Nucor', 0.6],
      ['Caterpillar', 0.2],
    ]);
    const sectors = a.sectorAllocation.reduce((s, r) => s + r.weight, 0);
    expect(sectors + a.cashWeight).toBeCloseTo(1, 10);
  });

  describe('activity', () => {
    it('is read from trades, never from a weight that fell because money went elsewhere', async () => {
      const a = await analyse({
        rows: [
          row('NUE', { openingValue: 50_000, closingValue: 52_000 }),
          row('ANF', { openingValue: 0, closingValue: 49_000, status: 'bought' }),
        ],
        ledger: [{ ticker: 'ANF', type: 'BUY', amount: 49_000, date: day('2026-08-03') }],
      });
      expect(a.activity.newPositions.map((p) => p.company)).toEqual(['Abercrombie & Fitch']);
      expect(a.activity.trimmed).toEqual([]);
      expect(a.activity.tradeCount).toBe(1);
    });

    it('sorts purchases and sales into added, trimmed and exited', async () => {
      const trade = (ticker: string, type: string, amount: number) => ({ ticker, type, amount, date: day('2026-08-03') });
      const a = await analyse({
        rows: [row('NUE'), row('CAT'), row('COST', { closingValue: 0, status: 'sold' })],
        ledger: [trade('NUE', 'BUY', 500), trade('CAT', 'SELL', 700), trade('CAT', 'BUY', 100), trade('COST', 'SELL', 9_000)],
      });
      expect(a.activity.addedTo.map((p) => p.symbol)).toEqual(['NUE']);
      expect(a.activity.trimmed.map((p) => p.symbol)).toEqual(['CAT']);
      expect(a.activity.exitedPositions.map((p) => p.symbol)).toEqual(['COST']);
    });

    it('ignores trades after the window and the rows that imported the opening book', async () => {
      const a = await analyse({
        rows: [row('NUE'), row('CAT')],
        imported: true,
        ledger: [
          { ticker: 'CAT', type: 'BUY', amount: 10_000, date: day('2026-07-01') },
          { ticker: 'NUE', type: 'BUY', amount: 5_000, date: day('2026-11-02') },
        ],
      });
      expect(a.activity.tradeCount).toBe(0);
      expect(a.activity.addedTo).toEqual([]);
    });
  });

  it('reports dividends as income by payer, and leaves cash payments out of corporate actions', async () => {
    const a = await analyse({
      rows: [row('NUE', { income: 20 }), row('COST', { income: 55 })],
      actions: [
        { symbol: 'COST', actionType: 'DIVIDEND' },
        { symbol: 'VIRT', actionType: 'STOCK_SPLIT' },
      ],
    });
    expect(a.dividends).toMatchObject({ totalAmount: 75, payers: [{ company: 'Costco Wholesale' }, { company: 'Nucor' }] });
    expect(a.corporateActions.map((c) => [c.company, c.actionType])).toEqual([['Virtu Financial', 'STOCK_SPLIT']]);
  });

  it('hands the commentary writer company names and no tickers', async () => {
    const { service } = build({
      rows: Object.keys(NAMES).map((s, i) => row(s, { gain: i % 2 ? -i - 1 : i + 1, contribution: 0.01, income: 5 })),
      ledger: [{ ticker: 'NUE', type: 'BUY', amount: 500, date: day('2026-08-03') }],
      actions: [{ symbol: 'VIRT', actionType: 'STOCK_SPLIT' }],
    });
    const input = JSON.stringify(service.buildCommentaryInput(await service.analyse('client', 'c1', PERIOD, SUPER_ADMIN)));
    for (const symbol of Object.keys(NAMES)) expect(input).not.toMatch(new RegExp(`\\b${symbol}\\b`));
    expect(input).toContain('Abercrombie & Fitch');
  });

  // Test 5 (data-quality side): no measurable return → LOW quality, no fabricated 0%.
  it('marks data quality LOW and does not fabricate a return when none can be measured', async () => {
    const a = await analyse({ measured: { openingValue: 0, closingValue: 0, returnPct: null } });
    expect(a.portfolioReturnPct).toBeNull();
    expect(a.differencePct).toBeNull();
    expect(a.dataQuality).toBe('LOW');
  });

  // Ownership boundary: a manager cannot pull another manager's client into a
  // review pack. 404, never 403 — see common/ownership-scope.ts's
  // existence-disclosure rationale, followed exactly here.
  it('returns NotFound (not Forbidden) when a manager who does not own the client tries to analyse it', async () => {
    const { service } = build({ ownerId: OWNING_MANAGER.id });
    await expect(service.analyse('client', 'c1', PERIOD, OTHER_MANAGER)).rejects.toThrow(NotFoundException);
  });

  it('allows the owning manager to analyse their own client', async () => {
    const { service } = build({ ownerId: OWNING_MANAGER.id });
    await expect(service.analyse('client', 'c1', PERIOD, OWNING_MANAGER)).resolves.toBeDefined();
  });
});
