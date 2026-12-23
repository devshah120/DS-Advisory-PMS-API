import { editNativeTrade, nativeTrade, restateNativeCost } from './native-trade';
import { replayLots } from './ledger-replay';
import { HoldingsService } from './holdings.service';
import { TransactionsService } from '../transactions/transactions.service';

const FX = 1 / 161.77;
const yen = (amountNative: number, fxRateToBase = FX) => ({ tradeCurrency: 'JPY', amountNative, fxRateToBase });

describe('nativeTrade', () => {
  it('books 10 × ¥2,500 at 161.77 as $154.54', () => {
    const t = nativeTrade(yen(25000), 10, 'USD')!;
    expect(t.amount).toBeCloseTo(154.54, 2);
    expect(t.columns).toEqual({ tradeCurrency: 'JPY', priceNative: 2500, amountNative: 25000, fxRateToBase: FX });
  });
  it('is nothing at all for a trade in the book currency', () => {
    expect(nativeTrade({}, 10, 'USD')).toBeNull();
    expect(nativeTrade({ tradeCurrency: 'USD' }, 10, 'USD')).toBeNull();
  });
  it('refuses a foreign trade without its amount or rate', () => {
    expect(() => nativeTrade({ tradeCurrency: 'JPY', amountNative: 25000 }, 10, 'USD')).toThrow(/rate/);
    expect(() => nativeTrade({ tradeCurrency: 'JPY', fxRateToBase: FX }, 10, 'USD')).toThrow(/amount/);
    expect(() => nativeTrade({ amountNative: 25000 }, 10, 'USD')).toThrow(/currency/);
  });
});

describe('editNativeTrade', () => {
  const row = { quantity: 10, amount: 25000 * FX, ...yen(25000) };
  it('recalculates the base amount from a corrected rate', () => {
    expect(editNativeTrade(row, { fxRateToBase: 0.0065 })).toMatchObject({ amount: 162.5, amountNative: 25000, priceNative: 2500 });
  });
  it('moves the native amount when only the base one is edited', () => {
    const e = editNativeTrade(row, { amount: 200 })!;
    expect(e.amountNative).toBeCloseTo(200 * 161.77, 6);
    expect(e.fxRateToBase).toBe(FX);
  });
  it('leaves an ordinary row to the ordinary path', () => {
    expect(editNativeTrade({ quantity: 1, amount: 5 }, { amount: 6 })).toBeNull();
    expect(() => editNativeTrade({ quantity: 1, amount: 5 }, { fxRateToBase: 2 })).toThrow();
  });
});

describe('native cost through the replay', () => {
  const buy = (quantity: number, amount: number, amountNative?: number) => ({ type: 'BUY', quantity, amount, amountNative });
  it('averages, and releases in proportion on a sell', () => {
    const p = replayLots([buy(10, 150, 25000), buy(10, 170, 27000), { type: 'SELL', quantity: 5, amount: 100, amountNative: 15000 }]);
    expect(p.quantity).toBe(15);
    expect(p.costBasisNative).toBeCloseTo(39000, 6);
    expect(p.costBasis).toBeCloseTo(240, 6);
  });
  it('is unknown once any buy lacks it, and known again after a full exit', () => {
    expect(replayLots([buy(10, 150, 25000), buy(10, 170)]).costBasisNative).toBeUndefined();
    const p = replayLots([buy(10, 150), { type: 'SELL', quantity: 10, amount: 160 }, buy(10, 170, 27000)]);
    expect(p.costBasisNative).toBe(27000);
  });
  it('halves per share in a 2-for-1 split', () => {
    expect(restateNativeCost({ averageCost: 16, averageCostNative: 2500 }, 8)).toEqual({ averageCostNative: 1250 });
    expect(restateNativeCost({ averageCost: 16 }, 8)).toEqual({});
  });
});

/** One client, one position, held in memory: enough to follow a trade end to end. */
function store(market = 'US') {
  const holdings: any[] = [];
  const transactions: any[] = [];
  const pick = (rows: any[], where: any) =>
    rows.filter((r) => ['id', 'clientId', 'ticker'].every((k) => typeof where[k] !== 'string' || r[k] === where[k]));
  const table = (rows: any[], prefix: string) => ({
    create: jest.fn(async ({ data }: any) => {
      const { client: link, ...rest } = data;
      const row = { id: `${prefix}${rows.length + 1}`, realizedPnL: 0, ...(link ? { clientId: link.connect.id } : {}), ...rest };
      rows.push(row);
      return { ...row };
    }),
    findUnique: jest.fn(async ({ where }: any) => ({ ...pick(rows, where.clientId_ticker ?? where)[0] }).id ? { ...pick(rows, where.clientId_ticker ?? where)[0] } : null),
    findFirst: jest.fn(async ({ where }: any) => (pick(rows, where)[0] ? { ...pick(rows, where)[0] } : null)),
    findMany: jest.fn(async ({ where }: any = {}) => pick(rows, where ?? {}).map((r) => ({ ...r }))),
    update: jest.fn(async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id), data)),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hits = pick(rows, where);
      hits.forEach((r) => Object.assign(r, data));
      return { count: hits.length };
    }),
  });
  const prisma: any = {
    holding: table(holdings, 'h'),
    transaction: table(transactions, 't'),
    client: { findUnique: jest.fn(async () => ({ id: 'c1', ownerId: 'pm', market })) },
    instrumentProfile: { findUnique: jest.fn(async (): Promise<any> => null) },
    corporateAction: { findMany: jest.fn(async (): Promise<any[]> => []) },
  };
  return { prisma, holdings, transactions };
}

