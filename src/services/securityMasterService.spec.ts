import { QuoteUnavailableError } from '../market/market.service';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { Role } from '@prisma/client';
import { SecurityMasterService } from './securityMasterService';
import { HoldingsService } from '../holdings/holdings.service';

/** Just enough of Prisma for the master: one profile table, one holdings table. */
function fakePrisma(holdings: any[], profiles: any[] = []) {
  const byId = (id: string) => holdings.find((h) => h.id === id);
  const matches = (h: any, where: any) => (!where?.ticker || h.ticker === (where.ticker.in ? h.ticker : where.ticker)) &&
    (!where?.ticker?.in || where.ticker.in.includes(h.ticker));
  return {
    holding: {
      findMany: jest.fn(async ({ where }: any) => holdings.filter((h) => matches(h, where))),
      update: jest.fn(async ({ where, data }: any) => Object.assign(byId(where.id), data)),
    },
    instrumentProfile: {
      findUnique: jest.fn(async ({ where }: any) => profiles.find((p) => p.symbol === where.symbol) ?? null),
      findMany: jest.fn(async ({ where }: any) =>
        profiles.filter((p) => (where?.symbol?.in ? where.symbol.in.includes(p.symbol) : where?.isManualOverride ? p.isManualOverride : true)),
      ),
      create: jest.fn(async ({ data }: any) => {
        profiles.push(data);
        return data;
      }),
      update: jest.fn(async ({ where, data }: any) => Object.assign(profiles.find((p) => p.symbol === where.symbol), data)),
    },
    profiles,
  };
}

const manager = { id: 'u_pm', role: Role.PORTFOLIO_MANAGER } as any;

