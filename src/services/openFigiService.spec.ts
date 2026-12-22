import { identifierKind, isCusip, isIsin, isMissingName, fixedPriceOf, fundInstrumentType } from '../common/security-master';
import { normalizeCustomSector, normalizeSector } from '../common/sectors';
import { interpretRecord, jobFor, pickRecord, titleCaseName, FigiRecord } from './openFigiService';
import { NotFoundException } from '@nestjs/common';
import { MarketService, QuoteUnavailableError } from '../market/market.service';
import { MasterOverrideStore } from '../market/master-override.store';

describe('identifiers', () => {
  it.each(['949764B94', '247918105', '02315M107', '037833100'])('%s is a CUSIP', (s) => {
    expect(isCusip(s)).toBe(true);
    expect(identifierKind(s)).toBe('CUSIP');
  });

  it.each(['949764B95', 'KNACKPACK', 'AAPL', 'HDFCSILVR', 'GOOGLCLASS'])('%s is not a CUSIP', (s) => {
    expect(isCusip(s)).toBe(false);
  });

  it('validates ISIN check digits', () => {
    expect(isIsin('US0378331005')).toBe(true);
    expect(isIsin('INE002A01018')).toBe(true);
    expect(isIsin('US0378331006')).toBe(false);
    expect(identifierKind('US0378331005')).toBe('ISIN');
  });

  it('treats an echoed symbol as a missing name', () => {
    expect(isMissingName('949764B94', '949764B94')).toBe(true);
    expect(isMissingName('KNACKPACK.NS', 'knackpack.ns')).toBe(true);
    expect(isMissingName('', 'X')).toBe(true);
    expect(isMissingName('Cummins Inc.', 'CMI')).toBe(false);
  });
});

describe('pricing modes', () => {
  it('fixes the price for manual (including zero) and par, not live', () => {
    expect(fixedPriceOf({ pricingMode: 'MANUAL_PRICE', manualPrice: 0 })).toBe(0);
    expect(fixedPriceOf({ pricingMode: 'MANUAL_PRICE', manualPrice: 1.00386 })).toBe(1.00386);
    expect(fixedPriceOf({ pricingMode: 'MANUAL_PRICE', manualPrice: null })).toBeNull();
    expect(fixedPriceOf({ pricingMode: 'PAR_FIXED', manualPrice: 7 })).toBe(1);
    expect(fixedPriceOf({ pricingMode: 'LIVE_MARKET', manualPrice: 7 })).toBeNull();
    expect(fixedPriceOf({ pricingMode: null })).toBeNull();
  });
});

describe('sector vocabulary', () => {
  it('reads the retired Fixed Income & Cash as Fixed Income / Debt', () => {
    expect(normalizeSector('Fixed Income & Cash')).toBe('Fixed Income / Debt');
  });

  it('snaps a typed custom sector onto the list, then onto ones in use', () => {
    expect(normalizeCustomSector('bank cd / bond')).toBe('Bank CD / Bond');
    expect(normalizeCustomSector('stable value fund', ['Stable Value Fund'])).toBe('Stable Value Fund');
    expect(normalizeCustomSector('  Stable   value fund ')).toBe('Stable value fund');
    expect(normalizeCustomSector('Unclassified')).toBeNull();
    expect(normalizeCustomSector('x'.repeat(41))).toBeNull();
  });

  it('gives bond and gold funds their Cap/Type', () => {
    expect(fundInstrumentType('Fixed Income / Debt')).toBe('Bond ETF');
    expect(fundInstrumentType('Precious Metals')).toBe('Commodity ETF');
    expect(fundInstrumentType('Technology')).toBeNull();
  });
});

