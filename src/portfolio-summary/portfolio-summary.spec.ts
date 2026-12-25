import { deriveMetrics } from '../clients/clients.service';
import { DashboardService } from '../dashboard/dashboard.service';
import { HoldingsService } from '../holdings/holdings.service';
import { PerformanceBaselineService } from '../portfolio-reconstruction/performance-baseline.service';
import { resolvePeriod } from '../portfolio-reconstruction/periods';
import { PortfolioSummaryService } from './portfolio-summary.service';

/**
 * One book, read the way each screen reads it. The Dashboard, the Holdings
 * page, the Clients list and /portfolio/summary have to state one Total AUM,
 * and the Clients list and the Performance sheet have to agree about whether
 * an account has a return to show.
 */
const DAY = 86_400_000;
const utcDay = (t: number) => new Date(t - (t % DAY));
const today = utcDay(Date.now());
const daysAgo = (n: number) => new Date(today.getTime() - n * DAY);

const LIVE: Record<string, number> = { AAA: 123.456789, BBB: 7.1 };

const row = (clientId: string, ticker: string, quantity: number, averageCost: number, currentPrice: number) => ({
  id: `${clientId}-${ticker}`,
  clientId,
  ticker,
  company: ticker,
  sector: 'Technology',
  industry: 'Software',
  quantity,
  averageCost,
  currentPrice,
  // Stale on purpose: no screen may state this figure.
  marketValue: 1,
  client: { market: 'US' },
});

const HOLDINGS = [
  row('old', 'AAA', 33.3333, 100, 99),
  row('old', 'BBB', 1000.5, 7, 6.5),
  // No provider prices this one: every screen falls back to its stored price.
  row('new', 'CCC', 17, 41.17, 40.37),
];

const CLIENTS = [
  { id: 'old', name: 'Established', cashBalance: 1234.565, market: 'US', inceptionDate: daysAgo(120) },
  { id: 'new', name: 'Funded last week', cashBalance: 987.655, market: 'US', inceptionDate: daysAgo(120) },
  { id: 'cash', name: 'Cash only', cashBalance: 50_000.01, market: 'US', inceptionDate: daysAgo(10) },
];

const buy = (clientId: string, ticker: string, quantity: number, price: number, date: Date) => ({
  clientId,
  type: 'BUY',
  ticker,
  quantity,
  amount: quantity * price,
  date,
});
const LEDGER = [
  buy('old', 'AAA', 33.3333, 100, daysAgo(90)),
  buy('old', 'BBB', 1000.5, 7, daysAgo(90)),
  buy('new', 'CCC', 17, 41.17, daysAgo(8)),
];

const idsOf = (where: any): string[] | null => where?.clientId?.in ?? (where?.clientId ? [where.clientId] : null);
const pick = <T extends { clientId: string }>(rows: T[], where: any) => {
  const ids = idsOf(where);
  return ids ? rows.filter((r) => ids.includes(r.clientId)) : rows;
};

const prisma = {
  client: {
    findMany: async () => CLIENTS,
    findUnique: async ({ where }: any) => CLIENTS.find((c) => c.id === where.id) ?? null,
  },
  holding: { findMany: async ({ where }: any = {}) => pick(HOLDINGS, where) },
  transaction: { findMany: async ({ where }: any = {}) => pick(LEDGER, where), findFirst: async (): Promise<null> => null },
  portfolioBaseline: { findMany: async (): Promise<never[]> => [], findUnique: async (): Promise<null> => null },
} as any;

const market = {
  lookup: async (ticker: string) => {
    if (!(ticker in LIVE)) throw new Error('No symbol found');
    return { currentPrice: LIVE[ticker], currency: 'USD' };
  },
  dayChange: async (): Promise<null> => null,
} as any;

const live = new Map(Object.entries(LIVE));
const SUPER_ADMIN = { id: 'u', role: 'SUPER_ADMIN' } as any;

