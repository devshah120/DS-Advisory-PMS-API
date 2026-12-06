import { SecurityNamesService } from './security-names.service';

/**
 * Performance rows arrive keyed by symbol only. The page must be able to print
 * "Senores Pharmaceuticals Ltd." rather than "SENORES.NS".
 */
describe('SecurityNamesService', () => {
  const fund = 'INF879O01027';

  function build(over: { holdings?: unknown[]; profiles?: unknown[]; watchlist?: unknown[]; fail?: boolean } = {}) {
    const reject = () => Promise.reject(new Error('db down'));
    const prisma = {
      holding: { findMany: jest.fn(over.fail ? reject : async () => over.holdings ?? []) },
      instrumentProfile: { findMany: jest.fn(async () => over.profiles ?? []) },
      watchlist: { findMany: jest.fn(async () => over.watchlist ?? []) },
    };
    const amfi = {
      withFundNames: jest.fn(async (rows: Array<{ symbol: string }>) =>
        rows.map((r) => (r.symbol === fund ? { ...r, name: 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth' } : r)),
      ),
    };
    return { svc: new SecurityNamesService(prisma as never, amfi as never), prisma };
  }

  it('names a stock from its Holding row and leaves fund names to AMFI', async () => {
    const { svc } = build({ holdings: [{ ticker: 'SENORES.NS', company: 'Senores Pharmaceuticals Ltd.' }] });
    const out = await svc.withNames([{ symbol: 'SENORES.NS' }, { symbol: fund }], (r) => r.symbol);
    expect(out.map((r) => r.name)).toEqual([
      'Senores Pharmaceuticals Ltd.',
      'Parag Parikh Flexi Cap Fund - Direct Plan - Growth',
    ]);
  });

  it('prefers Holding over InstrumentProfile over Watchlist, and skips a company that just repeats the ticker', async () => {
    const { svc } = build({
      holdings: [{ ticker: 'AAPL', company: 'AAPL' }],
      profiles: [{ symbol: 'AAPL', company: 'Apple Inc.' }],
      watchlist: [{ ticker: 'AAPL', company: 'Apple' }, { ticker: 'SOLD.NS', company: 'Sold Out Ltd' }],
    });
    const out = await svc.withNames([{ symbol: 'AAPL' }, { symbol: 'SOLD.NS' }, { symbol: 'NONE.NS' }], (r) => r.symbol);
    expect(out.map((r) => r.name)).toEqual(['Apple Inc.', 'Sold Out Ltd', undefined]);
  });

  it('returns the rows unnamed rather than failing when the lookup fails', async () => {
    const { svc } = build({ fail: true });
    const out = await svc.withNames([{ symbol: 'SENORES.NS' }], (r) => r.symbol);
    expect(out).toEqual([{ symbol: 'SENORES.NS' }]);
  });

  it('does not query when every row already has a name', async () => {
    const { svc, prisma } = build();
    await svc.withNames([{ symbol: fund }], (r) => r.symbol);
    expect(prisma.holding.findMany).not.toHaveBeenCalled();
  });
});
