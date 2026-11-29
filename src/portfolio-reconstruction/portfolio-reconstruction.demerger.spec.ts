import { PortfolioReconstructionService } from './portfolio-reconstruction.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { BaselineService } from '../legacy-baseline/baseline.service';
import { HistoricalPriceService } from '../historical-price/historical-price.service';
import { planDemergerRows } from '../corporate-actions/demerger';

/**
 * The HEG demerger through the valuation replay, for a bulk-import client:
 * baseline HEG.NS 50 @ 516.70 (the 30-June close), import BUY at the tax cost
 * 687.01 on 1-July, scheme on 7-Sep, HEGRAPHITE listed 27-Nov.
 */
describe('PortfolioReconstructionService — demerger', () => {
  const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
  const CLIENT = 'jyoti';

  const plan = planDemergerRows({
    clientId: CLIENT,
    terms: {
      parentSymbol: 'HEG.NS',
      renamedParentSymbol: 'HEGAM.NS',
      renamedParentCompany: null,
      resultingSymbol: 'HEGRAPHITE.NS',
      resultingCompany: null,
      recordDate: d('2026-09-07'),
      listingDate: d('2026-11-27'),
      entitlementRatio: 1,
      parentCostPct: 27.6,
      resultingCostPct: 72.4,
      fractionCashPerShare: null,
      fractionPaymentDate: null,
    },
    lots: [{ quantity: 50, unitCost: 687.01, acquiredOn: d('2026-07-01') }],
    date: d('2026-09-07'),
    reference: 'CA:heg:1',
    fractionalPolicy: 'ROUND_DOWN',
  });

  const ledger = [
    { id: 'b1', clientId: CLIENT, type: 'BUY', ticker: 'HEG.NS', quantity: 50, price: 687.01, amount: 34350.5, date: d('2026-07-01') },
    // Stored in reverse, to prove the replay orders a demerger's rows itself.
    ...plan.transactions
      .map((t, i) => ({ id: `ca${i}`, ...t, type: t.type as string, corporateActionId: 'heg' }))
      .reverse(),
  ];

  const PRICES: Record<string, number> = { 'HEG.NS': 237.65, 'HEGAM.NS': 237.65, 'HEGRAPHITE.NS': 557.65 };

  function build(processed = true) {
    const prisma = {
      client: { findUnique: jest.fn().mockResolvedValue({ id: CLIENT, name: 'Jyoti', currency: 'INR' }) },
      transaction: {
        findMany: jest.fn(async ({ where }: any) =>
          ledger.filter((t) => t.date > where.date.gt && (!where.date.lt || t.date < where.date.lt)),
        ),
        findFirst: jest.fn().mockResolvedValue(ledger[0]),
      },
      instrumentProfile: { findMany: jest.fn().mockResolvedValue([]) },
      holding: { findMany: jest.fn().mockResolvedValue([]) },
      corporateAction: {
        findMany: jest.fn().mockResolvedValue(
          processed ? [{ newSymbol: 'HEGRAPHITE.NS', details: { listingDate: '2026-11-27' } }] : [],
        ),
      },
    } as unknown as PrismaService;

    const baseline = {
      findOrNull: jest.fn().mockResolvedValue({
        // The house baseline: bulk-import client, so the 1-July BUY is an artifact.
        baselineDate: d('2026-06-30'),
        openingCash: 0,
        holdings: [{ ticker: 'HEG.NS', quantity: 50, averageCost: 516.7, currency: 'INR', sector: 'Industrials', industry: 'Electrical Equipment & Parts' }],
      }),
    } as unknown as BaselineService;

    const resolveCloses = jest.fn(
      async (tickers: string[]) =>
        new Map(tickers.map((t) => [t, { price: PRICES[t], priceDate: '2026-09-30', status: 'close' }])),
    );
    const prices = { resolveCloses } as unknown as HistoricalPriceService;

    return { service: new PortfolioReconstructionService(prisma, baseline, prices), resolveCloses };
  }

  it('on 30-Sep: HEGAM at market, HEGRAPHITE at apportioned cost (unlisted), never fetched', async () => {
    const { service, resolveCloses } = build();
    const r = await service.reconstruct(CLIENT, d('2026-09-30'));

    const byTicker = new Map(r.positions.map((p) => [p.ticker, p]));
    expect([...byTicker.keys()].sort()).toEqual(['HEGAM.NS', 'HEGRAPHITE.NS']);

    // The replay's OWN basis (the 30-June close) is apportioned, not the tax cost.
    expect(byTicker.get('HEGAM.NS')!.costBasisTotal).toBeCloseTo(25835 * 0.276, 6);
    expect(byTicker.get('HEGRAPHITE.NS')!.costBasisTotal).toBeCloseTo(25835 * 0.724, 6);
    expect(r.totalCost).toBeCloseTo(25835, 6);

    const graphite = byTicker.get('HEGRAPHITE.NS')!;
    expect(graphite.priceStatus).toBe('unlisted');
    expect(graphite.marketValue).toBeCloseTo(25835 * 0.724, 6);
    expect(graphite.sector).toBe('Industrials');
    expect(resolveCloses.mock.calls[0][0]).toEqual(['HEGAM.NS']);

    // No artificial crash: 50 × 237.65 + 18,704.54, not 50 × 237.65 alone.
    expect(r.holdingsValue).toBeCloseTo(50 * 237.65 + 25835 * 0.724, 4);
  });

  it('from the listing day, HEGRAPHITE is priced at market', async () => {
    const { service } = build();
    const r = await service.reconstruct(CLIENT, d('2026-11-27'));
    const graphite = r.positions.find((p) => p.ticker === 'HEGRAPHITE.NS')!;
    expect(graphite.priceStatus).toBe('close');
    expect(graphite.marketValue).toBeCloseTo(50 * 557.65, 6);
  });

  it('before the record date the book is still HEG.NS, untouched', async () => {
    const { service } = build();
    const r = await service.reconstruct(CLIENT, d('2026-09-04'));
    expect(r.positions.map((p) => [p.ticker, p.quantity])).toEqual([['HEG.NS', 50]]);
    expect(r.positions[0].costBasisTotal).toBeCloseTo(25835, 6);
  });
});