const listRow = (id: string) =>
  deriveMetrics(
    {
      ...CLIENTS.find((c) => c.id === id)!,
      holdings: HOLDINGS.filter((h) => h.clientId === id),
      transactions: LEDGER.filter((t) => t.clientId === id),
      baseline: null,
    },
    new Map(),
    live,
  );

describe('Total AUM', () => {
  const summary = () => new PortfolioSummaryService(prisma, market).getPortfolioSummary('US', SUPER_ADMIN);

  it('is one number on the Dashboard, the Holdings page and the Clients list', async () => {
    const s = await summary();

    const house = { exposure: async () => ({ data: { sectors: [] as unknown[] } }) } as any;
    const dashboard = await new DashboardService(prisma, market, house, {} as any).getOverview('US', SUPER_ADMIN);
    expect(dashboard.totalAUM).toBe(s.totalAum);
    expect(dashboard.holdingsValue).toBe(s.investedMarketValue);
    expect(dashboard.totalCash).toBe(s.cash);

    const holdings: any[] = await (new HoldingsService(prisma, market, {} as any) as any).withLivePrices(HOLDINGS, 'USD');
    const cash = CLIENTS.reduce((t, c) => t + c.cashBalance, 0);
    expect(holdings.reduce((t, h) => t + h.marketValue, 0) + cash).toBeCloseTo(s.totalAum, 8);

    const listed = CLIENTS.reduce((t, c) => t + listRow(c.id).portfolioValue, 0);
    expect(listed).toBeCloseTo(s.totalAum, 8);
  });

  it('is invested market value plus cash, from unrounded values', async () => {
    const s = await summary();
    const invested = 33.3333 * 123.456789 + 1000.5 * 7.1 + 17 * 40.37;
    expect(s.investedMarketValue).toBeCloseTo(invested, 8);
    expect(s.totalAum).toBe(s.investedMarketValue + s.cash);
    expect(s.unrealizedPnl).toBe(s.investedMarketValue - s.costBasis);
    expect(s.accounts.reduce((t, a) => t + a.totalAum, 0)).toBeCloseTo(s.totalAum, 8);
  });
});

describe('an account under 30 days old', () => {
  const sheet = async (id: string) => {
    const worth = HOLDINGS.filter((h) => h.clientId === id).reduce((t, h) => t + h.quantity * (LIVE[h.ticker] ?? h.currentPrice), 0);
    const from = id === 'new' ? daysAgo(9) : daysAgo(91);
    const history = {
      getPortfolioAsOf: async (_: string, date: Date) => {
        const value = date.getTime() === today.getTime() ? worth : 0;
        return { holdingsValue: value, portfolioValue: value, positions: [] as unknown[] };
      },
    } as any;
    const benchmark = { windowReturn: async (): Promise<null> => null } as any;
    const window = resolvePeriod('INCEPTION', { market: 'US', clientInception: from });
    return new PerformanceBaselineService(prisma, history, benchmark).periodReturn(id, window);
  };

  it('has no XIRR on the Clients list or the Performance sheet, for the same reason', async () => {
    const onList = listRow('new');
    const onSheet = await sheet('new');

    expect(onList.xirr).toBeNull();
    expect(onSheet.annualizedReturnPct).toBeNull();
    expect(onList.xirrNote).toBe('Requires ≥ 30 days of history; showing simple return instead');
    expect(onSheet.xirrNote).toBe(onList.xirrNote);
    expect(onList.fundedOn).toEqual(onSheet.fundedOn);
    // Both offer the same simple return in its place: 41.17 → 40.37.
    expect(onList.simpleReturn!).toBeCloseTo((40.37 / 41.17 - 1) * 100, 6);
    expect(onSheet.returnPct! * 100).toBeCloseTo(onList.simpleReturn!, 6);
  });

  it('leaves an established account with one rate on both screens', async () => {
    const onList = listRow('old');
    const onSheet = await sheet('old');
    expect(onList.xirrGap).toBeNull();
    expect(onSheet.annualizedReturnPct! * 100).toBeCloseTo(onList.xirr!, 4);
  });
});
