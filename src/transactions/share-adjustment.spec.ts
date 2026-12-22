import { TransactionsService } from './transactions.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { Actor } from '../common/ownership-scope';

const SUPER_ADMIN: Actor = { id: 'u_super', role: 'SUPER_ADMIN' };
const DAY = new Date('2026-11-20T00:00:00.000Z');

/**
 * A reconciliation adjustment books shares that reached the demat with no
 * purchase behind them. The row must be one every engine replays (BONUS), and
 * the stored Holding must move by exactly that delta, or the Holdings page and
 * the as-of statement disagree right after the fix.
 */
describe('TransactionsService.createShareAdjustment', () => {
  function build(opts: {
    holding: { id: string; quantity: number; averageCost: number; realizedPnL: number; currentPrice: number } | null;
    ledgerBefore: any[];
    failWrite?: boolean;
  }) {
    let holding = opts.holding;
    const bonusRow = { type: 'BONUS', quantity: 0, amount: 0, date: DAY };
    const prisma = {
      client: { findUnique: jest.fn().mockResolvedValue({ id: 'c1', ownerId: null }) },
      corporateAction: { findMany: jest.fn().mockResolvedValue([]) },
      holding: {
        findUnique: jest.fn(async () => (holding ? { id: holding.id } : null)),
        findFirst: jest.fn(async () => holding),
        create: jest.fn(async ({ data }: any) => {
          holding = { id: 'h_new', quantity: 0, averageCost: 0, realizedPnL: 0, currentPrice: data.currentPrice };
          return { id: 'h_new' };
        }),
        update: jest.fn(async ({ data }: any) => {
          holding = { ...holding!, ...data };
          return holding;
        }),
        delete: jest.fn(async () => ({})),
      },
      transaction: {
        findMany: jest
          .fn()
          .mockResolvedValueOnce(opts.ledgerBefore)
          .mockImplementation(async () => [...opts.ledgerBefore, bonusRow]),
        create: jest.fn(async ({ data }: any) => {
          if (opts.failWrite) throw new Error('write failed');
          bonusRow.quantity = data.quantity;
          return { id: 't1', ...data };
        }),
      },
    };
    const service = new TransactionsService(prisma as unknown as PrismaService, { record: async (): Promise<void> => undefined } as any);
    return { service, prisma, current: () => holding };
  }

  it('writes a zero-cost BONUS row and lowers the average cost of an existing position', async () => {
    const { service, prisma, current } = build({
      holding: { id: 'h1', quantity: 100, averageCost: 50, realizedPnL: 0, currentPrice: 60 },
      ledgerBefore: [{ type: 'BUY', quantity: 100, amount: 5000, date: new Date('2026-08-01') }],
    });

    const tx = await service.createShareAdjustment(
      { clientId: 'c1', ticker: 'ABC.NS', quantity: 100, date: DAY },
      SUPER_ADMIN,
    );

    const data = prisma.transaction.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ type: 'BONUS', quantity: 100, amount: 0, price: 0, ticker: 'ABC.NS', date: DAY });
    expect(tx.type).toBe('bonus');
    // 1:1 bonus: twice the shares, the same total cost.
    expect(current()!.quantity).toBe(200);
    expect(current()!.averageCost).toBe(25);
    expect(prisma.holding.create).not.toHaveBeenCalled();
  });

  it('opens a position the book never held, at zero cost', async () => {
    const { service, prisma, current } = build({ holding: null, ledgerBefore: [] });

    await service.createShareAdjustment(
      {
        clientId: 'c1',
        ticker: 'NEWCO.NS',
        quantity: 40,
        date: DAY,
        profile: { company: 'NewCo Ltd', sector: 'Industrials', currentPrice: 12 },
      },
      SUPER_ADMIN,
    );

    expect(prisma.holding.create.mock.calls[0][0].data).toMatchObject({
      clientId: 'c1',
      ticker: 'NEWCO.NS',
      company: 'NewCo Ltd',
      sector: 'Industrials',
      industry: 'Unclassified',
      quantity: 0,
    });
    expect(current()!.quantity).toBe(40);
    expect(current()!.averageCost).toBe(0);
  });

  it('refuses to remove shares', async () => {
    const { service, prisma } = build({ holding: null, ledgerBefore: [] });
    await expect(
      service.createShareAdjustment({ clientId: 'c1', ticker: 'ABC.NS', quantity: -5, date: DAY }, SUPER_ADMIN),
    ).rejects.toThrow(/SELL/);
    expect(prisma.transaction.create).not.toHaveBeenCalled();
  });

  it('removes the empty Holding it created when the ledger write fails', async () => {
    const { service, prisma } = build({ holding: null, ledgerBefore: [], failWrite: true });
    await expect(
      service.createShareAdjustment({ clientId: 'c1', ticker: 'NEWCO.NS', quantity: 5, date: DAY }, SUPER_ADMIN),
    ).rejects.toThrow('write failed');
    expect(prisma.holding.delete).toHaveBeenCalledWith({ where: { id: 'h_new' } });
  });
});
