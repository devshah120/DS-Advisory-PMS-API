import {
  SectorClassifierService,
  classifyFund,
  classificationSourceOf,
  isLockedManual,
  isUnmapped,
  looksLikeFund,
  mapNseSector,
} from './sectorClassifierService';

describe('Tier 1: fund detection', () => {
  it.each([
    ['HDFCGOLD.NS', 'HDFC GOLD ETF', 'EQUITY'], // Yahoo types Indian ETFs as EQUITY
    ['GOLDBEES.NS', '', undefined],
    ['SILVERIETF.NS', '', undefined],
    ['IAU', 'iShares Gold Trust', undefined],
    ['MDY', 'State Street SPDR S&P MIDCAP 400 ETF Trust', undefined],
    ['SPY', '', undefined],
    ['XYZ', 'Anything', 'ETF'],
  ])('%s is a fund', (symbol, name, quoteType) => {
    expect(looksLikeFund({ symbol, name, quoteType })).toBe(true);
  });

  it('an INF ISIN is a fund', () => {
    expect(looksLikeFund({ symbol: 'ABC.NS', name: 'x', isin: 'INF204KB17I5' })).toBe(true);
  });

  it.each([
    ['GESHIP.NS', 'The Great Eastern Shipping Company Limited'],
    ['GOLDIAM.NS', 'Goldiam International Limited'],
    ['IVZ', 'Invesco Ltd.'],
  ])('%s is a company', (symbol, name) => {
    expect(looksLikeFund({ symbol, name, quoteType: 'EQUITY' })).toBe(false);
  });
});

describe('Tier 1: fund categories', () => {
  const cases: Array<[string, string, string, string]> = [
    ['HDFCGOLD.NS', 'HDFC GOLD ETF', 'Precious Metals', 'Gold & Silver ETFs'],
    ['HDFCSILVER.NS', 'HDFC Silver ETF', 'Precious Metals', 'Gold & Silver ETFs'],
    ['GOLDBEES.NS', '', 'Precious Metals', 'Gold & Silver ETFs'],
    ['SETFGOLD.NS', '', 'Precious Metals', 'Gold & Silver ETFs'],
    ['IAU', 'iShares Gold Trust', 'Precious Metals', 'Gold & Silver ETFs'],
    ['SLV', 'iShares Silver Trust', 'Precious Metals', 'Gold & Silver ETFs'],
    ['GDX', 'VanEck Gold Miners ETF', 'Basic Materials', 'Precious Metal Miners ETFs'],
    ['LIQUIDBEES.NS', '', 'Fixed Income & Cash', 'Liquid & Money Market ETFs'],
    ['SGOV', 'iShares 0-3 Month Treasury Bond ETF', 'Fixed Income & Cash', 'Liquid & Money Market ETFs'],
    ['TLT', 'iShares 20+ Year Treasury Bond ETF', 'Fixed Income & Cash', 'Bond ETFs'],
    ['GILT5YBEES.NS', '', 'Fixed Income & Cash', 'Bond ETFs'],
    ['NIFTYBEES.NS', '', 'Broad Market ETFs', 'Index ETFs'],
    ['JUNIORBEES.NS', '', 'Broad Market ETFs', 'Index ETFs'],
    ['QQQ', 'Invesco QQQ Trust', 'Broad Market ETFs', 'Index ETFs'],
    ['MDY', 'State Street SPDR S&P MIDCAP 400 ETF Trust', 'Broad Market ETFs', 'Index ETFs'],
    ['MCHI', 'iShares MSCI China ETF', 'Broad Market ETFs', 'Country & Regional ETFs'],
    ['EWQ', 'iShares MSCI France ETF', 'Broad Market ETFs', 'Country & Regional ETFs'],
    ['BANKBEES.NS', 'Nippon India ETF Nifty Bank BeES', 'Financial Services', 'Banking & Financial ETFs'],
    ['ITBEES.NS', 'Nippon India ETF Nifty IT', 'Technology', 'Technology ETFs'],
    ['ICLN', 'iShares Global Clean Energy ETF', 'Utilities', 'Utilities & Clean Energy ETFs'],
    ['URNM', 'Sprott Uranium Miners ETF', 'Energy', 'Energy ETFs'],
    ['CPER', 'United States Copper Index Fund, LP', 'Basic Materials', 'Metals & Materials ETFs'],
  ];
  it.each(cases)('%s → %s / %s', (symbol, name, sector, industry) => {
    expect(classifyFund({ symbol, name })).toEqual({ sector, industry });
  });

  it('a fund no rule places returns null rather than a guess', () => {
    expect(classifyFund({ symbol: 'ZZZ', name: 'Some Unusual ETF' })).toBeNull();
  });
});