const actor: any = { id: 'pm', role: 'SUPER_ADMIN' };
const lookup = jest.fn(async (t: string): Promise<any> =>
  t === '7203.T' ? { currentPrice: 3595, currency: 'JPY' } : t === 'USDJPY=X' ? { currentPrice: 161.77 } : { currentPrice: 200, currency: 'USD' },
);
const trade = (over: object = {}) => ({
  clientId: 'c1', ticker: '7203.T', company: 'Toyota', quantity: 10, averageCost: 999, currentPrice: 3595 * FX,
  date: '2026-12-23T00:00:00.000Z', amountInvested: 999, ...yen(25000), ...over,
});

describe('a yen position in a US book', () => {
  it('stores the ledger in dollars with its yen and rate beside it, and values it at spot', async () => {
    const s = store();
    const svc = new HoldingsService(s.prisma, { lookup } as any, {} as any);
    await svc.create(trade() as any, actor);

    // The caller's own 999 is ignored: the amount is native × rate.
    expect(s.transactions[0]).toMatchObject({ type: 'BUY', tradeCurrency: 'JPY', amountNative: 25000, priceNative: 2500, fxRateToBase: FX });
    expect(s.transactions[0].amount).toBeCloseTo(154.54, 2);
    expect(s.holdings[0]).toMatchObject({ tradeCurrency: 'JPY', averageCostNative: 2500 });
    expect(s.holdings[0].averageCost).toBeCloseTo(15.454, 3);

    const [row] = await svc.findByClient('c1', actor);
    expect(row.marketValue).toBeCloseTo(222.23, 2);
    expect(row.unrealizedPnL).toBeCloseTo(67.69, 2);
  });

  it('averages a second buy and realises a sell in dollars at each trade’s own rate', async () => {
    const s = store();
    const svc = new HoldingsService(s.prisma, { lookup } as any, {} as any);
    await svc.create(trade({ fxRateToBase: 0.006 }) as any, actor);
    await svc.create(trade({ amountNative: 30000, fxRateToBase: 0.007 }) as any, actor);
    expect(s.holdings[0].averageCostNative).toBe(2750);
    expect(s.holdings[0].averageCost).toBeCloseTo((150 + 210) / 20, 9);

    await svc.create(trade({ quantity: -5, amountNative: 20000, fxRateToBase: 0.0065 }) as any, actor);
    expect(s.holdings[0].realizedPnL).toBeCloseTo(20000 * 0.0065 - 18 * 5, 9);
    expect(s.holdings[0].averageCostNative).toBe(2750);
  });

  it('follows a corrected rate through both edit screens', async () => {
    const s = store();
    const svc = new HoldingsService(s.prisma, { lookup } as any, {} as any);
    await svc.create(trade() as any, actor);
    await svc.updateLot('h1', 't1', { fxRateToBase: 0.0065 }, actor);
    expect(s.transactions[0].amount).toBeCloseTo(162.5, 9);
    expect(s.holdings[0].averageCost).toBeCloseTo(16.25, 9);

    const ledger = new TransactionsService(s.prisma, { record: jest.fn() } as any);
    await ledger.update('t1', { amountNative: 26000 } as any, actor);
    expect(s.transactions[0].amount).toBeCloseTo(169, 9);
    expect(s.holdings[0].averageCost).toBeCloseTo(16.9, 9);
    expect(s.holdings[0].averageCostNative).toBeCloseTo(2600, 9);
  });

  it('writes no native columns for AAPL', async () => {
    const s = store();
    const svc = new HoldingsService(s.prisma, { lookup } as any, {} as any);
    const { tradeCurrency: _t, amountNative: _a, fxRateToBase: _f, ...plain } = trade({ ticker: 'AAPL', averageCost: 150, currentPrice: 200, amountInvested: 1500 }) as any;
    await svc.create(plain, actor);
    expect(s.transactions[0].amount).toBe(1500);
    expect(Object.keys(s.transactions[0])).not.toContain('tradeCurrency');
    expect(Object.keys(s.holdings[0])).not.toContain('averageCostNative');
  });

  it('marks an imported foreign trade at a converted price', async () => {
    const s = store();
    const svc = new HoldingsService(s.prisma, { lookup } as any, {} as any);
    const dto = await svc.prepareTrade({ clientId: 'c1', market: 'US', symbol: '7203.T', side: 'BUY', quantity: 10, amount: 154.54, date: new Date('2026-12-23') });
    expect(dto.currentPrice).toBeCloseTo(22.22, 2);
    expect(dto.averageCost).toBeCloseTo(15.454, 3);
  });
});
