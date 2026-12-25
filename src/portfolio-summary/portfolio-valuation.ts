import { livePriceInBook } from '../market/book-price';
import { MarketService } from '../market/market.service';
import { marketForSymbol } from '../common/market-scope';

/**
 * What a book is worth. One definition, used by the Dashboard, the Holdings
 * page, the Clients list and the summary endpoint.
 *
 * Each of those used to price the book itself, with its own answer for a
 * symbol that had no live quote: the Dashboard kept the last saved market
 * value, the Clients list the saved price times today's quantity. The two
 * differ as soon as either has moved, so three screens showed three totals.
 */

/**
 * Live prices in the currency of `book`. A symbol that cannot be priced is
 * absent, and `priceOf` answers it with the stored price.
 */
export async function livePrices(
  market: Pick<MarketService, 'lookup'>,
  tickers: Iterable<string>,
  book: string,
  onError?: (ticker: string, error: Error) => void,
): Promise<Map<string, number>> {
  const prices = new Map<string, number>();
  await Promise.all(
    [...new Set(tickers)].map(async (ticker) => {
      try {
        const price = await livePriceInBook(market, ticker, book, marketForSymbol(ticker));
        if (price !== undefined) prices.set(ticker, price);
      } catch (error) {
        onError?.(ticker, error as Error);
      }
    }),
  );
  return prices;
}

/** The live price, else the last one stored on the holding. Never a stored market value. */
export function priceOf(
  holding: { ticker: string; currentPrice: number },
  live: ReadonlyMap<string, number>,
): number {
  return live.get(holding.ticker) ?? holding.currentPrice;
}

export interface Valuation {
  /** Securities at market. */
  investedMarketValue: number;
  /** Idle cash: deployable, not invested. */
  cash: number;
  /** investedMarketValue + cash. */
  totalAum: number;
  /** Quantity × average cost of what is held. */
  costBasis: number;
  /** investedMarketValue − costBasis. */
  unrealizedPnl: number;
}

export interface AccountValuation extends Valuation {
  clientId: string;
  clientName: string;
}

export interface ValuedHolding {
  clientId: string;
  ticker: string;
  quantity: number;
  averageCost: number;
  currentPrice: number;
}

const total = (invested: number, cash: number, cost: number): Valuation => ({
  investedMarketValue: invested,
  cash,
  totalAum: invested + cash,
  costBasis: cost,
  unrealizedPnl: invested - cost,
});

/**
 * Values each account and the book they make up. Nothing is rounded: the
 * total is the sum of full-precision values, and rounding belongs to the
 * screen that prints it.
 */
export function valueBook(
  clients: ReadonlyArray<{ id: string; name: string; cashBalance?: number | null }>,
  holdings: ReadonlyArray<ValuedHolding>,
  live: ReadonlyMap<string, number>,
): Valuation & { accounts: AccountValuation[] } {
  const byClient = new Map(clients.map((c) => [c.id, { invested: 0, cost: 0 }]));
  for (const h of holdings) {
    const a = byClient.get(h.clientId);
    if (!a) continue;
    a.invested += h.quantity * priceOf(h, live);
    a.cost += h.quantity * h.averageCost;
  }

  const accounts = clients.map((c): AccountValuation => {
    const { invested, cost } = byClient.get(c.id)!;
    return { clientId: c.id, clientName: c.name, ...total(invested, c.cashBalance ?? 0, cost) };
  });
  const sum = (k: 'investedMarketValue' | 'cash' | 'costBasis') => accounts.reduce((s, a) => s + a[k], 0);
  return { ...total(sum('investedMarketValue'), sum('cash'), sum('costBasis')), accounts };
}
