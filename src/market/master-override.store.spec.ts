import { MasterOverrideStore } from './master-override.store';
import { effectivePricingMode, fixedPriceOf, isParOnly } from '../common/security-master';

describe('CUSIPs are always valued at par', () => {
  it('treats a CUSIP as par-only, but not a ticker or an Indian fund ISIN', () => {
    expect(isParOnly('949764B94')).toBe(true);
    expect(isParOnly('247918105')).toBe(true);
    expect(isParOnly('02315M107')).toBe(true);
    expect(isParOnly('AAPL')).toBe(false);
    expect(isParOnly('INF179K01BE2')).toBe(false);
    expect(effectivePricingMode('02315M107', 'MANUAL_PRICE')).toBe('PAR_FIXED');
    expect(effectivePricingMode('02315M107', null)).toBe('PAR_FIXED');
    expect(effectivePricingMode('AAPL', null)).toBe('LIVE_MARKET');
    expect(fixedPriceOf({ symbol: '247918105', pricingMode: 'MANUAL_PRICE', manualPrice: 0 })).toBe(1);
    expect(fixedPriceOf({ symbol: 'DPTCQ', pricingMode: 'MANUAL_PRICE', manualPrice: 0 })).toBe(0);
  });

  it('answers par for a CUSIP with no master row, and for one stored with another mode', async () => {
    const prisma = {
      instrumentProfile: {
        findMany: jest.fn(async () => [
          { symbol: '247918105', pricingMode: 'MANUAL_PRICE', manualPrice: 0, instrumentType: 'Index Trust', assetCategory: 'EQUITY', company: 'Trust A', sector: 'x', industry: 'y', country: 'United States', exchange: 'Unknown', currency: 'USD' },
        ]),
      },
    };
    const store = new MasterOverrideStore(prisma as any);
    expect(await store.price('247918105')).toMatchObject({ mode: 'PAR_FIXED', price: 1, company: 'Trust A' });
    expect(await store.price('02315m107')).toMatchObject({ mode: 'PAR_FIXED', price: 1 });
    expect(await store.price('AAPL')).toBeNull();
  });
});