describe('OpenFIGI interpretation', () => {
  // The live answer for 949764B94 on 2026-12-20.
  const wellsFargoNote: FigiRecord = {
    figi: 'BBG025Z7K9W5',
    name: 'WELLS FARGO BANK NA',
    ticker: 'WFC 5.2 10/23/31',
    exchCode: 'NOT LISTED',
    compositeFIGI: null,
    securityType: 'US DOMESTIC',
    marketSector: 'Corp',
    securityType2: 'Corp',
    securityDescription: 'WFC 5.2 10/23/31',
  };

  it('files a corporate note as a bank CD / bond with its coupon and maturity in the name', () => {
    const r = interpretRecord(wellsFargoNote);
    expect(r.name).toBe('Wells Fargo Bank NA 5.2% 10/23/31');
    expect(r.assetCategory).toBe('FIXED_INCOME');
    expect(r.sector).toBe('Bank CD / Bond');
    expect(r.instrumentType).toBe('Individual Bond / CD');
    expect(r.ticker).toBeNull();
  });

  it('runs an ETP through the fund rules', () => {
    const tlt = interpretRecord({
      figi: 'X', name: 'ISHARES 20+ YEAR TREASURY BD', ticker: 'TLT', exchCode: 'US',
      securityType: 'ETP', marketSector: 'Equity',
    });
    expect(tlt.sector).toBe('Fixed Income / Debt');
    expect(tlt.instrumentType).toBe('Bond ETF');
    expect(tlt.assetCategory).toBe('FIXED_INCOME');

    const iau = interpretRecord({
      figi: 'Y', name: 'ISHARES GOLD TRUST', ticker: 'IAU', exchCode: 'US',
      securityType: 'ETP', marketSector: 'Equity',
    });
    expect(iau.sector).toBe('Precious Metals');
    expect(iau.instrumentType).toBe('Commodity ETF');
  });

  it('leaves a common stock for Yahoo to classify from its ticker', () => {
    const r = interpretRecord({
      figi: 'Z', name: 'APPLE INC', ticker: 'AAPL', exchCode: 'US', securityType: 'Common Stock', marketSector: 'Equity',
    });
    expect(r).toMatchObject({ name: 'Apple Inc', ticker: 'AAPL', assetCategory: 'EQUITY', sector: null });
  });

  it('prefers the US composite among venue rows', () => {
    const rows: FigiRecord[] = [
      { figi: 'A', name: 'APPLE INC', ticker: 'AAPL', exchCode: 'UA', compositeFIGI: 'C', securityType: 'Common Stock', marketSector: 'Equity' },
      { figi: 'C', name: 'APPLE INC', ticker: 'AAPL', exchCode: 'US', compositeFIGI: 'C', securityType: 'Common Stock', marketSector: 'Equity' },
    ];
    expect(pickRecord(rows)?.figi).toBe('C');
    expect(pickRecord([])).toBeNull();
  });

  it('builds the right job per identifier', () => {
    expect(jobFor('949764B94', 'CUSIP')).toEqual({ idType: 'ID_CUSIP', idValue: '949764B94' });
    expect(jobFor('US0378331005', 'ISIN')).toEqual({ idType: 'ID_ISIN', idValue: 'US0378331005' });
    expect(jobFor('HEIA', null)).toEqual({ idType: 'TICKER', idValue: 'HEIA', exchCode: 'US' });
  });

  it('title-cases shouted names but keeps mixed case and abbreviations', () => {
    expect(titleCaseName('WELLS FARGO BANK NA')).toBe('Wells Fargo Bank NA');
    expect(titleCaseName('MicroSectors Gold 3X Leveraged ETN')).toBe('MicroSectors Gold 3X Leveraged ETN');
  });
});

