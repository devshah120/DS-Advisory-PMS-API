import { crossRate, livePriceInBook } from './book-price';
import { MarketService, QuoteUnavailableError } from './market.service';

const market = (quotes: Record<string, { currentPrice?: number; currency?: string }>) => ({
  lookup: jest.fn(async (t: string) => {
    if (!quotes[t]) throw new Error(`no ${t}`);
    return quotes[t] as any;
  }),
});

describe('livePriceInBook', () => {
  it('turns a yen quote into dollars, never passing 3,595 through', async () => {
    const m = market({ '7203.T': { currentPrice: 3595, currency: 'JPY' }, 'USDJPY=X': { currentPrice: 161.77 } });
    expect(await livePriceInBook(m, '7203.T', 'USD')).toBeCloseTo(22.2229, 4);
  });

  it('crosses through the dollar for the Indian book', async () => {
    const m = market({ '7203.T': { currentPrice: 3595, currency: 'JPY' }, 'USDJPY=X': { currentPrice: 160 }, 'USDINR=X': { currentPrice: 88 } });
    expect(await livePriceInBook(m, '7203.T', 'INR')).toBeCloseTo((3595 * 88) / 160, 6);
  });

  it('leaves a home-currency quote alone and asks for no rate', async () => {
    const m = market({ AAPL: { currentPrice: 200, currency: 'USD' } });
    expect(await livePriceInBook(m, 'AAPL', 'USD')).toBe(200);
    expect(m.lookup).toHaveBeenCalledTimes(1);
  });

  it('refuses rather than using 1 when the rate is missing', async () => {
    const m = market({ '7203.T': { currentPrice: 3595, currency: 'JPY' } });
    await expect(livePriceInBook(m, '7203.T', 'USD')).rejects.toBeInstanceOf(QuoteUnavailableError);
  });

  it('crosses both legs the right way up', () => {
    const perUsd = (c: string) => ({ JPY: 160, INR: 80 })[c]!;
    expect(crossRate('JPY', 'USD', perUsd)).toBeCloseTo(1 / 160, 12);
    expect(crossRate('USD', 'JPY', perUsd)).toBe(160);
    expect(crossRate('JPY', 'INR', perUsd)).toBe(0.5);
  });
});

describe('MarketService on a quote in minor units', () => {
  const chart = (meta: object, extra: object = {}) => ({ chart: { result: [{ meta, ...extra }] } });
  const service = (body: any) => {
    const svc = new MarketService();
    (svc as any).fetchJsonStatus = jest.fn(async () => ({ status: 200, data: body }));
    (svc as any).fetchJson = jest.fn(async (url: string) => (url.includes('/search') ? { quotes: [] } : body));
    (svc as any).fetchCountry = jest.fn(async () => '');
    return svc;
  };

  it('returns VOD.L in pounds with the note', async () => {
    const svc = service(chart({ currency: 'GBp', regularMarketPrice: 126.7, longName: 'Vodafone', fullExchangeName: 'LSE' }));
    const hit = await svc.lookup('VOD.L', 'US');
    expect(hit).toMatchObject({ currency: 'GBP', currencyConfirmed: true, priceNote: 'Converted from GBp (pence) to GBP' });
    expect(hit.currentPrice).toBeCloseTo(1.267, 6);
  });

  it('keeps yen for 7203.T in the US workspace', async () => {
    const svc = service(chart({ currency: 'JPY', regularMarketPrice: 3595, longName: 'Toyota', fullExchangeName: 'Tokyo' }));
    expect(await svc.lookup('7203.T', 'US')).toMatchObject({ currentPrice: 3595, currency: 'JPY', currencyConfirmed: true });
  });

  it('infers the currency, and says it did, when Yahoo omits it', async () => {
    const svc = service(chart({ regularMarketPrice: 3595, longName: 'Toyota', fullExchangeName: 'Tokyo' }));
    expect(await svc.lookup('7203.T', 'US')).toMatchObject({ currency: 'JPY', currencyConfirmed: false });
  });

  it('converts past closes and the day change to pounds too', async () => {
    const svc = service(
      chart(
        { currency: 'GBp', gmtoffset: 0, regularMarketPrice: 126.7, chartPreviousClose: 125 },
        { timestamp: [1798012800], indicators: { quote: [{ close: [125] }] } },
      ),
    );
    expect((await svc.history('VOD.L', '2026-12-01'))[0]).toMatchObject({ close: 1.25, rawClose: 1.25 });
    const change = await svc.dayChange('VOD.L');
    expect(change!.currentPrice).toBeCloseTo(1.267, 6);
    expect(change!.changePercent).toBeCloseTo(1.36, 2);
  });
});