describe('Tier 2: NSE sector map', () => {
  it.each([
    ['Financial Services', 'Financial Services'],
    ['Information Technology', 'Technology'],
    ['Capital Goods', 'Industrials'],
    ['Services', 'Industrials'],
    ['Oil, Gas & Consumable Fuels', 'Energy'],
    ['Power', 'Utilities'],
    ['Chemicals', 'Basic Materials'],
    ['Automobile and Auto Components', 'Consumer Cyclical'],
    ['Fast Moving Consumer Goods', 'Consumer Defensive'],
    ['Media, Entertainment & Publication', 'Communication Services'],
    ['Realty', 'Real Estate'],
  ])('%s → %s', (macro, sector) => {
    expect(mapNseSector(macro)).toBe(sector);
  });

  it('falls back to the sector level when the macro is unknown', () => {
    expect(mapNseSector('', 'Healthcare')).toBe('Healthcare');
    expect(mapNseSector('Something else', null)).toBeNull();
  });
});

describe('master-record rules', () => {
  it('a reviewed row with no stored source reads as MANUAL', () => {
    expect(classificationSourceOf({ sector: 'Industrials', reviewedAt: new Date() })).toBe('MANUAL');
  });

  it('a manual real sector is locked; a manual Miscellaneous is not', () => {
    expect(isLockedManual({ sector: 'Utilities', source: 'manual', reviewedAt: new Date() })).toBe(true);
    expect(isLockedManual({ sector: 'Miscellaneous', source: 'manual', reviewedAt: new Date() })).toBe(false);
  });

  it('Miscellaneous and placeholders are unmapped; real sectors and fund categories are not', () => {
    expect(isUnmapped('Miscellaneous')).toBe(true);
    expect(isUnmapped('Unclassified')).toBe(true);
    expect(isUnmapped(null)).toBe(true);
    expect(isUnmapped('Precious Metals')).toBe(false);
    expect(isUnmapped('Industrials')).toBe(false);
  });
});

