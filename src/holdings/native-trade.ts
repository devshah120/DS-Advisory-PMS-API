import { BadRequestException } from '@nestjs/common';
import { TRADE_CURRENCIES } from '../common/trade-currency';

/**
 * A trade made in a currency other than the book's.
 *
 * `Transaction.amount` and `Holding.averageCost` are ALWAYS in the book's
 * currency: XIRR, fees, tax lots and every total add them up without asking.
 * What the trade actually cost in its own currency, and the rate that turned
 * it into the book's, are kept beside them, so the conversion can be audited
 * and corrected. The base amount is always calculated here from those two and
 * never accepted from a caller, so the three cannot disagree.
 */
export interface NativeInput {
  tradeCurrency?: string;
  /** Total consideration in `tradeCurrency`. */
  amountNative?: number;
  /** Book currency per ONE unit of `tradeCurrency`: 0.00618 for yen into dollars. */
  fxRateToBase?: number;
}

export interface NativeColumns {
  tradeCurrency: string;
  priceNative: number;
  amountNative: number;
  fxRateToBase: number;
}

export interface NativeTrade {
  /** In the book's currency. */
  amount: number;
  columns: NativeColumns;
}

const positive = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;

/** The trade in both currencies, or null when it was made in the book's own. */
export function nativeTrade(input: NativeInput, quantity: number, book: string): NativeTrade | null {
  const { tradeCurrency, amountNative, fxRateToBase } = input;
  if (!tradeCurrency) {
    if (amountNative !== undefined || fxRateToBase !== undefined) {
      throw new BadRequestException('A native amount or FX rate needs the trade currency');
    }
    return null;
  }
  if (tradeCurrency === book) return null;
  if (!TRADE_CURRENCIES.has(tradeCurrency)) throw new BadRequestException(`Unknown trade currency "${tradeCurrency}"`);
  if (!positive(amountNative)) throw new BadRequestException(`Enter the amount in ${tradeCurrency}`);
  if (!positive(fxRateToBase)) throw new BadRequestException(`Enter the ${tradeCurrency}/${book} rate on the trade date`);

  const size = Math.abs(quantity);
  return {
    amount: amountNative * fxRateToBase,
    columns: { tradeCurrency, priceNative: size > 0 ? amountNative / size : 0, amountNative, fxRateToBase },
  };
}

interface NativeRow {
  quantity?: number | null;
  amount: number;
  tradeCurrency?: string | null;
  amountNative?: number | null;
  fxRateToBase?: number | null;
}

/**
 * What an edit to a foreign trade writes, or null for an ordinary row.
 *
 * Editing the native amount or the rate recalculates the base amount. Editing
 * only the base amount (what an older screen sends) keeps the rate and moves
 * the native amount, so the pair still multiplies out.
 */
export function editNativeTrade(
  row: NativeRow,
  patch: { quantity?: number | null; amount?: number; amountNative?: number; fxRateToBase?: number },
): { amount: number; price: number; amountNative: number; priceNative: number; fxRateToBase: number } | null {
  const touchesNative = patch.amountNative !== undefined || patch.fxRateToBase !== undefined;
  if (!row.tradeCurrency) {
    if (touchesNative) throw new BadRequestException('This trade was booked in the book currency and has no FX rate');
    return null;
  }
  const fxRateToBase = patch.fxRateToBase ?? row.fxRateToBase;
  if (!positive(fxRateToBase)) throw new BadRequestException('The FX rate must be greater than zero');

  const amountNative = touchesNative
    ? (patch.amountNative ?? row.amountNative ?? 0)
    : patch.amount !== undefined
      ? Math.abs(patch.amount) / fxRateToBase
      : (row.amountNative ?? Math.abs(row.amount) / fxRateToBase);
  if (!(amountNative >= 0)) throw new BadRequestException('The native amount must be zero or more');

  const amount = amountNative * fxRateToBase;
  const size = Math.abs(patch.quantity ?? row.quantity ?? 0);
  return {
    amount,
    price: size > 0 ? amount / size : 0,
    amountNative,
    priceNative: size > 0 ? amountNative / size : 0,
    fxRateToBase,
  };
}

/**
 * A holding's native average cost after something other than a trade restated
 * its base one (a split, a demerger). The same fraction applies to both: a
 * split halves the cost per share in every currency. Nothing to write for a
 * position with no native cost.
 */
export function restateNativeCost(
  held: { averageCost: number; averageCostNative?: number | null } | null | undefined,
  averageCost: number,
): { averageCostNative?: number | null } {
  if (held?.averageCostNative == null) return {};
  return { averageCostNative: held.averageCost > 0 ? (held.averageCostNative * averageCost) / held.averageCost : null };
}
