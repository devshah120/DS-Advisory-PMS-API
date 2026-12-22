import { Market } from '../common/market-scope';

/**
 * Currency conversion for the Global Consolidated view.
 *
 * The two books are denominated in different currencies (US in USD, India in
 * INR), and until this view existed they were never summed. Consolidation
 * converts every figure into ONE base currency, which the reader picks: INR for
 * an Indian resident's net worth, USD for a global HNI who thinks in dollars.
 *
 * Only USD and INR exist in the product, so every conversion is the one pair,
 * quoted the market's way: `usdInr` is rupees per dollar (≈ 84).
 */

export const BASE_CURRENCIES = ['INR', 'USD'] as const;
export type BaseCurrency = (typeof BASE_CURRENCIES)[number];

export const DEFAULT_BASE_CURRENCY: BaseCurrency = 'INR';

/** Accepts 'inr' / 'USD' etc.; anything else is the default rather than an error, like parseMarket. */
export function parseBaseCurrency(value: unknown): BaseCurrency {
  if (typeof value !== 'string') return DEFAULT_BASE_CURRENCY;
  const upper = value.trim().toUpperCase();
  return (BASE_CURRENCIES as readonly string[]).includes(upper)
    ? (upper as BaseCurrency)
    : DEFAULT_BASE_CURRENCY;
}

/**
 * The book whose calendar and default benchmark a consolidated figure in this
 * base currency is reported on.
 *
 * A rupee figure is reported the way every Indian statement is: on the
 * April–March financial year and against the Indian book's index. A dollar
 * figure is reported on the calendar year against the S&P 500. Measuring a
 * rupee total against a dollar index would fold the currency move into alpha.
 */
export function baseMarketFor(base: BaseCurrency): Market {
  return base === 'INR' ? 'INDIA' : 'US';
}

/**
 * What one unit of `from` is worth in `base`, at `usdInr` rupees per dollar.
 *
 * Throws on a currency outside the pair rather than returning 1: a third
 * currency reaching this function means a book was added without an FX route,
 * and treating its amounts as already in the base currency would be silently
 * wrong by the whole exchange rate.
 */
export function conversionFactor(from: string, base: BaseCurrency, usdInr: number): number {
  if (from === base) return 1;
  if (!(usdInr > 0)) throw new Error(`Invalid USD/INR rate: ${usdInr}`);
  if (from === 'USD' && base === 'INR') return usdInr;
  if (from === 'INR' && base === 'USD') return 1 / usdInr;
  throw new Error(`No FX route from ${from} to ${base}`);
}