describe('MarketService.lookup with a fixed price', () => {
  function storeWith(rows: any[]): MasterOverrideStore {
    const prisma = { instrumentProfile: { findMany: jest.fn().mockResolvedValue(rows) } };
    return new MasterOverrideStore(prisma as any);
  }
  const base = {
    company: 'Delisted Co', sector: 'Delisted / Written Off', industry: 'Unclassified',
    country: 'United States', exchange: 'Unknown', currency: 'USD', instrumentType: 'Delisted',
  };

  it('answers a MANUAL_PRICE of 0 without asking Yahoo', async () => {
    const svc = new MarketService(undefined, storeWith([{ ...base, symbol: 'DPTCQ', pricingMode: 'MANUAL_PRICE', manualPrice: 0 }]));
    const yahoo = jest.spyOn(svc as any, 'fromYahoo');
    const r = await svc.lookup('DPTCQ', 'US');
    expect(r.currentPrice).toBe(0);
    expect(r.source).toBe('manual');
    expect(yahoo).not.toHaveBeenCalled();
  });

  it('values a CUSIP at par, never at a stored manual price or a quote', async () => {
    const svc = new MarketService(undefined, storeWith([{ ...base, symbol: '247918105', pricingMode: 'MANUAL_PRICE', manualPrice: 0 }]));
    const yahoo = jest.spyOn(svc as any, 'fromYahoo');
    expect((await svc.lookup('247918105', 'US')).currentPrice).toBe(1);
    expect((await svc.lookup('02315M107', 'US')).currentPrice).toBe(1);
    expect(yahoo).not.toHaveBeenCalled();
  });

  it('pins PAR_FIXED to 1.00', async () => {
    const svc = new MarketService(undefined, storeWith([{ ...base, symbol: 'FDCASH', pricingMode: 'PAR_FIXED', manualPrice: null }]));
    expect((await svc.lookup('FDCASH')).currentPrice).toBe(1);
  });

  it('attaches the master Cap/Type to market caps', async () => {
    const svc = new MarketService(undefined, storeWith([{ ...base, symbol: '247918105', pricingMode: null, manualPrice: null }]));
    jest.spyOn(svc as any, 'providerMarketCaps').mockResolvedValue({
      '247918105': { marketCapInr: null, marketCap: null, currency: null, quoteType: null },
    });
    const caps = await svc.marketCaps(['247918105']);
    expect(caps['247918105'].instrumentType).toBe('Delisted');
  });
});

describe('MarketService.lookup when Yahoo refuses', () => {
  const emptyStore = (): MasterOverrideStore =>
    new MasterOverrideStore({ instrumentProfile: { findMany: jest.fn().mockResolvedValue([]) } } as any);
  const search = { quotes: [{ symbol: 'NVDA', longname: 'NVIDIA Corporation', sectorDisp: 'Technology', exchDisp: 'NASDAQ' }] };
  const chart = (price: number) => ({ chart: { result: [{ meta: { regularMarketPrice: price, currency: 'USD' } }] } });

  function withReplies(svc: MarketService, chartReply: () => { status: number; data: any }) {
    jest.spyOn(svc as any, 'fetchJson').mockResolvedValue(search);
    jest.spyOn(svc as any, 'fetchCountry').mockResolvedValue('United States');
    return jest.spyOn(svc as any, 'fetchJsonStatus').mockImplementation(async () => chartReply());
  }

  it('raises QuoteUnavailableError on a 429 instead of a priceless, cached result', async () => {
    const svc = new MarketService(undefined, emptyStore());
    withReplies(svc, () => ({ status: 429, data: null }));
    await expect(svc.lookup('NVDA', 'US')).rejects.toBeInstanceOf(QuoteUnavailableError);
    expect((svc as any).cache.has('NVDA')).toBe(false);
  });

  it('serves the last priced quote when a later refresh is refused', async () => {
    const svc = new MarketService(undefined, emptyStore());
    let reply = { status: 200, data: chart(180) };
    withReplies(svc, () => reply);
    expect((await svc.lookup('NVDA', 'US')).currentPrice).toBe(180);
    (svc as any).cache.clear(); // the 2-minute quote cache has lapsed
    reply = { status: 429, data: null };
    expect((await svc.lookup('NVDA', 'US')).currentPrice).toBe(180);
  });

  it('still reports a symbol Yahoo does not know (404) as not found', async () => {
    const svc = new MarketService(undefined, emptyStore());
    withReplies(svc, () => ({ status: 404, data: null }));
    jest.spyOn(svc as any, 'fetchJson').mockResolvedValue({ quotes: [] });
    await expect(svc.lookup('ZZQX', 'US')).rejects.toBeInstanceOf(NotFoundException);
  });
});
