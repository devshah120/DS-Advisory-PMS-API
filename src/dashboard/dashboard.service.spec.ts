import { ConsolidatedService } from '../consolidated/consolidated.service';
import { DashboardService } from './dashboard.service';

/**
 * AUM is holdings plus cash, on each book's dashboard and in the Global view.
 * It once left cash out, so the Dashboard's Total AUM disagreed with the
 * Holdings and Clients pages, and holdings were weighed against a smaller whole.
 */
const HOLDINGS = [
  { ticker: 'ANET', company: 'Arista Networks', clientId: 'a', quantity: 10, averageCost: 50, currentPrice: 60, marketValue: 600 },
  { ticker: 'NSC', company: 'Norfolk Southern', clientId: 'b', quantity: 5, averageCost: 40, currentPrice: 60, marketValue: 300 },
  // Sold out: the row stays for its realized P&L, but it is not a position.
  { ticker: 'GONE', company: 'Closed Co', clientId: 'b', quantity: 0, averageCost: 10, currentPrice: 99, marketValue: 999 },
];

function dashboardWith(cash: number | null) {
  const prisma = {
    client: {
      findMany: async () => [
        { id: 'a', name: 'A', cashBalance: 0 },
        { id: 'b', name: 'B', cashBalance: 0 },
        { id: 'c', name: 'Cash only', cashBalance: cash ?? 0 },
      ],
    },
    holding: { findMany: async () => HOLDINGS },
  };
  // No live quotes: every position is valued at its last stored price.
  const market = {
    lookup: async () => {
      throw new Error('offline');
    },
    dayChange: async (): Promise<null> => null,
  };
  const house = { exposure: async () => ({ data: { sectors: [] as unknown[] } }) };
  return new DashboardService(prisma as any, market as any, house as any, {} as any);
}

describe('DashboardService AUM', () => {
  it('is holdings plus cash, with the holdings stated beside it', async () => {
    const o = await dashboardWith(100).getOverview('US');
    expect(o.holdingsValue).toBe(900);
    expect(o.totalCash).toBe(100);
    expect(o.totalAUM).toBe(1000);
  });

  it('weighs top holdings against AUM, so they and the cash make up 100%', async () => {
    const o = await dashboardWith(100).getOverview('US');
    expect(o.topHoldings.map((h) => h.weight)).toEqual([0.6, 0.3]);
    const held = o.topHoldings.reduce((s, h) => s + h.weight, 0);
    expect(held + o.totalCash / o.totalAUM).toBeCloseTo(1, 10);
  });

  it('is the holdings alone when no cash is recorded', async () => {
    expect((await dashboardWith(null).getOverview('US')).totalAUM).toBe(900);
  });
});

describe('ConsolidatedService AUM', () => {
  it('sums each book with its cash counted once, converted at spot', async () => {
    const dashboard = dashboardWith(100);
    const fx = { latest: async () => ({ rate: 100, rateDate: '2026-12-25', status: 'live', source: 'test' }) };
    const service = new ConsolidatedService({} as any, fx as any, dashboard, {} as any, {} as any, {} as any);
    const o = await service.overview('USD', { markets: [] } as any);

    // The US book at 1,000 USD, the Indian one at 1,000 INR = 10 USD.
    expect(o.holdingsValue).toBeCloseTo(909, 8);
    expect(o.totalCash).toBeCloseTo(101, 8);
    expect(o.totalAUM).toBeCloseTo(1010, 8);
    expect(o.books.reduce((s, b) => s + b.portfolioValueBase, 0)).toBeCloseTo(o.totalAUM, 8);
    expect(o.books.reduce((s, b) => s + b.weight, 0)).toBeCloseTo(1, 10);
    const us = o.books.find((b) => b.market === 'US')!;
    expect(us.marketValue + us.cash).toBe(us.portfolioValue);
  });
});
