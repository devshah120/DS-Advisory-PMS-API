import { PerformanceInsightsService } from './performance-insights.service';

const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - (Date.now() % DAY) - n * DAY);
const june = new Date('2026-06-01T00:00:00.000Z');

/**
 * The Dashboard's per-client year to date is the matrix's own column, so it
 * keeps the matrix's rules: the disclosed baseline figure for an account open
 * since 30-June, and no figure for one funded after it.
 */
describe('PerformanceInsightsService.clientsYtd', () => {
  const buy = (clientId: string, date: Date) => ({ clientId, type: 'BUY', ticker: 'AAA', quantity: 10, amount: 1000, date });

  function build(periodReturn = jest.fn(async (..._: any[]) => ({ returnPct: 0.0123, returnReason: undefined as string | undefined }))) {
    const prisma = {
      transaction: {
        findMany: async () => [buy('since-june', new Date('2026-05-01T00:00:00.000Z')), buy('late', daysAgo(8)), buy('broken', june)],
      },
      holding: { findMany: async (): Promise<unknown[]> => [] },
      portfolioBaseline: { findMany: async (): Promise<unknown[]> => [] },
    };
    const none = {} as any;
    const service = new PerformanceInsightsService(prisma as any, none, { periodReturn } as any, none, none, none, none);
    return { service, periodReturn };
  }

  const clients = ['since-june', 'late', 'empty'].map((id) => ({ id, inceptionDate: june }));

  it('gives each client its own figure, or the reason there is none', async () => {
    const { service, periodReturn } = build();
    const rows = await service.clientsYtd(clients, 'US');

    expect(rows.map((r) => r.clientId)).toEqual(['since-june', 'late', 'empty']);
    expect(rows[0]).toMatchObject({ label: 'YTD', returnPct: 0.0123 });
    expect(rows[1].returnPct).toBeNull();
    expect(rows[1].reason).toMatch(/Not funded at the start of this period/);
    expect(rows[2]).toMatchObject({ returnPct: null, reason: 'Nothing has been invested yet.' });
    expect(periodReturn).toHaveBeenCalledTimes(1);
  });

  it('blanks only the account that could not be valued', async () => {
    const periodReturn = jest.fn(async (id: string) => {
      if (id === 'broken') throw new Error('No price for AAA');
      return { returnPct: 0.02, returnReason: undefined as string | undefined };
    });
    const { service } = build(periodReturn as any);
    const rows = await service.clientsYtd([{ id: 'broken', inceptionDate: june }, clients[0]], 'US');
    expect(rows[0]).toMatchObject({ returnPct: null, reason: 'No price for AAA' });
    expect(rows[1].returnPct).toBe(0.02);
  });
});