describe('SectorClassifierService', () => {
  function build(state: {
    holdings: Array<{ ticker: string; company: string; sector: string; industry: string; quantity: number }>;
    profiles: Array<Record<string, any>>;
    yahoo?: Record<string, { quoteType: string; sector: string; industry: string; name: string; fundCategory: string }>;
  }) {
    const prisma = {
      holding: {
        findMany: jest.fn(async ({ where }: any) =>
          state.holdings.filter((h) => !where?.ticker?.in || where.ticker.in.includes(h.ticker)),
        ),
        findFirst: jest.fn(async (): Promise<null> => null),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
      instrumentProfile: {
        findMany: jest.fn(async () => state.profiles),
        findUnique: jest.fn(async ({ where }: any) => state.profiles.find((p) => p.symbol === where.symbol) ?? null),
        update: jest.fn(async (_args: any) => ({})),
        create: jest.fn(async () => ({})),
      },
    };
    const market = {
      classificationProfile: jest.fn(async (t: string) => state.yahoo?.[t] ?? null),
      nseIndustryInfo: jest.fn(async (): Promise<null> => null),
    };
    return { service: new SectorClassifierService(prisma as any, market as any), prisma, market };
  }

  const manual = (symbol: string, sector: string) => ({
    symbol, sector, industry: 'Unclassified', company: symbol, source: 'manual', reviewedAt: new Date(), isin: null as string | null,
  });

  it('moves a manual Miscellaneous gold ETF to Precious Metals without asking Yahoo', async () => {
    const { service, prisma, market } = build({
      holdings: [{ ticker: 'HDFCGOLD.NS', company: 'HDFC GOLD ETF', sector: 'Miscellaneous', industry: '', quantity: 10 }],
      profiles: [manual('HDFCGOLD.NS', 'Miscellaneous')],
    });
    const r = await service.reclassifyUnmapped();
    expect(r.classified[0]).toMatchObject({ symbol: 'HDFCGOLD.NS', to: 'Precious Metals', source: 'AUTO_ETF' });
    expect(market.classificationProfile).not.toHaveBeenCalled();
    expect((prisma.instrumentProfile.update.mock.calls[0] as any[])[0].data).toMatchObject({
      sector: 'Precious Metals',
      classificationSource: 'AUTO_ETF',
      reviewedAt: null,
    });
    expect(prisma.holding.updateMany).toHaveBeenCalledWith({
      where: { ticker: 'HDFCGOLD.NS' },
      data: { sector: 'Precious Metals', industry: 'Gold & Silver ETFs' },
    });
  });

  it('classifies GESHIP from Yahoo', async () => {
    const { service } = build({
      holdings: [{ ticker: 'GESHIP.NS', company: 'The Great Eastern Shipping Company Limited', sector: 'Miscellaneous', industry: '', quantity: 5 }],
      profiles: [manual('GESHIP.NS', 'Miscellaneous')],
      yahoo: { 'GESHIP.NS': { quoteType: 'EQUITY', sector: 'Industrials', industry: 'Marine Shipping', name: 'x', fundCategory: '' } },
    });
    const r = await service.reclassifyUnmapped();
    expect(r.classified[0]).toMatchObject({ to: 'Industrials', industry: 'Marine Shipping', source: 'YAHOO' });
  });

  it('never touches a manual real sector', async () => {
    const { service, prisma, market } = build({
      holdings: [{ ticker: 'KNACKPACK.NS', company: 'Knack Packaging', sector: 'Utilities', industry: '', quantity: 5 }],
      profiles: [manual('KNACKPACK.NS', 'Utilities')],
    });
    const r = await service.reclassifyUnmapped();
    expect(r.examined).toBe(0);
    expect(market.classificationProfile).not.toHaveBeenCalled();
    expect(prisma.instrumentProfile.update).not.toHaveBeenCalled();
  });

  it('leaves a symbol it cannot place exactly as it was', async () => {
    const { service, prisma } = build({
      holdings: [{ ticker: 'INFLUX-SM.NS', company: 'INFLUX HEALTHTECH LIMITED', sector: 'Unclassified', industry: '', quantity: 5 }],
      profiles: [],
    });
    const r = await service.reclassifyUnmapped();
    expect(r.unresolved.map((u) => u.symbol)).toEqual(['INFLUX-SM.NS']);
    expect(prisma.instrumentProfile.create).not.toHaveBeenCalled();
    expect(prisma.holding.updateMany).not.toHaveBeenCalled();
  });

  it('a dry run writes nothing', async () => {
    const { service, prisma } = build({
      holdings: [{ ticker: 'IAU', company: 'iShares Gold Trust', sector: 'Miscellaneous', industry: '', quantity: 1 }],
      profiles: [manual('IAU', 'Miscellaneous')],
    });
    const r = await service.reclassifyUnmapped({ dryRun: true });
    expect(r.classified).toHaveLength(1);
    expect(prisma.instrumentProfile.update).not.toHaveBeenCalled();
    expect(prisma.holding.updateMany).not.toHaveBeenCalled();
  });

  it('skips mutual funds', async () => {
    const { service } = build({
      holdings: [{ ticker: 'INF204KB17I5', company: 'Nippon Gold Savings Fund', sector: 'Mutual Funds', industry: '', quantity: 1 }],
      profiles: [],
    });
    expect((await service.reclassifyUnmapped()).examined).toBe(0);
  });

  it('refreshes Holding rows that lag a mapped master', async () => {
    const { service, prisma } = build({
      holdings: [{ ticker: 'SLV', company: 'iShares Silver Trust', sector: 'Unclassified', industry: '', quantity: 1 }],
      profiles: [{ symbol: 'SLV', sector: 'Precious Metals', industry: 'Gold & Silver ETFs', classificationSource: 'AUTO_ETF' }],
    });
    const r = await service.reclassifyUnmapped();
    expect(r.examined).toBe(0);
    expect(prisma.holding.updateMany).toHaveBeenCalledWith({
      where: { ticker: 'SLV', sector: { not: 'Precious Metals' } },
      data: { sector: 'Precious Metals', industry: 'Gold & Silver ETFs' },
    });
  });
});