describe('SecurityMasterService.update', () => {
  const delisted = () => ({
    id: 'h1', clientId: 'c1', ticker: '247918105', company: '247918105', sector: 'Unclassified', industry: 'Unclassified',
    country: 'United States', exchange: 'Unknown', quantity: 785, averageCost: 5.34396, currentPrice: 5.34396,
  });

  it('writes a manual price of 0 as a locked override and revalues the rows at nil', async () => {
    const h = { ...delisted(), ticker: 'DPTCQ', company: 'DPTCQ' };
    const prisma = fakePrisma([h]);
    const market = { invalidate: jest.fn() };
    const svc = new SecurityMasterService(prisma as any, market as any, {} as any, {} as any);

    const saved = await svc.update(
      'DPTCQ',
      { company: 'Delisted Petroleum Corp', assetCategory: 'EQUITY', sector: 'delisted / written off', instrumentType: 'Delisted', pricingMode: 'MANUAL_PRICE', manualPrice: 0 },
      manager,
    );

    const profile = prisma.profiles[0];
    expect(profile).toMatchObject({
      symbol: 'DPTCQ',
      company: 'Delisted Petroleum Corp',
      // Snapped onto the vocabulary's spelling.
      sector: 'Delisted / Written Off',
      pricingMode: 'MANUAL_PRICE',
      manualPrice: 0,
      instrumentType: 'Delisted',
      isManualOverride: true,
      classificationSource: 'MANUAL',
    });
    expect(h.currentPrice).toBe(0);
    expect((h as any).marketValue).toBe(0);
    expect((h as any).unrealizedPnL).toBeCloseTo(-785 * 5.34396);
    expect(h.company).toBe('Delisted Petroleum Corp');
    expect(market.invalidate).toHaveBeenCalledWith('DPTCQ');
    expect(saved.holdingsUpdated).toBe(1);
  });

  it('values a CUSIP at par and refuses a market or manual price for it', async () => {
    const h = delisted();
    const prisma = fakePrisma([h]);
    const svc = new SecurityMasterService(prisma as any, { invalidate: jest.fn() } as any, {} as any, {} as any);
    const base = { company: '401(k) Index Trust', assetCategory: 'EQUITY', sector: '401(k) Index Trust', instrumentType: 'Index Trust' };

    for (const pricingMode of ['MANUAL_PRICE', 'LIVE_MARKET']) {
      await expect(svc.update('247918105', { ...base, pricingMode, manualPrice: 0 } as any, manager)).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(prisma.profiles).toHaveLength(0);

    const saved = await svc.update('247918105', { ...base, pricingMode: 'PAR_FIXED' } as any, manager);
    expect(prisma.profiles[0]).toMatchObject({ pricingMode: 'PAR_FIXED', cusip: '247918105' });
    expect(h.currentPrice).toBe(1);
    expect(saved.pricingMode).toBe('PAR_FIXED');
  });

  it('pins PAR_FIXED to 1.00 and ignores any typed price', async () => {
    const h = { ...delisted(), ticker: 'FDCASH', company: 'Bank FD' };
    const prisma = fakePrisma([h]);
    const svc = new SecurityMasterService(prisma as any, { invalidate: jest.fn() } as any, {} as any, {} as any);
    await svc.update('FDCASH', { company: 'Bank FD', assetCategory: 'CASH', sector: 'Fixed Income / Debt', instrumentType: '', pricingMode: 'PAR_FIXED', manualPrice: 42 }, manager);
    expect(prisma.profiles[0]).toMatchObject({ pricingMode: 'PAR_FIXED', manualPrice: null, instrumentType: null });
    expect(h.currentPrice).toBe(1);
  });

  it('refuses a client login', async () => {
    const svc = new SecurityMasterService(fakePrisma([delisted()]) as any, {} as any, {} as any, {} as any);
    await expect(
      svc.update('247918105', { company: 'x', assetCategory: 'EQUITY', sector: 'Technology', pricingMode: 'LIVE_MARKET' } as any, { id: 'v', role: Role.VIEWER } as any),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('HoldingsService read with the master', () => {
  it('does not flag a row whose quote Yahoo refused on this read', async () => {
    const rows = [{ id: 'a', ticker: 'COST', company: 'Costco Wholesale Corporation', sector: 'Consumer Defensive', industry: 'Discount Stores', quantity: 5, averageCost: 900, currentPrice: 950 }];
    const market = { lookup: jest.fn(async () => { throw new QuoteUnavailableError('Yahoo did not answer for "COST" (429)'); }) };
    const master = { resolveInBackground: jest.fn(), overlays: jest.fn(async () => new Map()) };
    const svc = new HoldingsService({} as any, market as any, {} as any, master as any);
    const [row] = await (svc as any).withLivePrices(rows);
    expect(row).toMatchObject({ priceFetchFailed: false, currentPrice: 950 });
    expect(master.resolveInBackground).not.toHaveBeenCalled();
  });

  it('flags a failed quote, hands it to OpenFIGI, and overlays a manual override', async () => {
    const rows = [
      { id: 'a', ticker: 'ZZQX', company: 'ZZQX', sector: 'Unclassified', industry: 'Unclassified', quantity: 10, averageCost: 281, currentPrice: 281 },
      { id: 'b', ticker: 'DPTCQ', company: 'DPTCQ', sector: 'Unclassified', industry: 'Unclassified', quantity: 785, averageCost: 5.34, currentPrice: 5.34 },
    ];
    const market = {
      lookup: jest.fn(async (t: string) => {
        if (t === 'DPTCQ') return { currentPrice: 0 }; // answered by the override store
        throw new Error('No symbol found');
      }),
    };
    const master = {
      resolveInBackground: jest.fn(),
      overlays: jest.fn(async () => new Map([
        ['DPTCQ', { company: 'Delisted Co', sector: 'Delisted / Written Off', industry: 'Unclassified', isManualOverride: true, pricingMode: 'MANUAL_PRICE', instrumentType: 'Delisted', assetCategory: 'EQUITY' }],
      ])),
    };
    const svc = new HoldingsService({} as any, market as any, {} as any, master as any);
    const out = await (svc as any).withLivePrices(rows);

    expect(out[0]).toMatchObject({ priceFetchFailed: true, currentPrice: 281, pricingMode: 'LIVE_MARKET' });
    expect(master.resolveInBackground).toHaveBeenCalledWith('ZZQX');
    expect(out[1]).toMatchObject({
      priceFetchFailed: false,
      currentPrice: 0,
      marketValue: 0,
      company: 'Delisted Co',
      sector: 'Delisted / Written Off',
      pricingMode: 'MANUAL_PRICE',
      instrumentType: 'Delisted',
    });
    expect(out[1].unrealizedPnL).toBeCloseTo(-785 * 5.34);
  });

  it('marks a CUSIP as par even without a master row, and sends an unnamed one to OpenFIGI', async () => {
    const rows = [{ id: 'a', ticker: '02315M107', company: '02315M107', sector: 'Unclassified', industry: 'Unclassified', quantity: 113.43, averageCost: 281, currentPrice: 1 }];
    const market = { lookup: jest.fn(async () => ({ currentPrice: 1 })) };
    const master = { resolveInBackground: jest.fn(), overlays: jest.fn(async () => new Map()) };
    const svc = new HoldingsService({} as any, market as any, {} as any, master as any);
    const [row] = await (svc as any).withLivePrices(rows);
    expect(row).toMatchObject({ pricingMode: 'PAR_FIXED', currentPrice: 1, priceFetchFailed: false });
    expect(row.marketValue).toBeCloseTo(113.43);
    expect(master.resolveInBackground).toHaveBeenCalledWith('02315M107');
  });
});
