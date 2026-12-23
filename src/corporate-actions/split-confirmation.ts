/**
 * Corroborating a split from the market itself.
 *
 * A split reported only by Yahoo scores 75, below the 90 the scheduler wants
 * before it changes share counts on its own. A second data feed would lift it,
 * but the book's plans cover few symbols (see ggc-dividend-entitlement). There
 * is a second, independent witness for every split anyway: the price. On the
 * ex-date the quote falls by the split ratio, so the eve close divided by the
 * ex-date close should be about the multiplier.
 *
 * "About" is the whole judgement. The ex-date session also moves on its own
 * news, so the observed ratio is the multiplier times one day's return. A 25%
 * band accepts any ordinary day (SNDK's 8-for-1 printed 9.53, a -16% day) while
 * still telling a 2-for-1 from a 3-for-1 (×1.5) or a 4-for-1 (×2). It cannot
 * tell 3-for-2 from 2-for-1 (×1.33), and does not need to: if a feed has the
 * ratio that wrong the prices will usually disagree by more, and if not the
 * split simply waits for a person, which is the safe failure.
 */
export const SPLIT_PRICE_TOLERANCE = 1.25;

export interface SplitPriceCheck {
  confirmed: boolean;
  /** eve close / ex-date close. Null when either close is missing. */
  implied: number | null;
  reason: string;
}

export function confirmSplitByPrice(input: {
  /** Shares after per share before (newRatio / oldRatio). */
  multiplier: number;
  eveClose: number | null;
  exClose: number | null;
  tolerance?: number;
}): SplitPriceCheck {
  const { multiplier, eveClose, exClose } = input;
  const tolerance = input.tolerance ?? SPLIT_PRICE_TOLERANCE;

  if (!(multiplier > 0) || !Number.isFinite(multiplier)) {
    return { confirmed: false, implied: null, reason: 'the split has no usable ratio' };
  }
  if (!eveClose || !exClose || eveClose <= 0 || exClose <= 0) {
    return { confirmed: false, implied: null, reason: 'no settled close for the ex-date and the session before it' };
  }

  const implied = eveClose / exClose;
  const off = Math.abs(Math.log(implied / multiplier));
  // A small split (5-for-4) is within the band even if the price did not move,
  // so the move must also look more like the split than like no split.
  const confirmed = off <= Math.log(tolerance) && off < Math.abs(Math.log(implied));
  const fmt = (n: number) => (Math.round(n * 1000) / 1000).toString();

  return {
    confirmed,
    implied,
    reason: confirmed
      ? `price confirms it: ${fmt(eveClose)} → ${fmt(exClose)} implies ${fmt(implied)}× against ${fmt(multiplier)}×`
      : `price does not confirm it: ${fmt(eveClose)} → ${fmt(exClose)} implies ${fmt(implied)}×, ` +
        `not ${fmt(multiplier)}× (within ${Math.round((tolerance - 1) * 100)}%)`,
  };
}
