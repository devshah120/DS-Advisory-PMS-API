import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { HistoricalPriceService, PriceStatus } from '../historical-price/historical-price.service';

/**
 * The market (spot) USD/INR rate, for VALUING the Global Consolidated view.
 *
 * TWO RATES, TWO JOBS. The product holds two USD/INR series and they are not
 * interchangeable:
 *
 *   - Spot (this service): Yahoo's `USDINR=X`, the interbank mid. It is what a
 *     dollar holding is worth in rupees today, so it values net worth and
 *     prices every flow in a consolidated return.
 *   - SBI TT buying card (reports/tax/fx-rate.service.ts, `fx_rates`): the rate
 *     Rule 115 and Schedule FA prescribe for TAX. It runs 0.5–1% below spot,
 *     so using it here would understate every dollar asset by that much.
 *
 * WHERE THE SPOT SERIES LIVES. Not in a table of its own: `USDINR=X` closes
 * are already stored as PriceBar rows, because the S&P 500 (INR) benchmark is
 * priced as ^GSPC × USDINR=X. Reading them through HistoricalPriceService means
 * the consolidated view and that benchmark convert with the same rate on the
 * same day, and the store heals itself the same way (a missing session is
 * fetched and written back). A second copy in another collection would be a
 * second answer to "what was the rate on the 30th" that could drift.
 *
 * TODAY is the live quote, like every holding valued today
 * (HistoricalPriceService.resolveClose): a total valued at live prices and
 * yesterday's rate would mix two instants.
 */

export const USDINR_SPOT_SYMBOL = 'USDINR=X';
export const USDINR_SPOT_SOURCE = 'Yahoo Finance USDINR=X (spot)';

export interface FxSpot {
  pair: 'USDINR';
  /** Rupees per dollar. */
  rate: number;
  /** The session the rate is from (YYYY-MM-DD); today when live. */
  rateDate: string;
  /** live / close / stale — see PriceStatus. A stale rate is shown as such. */
  status: PriceStatus;
  source: string;
}

/** One currency pair on a date, for the Add Position form and the audit fields. */
export interface PairRate {
  from: string;
  to: string;
  /** Units of `to` per one `from`. */
  rate: number;
  rateDate: string;
  status: PriceStatus;
  source: string;
}

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

@Injectable()
export class FxSpotService {
  private readonly logger = new Logger(FxSpotService.name);

  constructor(private prices: HistoricalPriceService) {}

  /** The rate now: the live quote, else the last stored close (flagged stale). */
  latest(): Promise<FxSpot> {
    return this.rateOn(new Date());
  }

  /** Any pair, crossed through the dollar. Refuses rather than guessing a rate. */
  async pair(from: string, to: string, date: Date): Promise<PairRate> {
    const resolved = await this.prices.rateOn(from, to, date);
    if (!resolved) {
      throw new ServiceUnavailableException(`No ${from}/${to} rate is available on or before ${isoDay(date)}.`);
    }
    return { from, to, ...resolved, source: 'Yahoo Finance (spot)' };
  }

  /** The close on or before `date` (live for today). */
  async rateOn(date: Date): Promise<FxSpot> {
    const resolved = await this.prices.resolveClose(USDINR_SPOT_SYMBOL, date);
    if (!resolved) {
      throw new ServiceUnavailableException(
        `No USD/INR rate is available on or before ${isoDay(date)}, so the books cannot be consolidated.`,
      );
    }
    return {
      pair: 'USDINR',
      rate: resolved.price,
      rateDate: resolved.priceDate,
      status: resolved.status,
      source: USDINR_SPOT_SOURCE,
    };
  }

  /**
   * One lookup for many dates — a window's opening, closing and every flow in
   * between. Past dates are answered from a single close series (one fetch at
   * most, not one per flow); today, or a later date, from the live quote.
   *
   * The returned function throws for a date before the series starts, rather
   * than guessing: a flow converted at no rate has no meaning.
   */
  async lookup(dates: Date[]): Promise<(date: Date) => FxSpot> {
    const today = isoDay(new Date());
    const days = [...new Set(dates.map(isoDay))].sort();
    const past = days.filter((d) => d < today);
    const needsLive = days.some((d) => d >= today);

    let seriesDays: string[] = [];
    let closeAt: ((d: Date) => number | null) | null = null;
    if (past.length) {
      const series = await this.prices.closeSeries(
        [USDINR_SPOT_SYMBOL],
        new Date(`${past[0]}T00:00:00.000Z`),
        new Date(`${past[past.length - 1]}T00:00:00.000Z`),
        past,
      );
      const s = series.get(USDINR_SPOT_SYMBOL);
      if (s) {
        seriesDays = s.days;
        closeAt = s.at;
      }
    }

    const live = needsLive ? await this.latest() : null;

    return (date: Date): FxSpot => {
      const day = isoDay(date);
      if (day >= today && live) return live;

      const rate = closeAt?.(date) ?? null;
      if (rate === null) {
        throw new ServiceUnavailableException(
          `No USD/INR rate is stored on or before ${day}, so this window cannot be consolidated.`,
        );
      }
      return {
        pair: 'USDINR',
        rate,
        rateDate: lastOnOrBefore(seriesDays, day) ?? day,
        status: 'close',
        source: USDINR_SPOT_SOURCE,
      };
    };
  }

  /**
   * Makes sure yesterday's close is stored. Asking HistoricalPriceService for a
   * session the store lacks fetches the 30 days around it and writes them back,
   * so one call a night keeps the series continuous and also fills any gap a
   * missed night left.
   */
  async refresh(): Promise<FxSpot> {
    const yesterday = new Date();
    yesterday.setUTCDate(yesterday.getUTCDate() - 1);
    const spot = await this.rateOn(yesterday);
    this.logger.log(`USD/INR spot refreshed: ${spot.rate} on ${spot.rateDate} (${spot.status})`);
    return spot;
  }
}

/** The last entry of sorted `days` on or before `day`. */
function lastOnOrBefore(days: string[], day: string): string | null {
  let lo = 0;
  let hi = days.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (days[mid] <= day) lo = mid + 1;
    else hi = mid;
  }
  return lo > 0 ? days[lo - 1] : null;
}
