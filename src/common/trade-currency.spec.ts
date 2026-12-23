import { bookCurrencyOf, isForeignListing, nativeCurrencyOf, parseQuoteCurrency } from './trade-currency';
import { normalizeSymbol } from './market-scope';

describe('nativeCurrencyOf', () => {
  it.each([
    ['7203.T', 'JPY'], ['VOD.L', 'GBP'], ['MC.PA', 'EUR'], ['SAP.DE', 'EUR'], ['VOW3.F', 'EUR'], ['ASML.AS', 'EUR'],
    ['ENI.MI', 'EUR'], ['SAN.MC', 'EUR'], ['UCB.BR', 'EUR'], ['OMV.VI', 'EUR'], ['NESN.SW', 'CHF'], ['0700.HK', 'HKD'],
    ['D05.SI', 'SGD'], ['SHOP.TO', 'CAD'], ['ABC.V', 'CAD'], ['BHP.AX', 'AUD'], ['005930.KS', 'KRW'], ['035720.KQ', 'KRW'],
    ['RELIANCE.NS', 'INR'], ['TCS.BO', 'INR'], ['AAPL', 'USD'], ['BRK.B', 'USD'], ['HEI.A', 'USD'],
  ])('infers %s as %s when the provider sends no currency', (symbol, currency) => {
    expect(nativeCurrencyOf(symbol)).toBe(currency);
  });

  it('believes the provider over the suffix: CSPX.L is quoted in dollars', () => {
    expect(nativeCurrencyOf('CSPX.L', 'USD')).toBe('USD');
  });

  it('keeps an Indian listing in rupees whatever the stored profile says', () => {
    expect(nativeCurrencyOf('RELIANCE.NS', 'USD')).toBe('INR');
  });

  it('falls back to the exchange name when there is no suffix', () => {
    expect(nativeCurrencyOf('7203', null, 'Tokyo')).toBe('JPY');
    expect(nativeCurrencyOf('AAPL', null, 'NASDAQ')).toBe('USD');
  });
});

describe('parseQuoteCurrency', () => {
  it('reads pence as a hundredth of a pound, and pounds as pounds', () => {
    expect(parseQuoteCurrency('GBp')).toMatchObject({ currency: 'GBP', divisor: 100, note: 'Converted from GBp (pence) to GBP' });
    expect(parseQuoteCurrency('GBX')).toMatchObject({ currency: 'GBP', divisor: 100 });
    expect(parseQuoteCurrency('GBP')).toEqual({ currency: 'GBP', divisor: 1 });
  });
  it('is null when nothing was reported', () => {
    expect(parseQuoteCurrency(undefined)).toBeNull();
    expect(parseQuoteCurrency('')).toBeNull();
  });
});

describe('books and listings', () => {
  it('does not suffix a ticker that names its own exchange', () => {
    expect(normalizeSymbol('7203.T', 'INDIA')).toBe('7203.T');
    expect(normalizeSymbol('RELIANCE', 'INDIA')).toBe('RELIANCE.NS');
  });
  it('tells a foreign listing from a US share class', () => {
    expect(isForeignListing('7203.T')).toBe(true);
    expect(isForeignListing('BRK.B')).toBe(false);
    expect(isForeignListing('RELIANCE.NS')).toBe(false);
  });
  it('takes the book from the mandate', () => {
    expect(bookCurrencyOf({ market: 'INDIA' })).toBe('INR');
    expect(bookCurrencyOf(null)).toBe('USD');
  });
});
