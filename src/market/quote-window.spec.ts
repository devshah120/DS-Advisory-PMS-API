import { MarketService, QUOTE_WINDOW_MS, quoteWindowEnd, quoteWindowStart } from './market.service';

/**
 * Screens that value one book seconds apart have to use one set of prices, or
 * two totals of the same positions differ by whatever the market did between.
 */
describe('the shared quote window', () => {
  const start = Date.parse('2026-12-24T15:00:00.000Z');
  beforeEach(() => {
    jest.useFakeTimers({ now: start + 100_000, doNotFake: ['nextTick', 'setImmediate'] });
  });
  afterEach(() => jest.useRealTimers());

  function service() {
    let price = 100;
    const svc = new MarketService();
    const fetched = jest.fn(async (ticker: string) => ({ ticker, currentPrice: price++, currency: 'USD' }));
    (svc as any).fromYahoo = fetched;
    return { svc, fetched };
  }

  it('starts and ends on the clock, not on when a price was asked for', () => {
    expect(quoteWindowStart(start + 1)).toEqual(new Date(start));
    expect(quoteWindowEnd(start + 1)).toBe(start + QUOTE_WINDOW_MS);
    expect(quoteWindowEnd(start + QUOTE_WINDOW_MS - 1)).toBe(start + QUOTE_WINDOW_MS);
  });

  it('answers simultaneous requests with one fetch', async () => {
    const { svc, fetched } = service();
    const [a, b] = await Promise.all([svc.lookup('AAPL'), svc.lookup('AAPL')]);
    expect(fetched).toHaveBeenCalledTimes(1);
    expect(a.currentPrice).toBe(b.currentPrice);
  });

  it('expires prices fetched at different moments together', async () => {
    const { svc, fetched } = service();
    await svc.lookup('AAPL');
    jest.setSystemTime(start + 115_000);
    await svc.lookup('MSFT');
    await svc.lookup('AAPL');
    expect(fetched).toHaveBeenCalledTimes(2);
    // Five seconds later the window has turned for both.
    jest.setSystemTime(start + QUOTE_WINDOW_MS);
    await svc.lookup('AAPL');
    await svc.lookup('MSFT');
    expect(fetched).toHaveBeenCalledTimes(4);
  });

  it('does not hand a failed fetch to the next caller', async () => {
    const { svc, fetched } = service();
    fetched.mockRejectedValueOnce(new Error('offline'));
    await expect(svc.lookup('ZZZZ')).rejects.toThrow();
    await expect(svc.lookup('ZZZZ')).resolves.toMatchObject({ ticker: 'ZZZZ' });
  });
});
