import { isForeignListing, nativeCurrencyOf } from '../common/trade-currency';
import { MarketService, QuoteUnavailableError } from './market.service';

type Lookup = Pick<MarketService, 'lookup'>;

/** Yahoo's pair for one US dollar in `currency`: 'USDJPY=X' is yen per dollar. */
export const usdPairSymbol = (currency: string) => `USD${currency}=X`;

/**
 * Units of `to` one unit of `from` is worth, from the two dollar legs. Every
 * pair is crossed through the dollar, so EUR→INR needs no quote of its own.
 */
export function crossRate(from: string, to: string, perUsd: (currency: string) => number): number {
  if (from === to) return 1;
  const leg = (c: string) => (c === 'USD' ? 1 : perUsd(c));
  return leg(to) / leg(from);
}

/** The live rate, or QuoteUnavailableError. A missing rate is never 1. */
export async function spotRate(market: Lookup, from: string, to: string): Promise<number> {
  if (from === to) return 1;
  const legs = new Map<string, number>();
  await Promise.all(
    [from, to]
      .filter((c) => c !== 'USD')
      .map(async (c) => {
        const quote = await market.lookup(usdPairSymbol(c)).catch((error: Error) => {
          throw new QuoteUnavailableError(`No USD/${c} rate: ${error.message}`);
        });
        if (!(quote.currentPrice! > 0)) throw new QuoteUnavailableError(`No USD/${c} rate`);
        legs.set(c, quote.currentPrice!);
      }),
  );
  return crossRate(from, to, (c) => legs.get(c)!);
}

/**
 * A security's live price in the currency of the book holding it — the only
 * price a share count may be multiplied by. Undefined when the quote carries
 * no price. A missing FX rate throws QuoteUnavailableError, which every reader
 * already answers by keeping the stored price (itself in book currency).
 */
export async function livePriceInBook(
  market: Lookup,
  ticker: string,
  book: string,
  ...hint: [Parameters<MarketService['lookup']>[1]?]
): Promise<number | undefined> {
  const quote = await market.lookup(ticker, ...hint);
  if (typeof quote.currentPrice !== 'number' || !Number.isFinite(quote.currentPrice)) return undefined;
  const native = nativeCurrencyOf(ticker, quote.currency);
  return native === book ? quote.currentPrice : quote.currentPrice * (await spotRate(market, native, book));
}

/** The currency a security's day-change prices are in. */
export async function nativeCurrency(market: Pick<MarketService, 'currencyOf'>, ticker: string): Promise<string> {
  return isForeignListing(ticker) ? market.currencyOf(ticker) : nativeCurrencyOf(ticker);
}

/** Key for a price map that spans books: one yen stock is two prices in two books. */
export const bookKey = (ticker: string, book: string) => `${ticker}|${book}`;
