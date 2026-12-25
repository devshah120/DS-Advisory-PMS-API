import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '../../config/config.service';
import { HistoricalPriceService } from '../../historical-price/historical-price.service';
import { quoteWindowEnd } from '../../market/market.service';
import { MARKETS, Market } from '../../common/market-scope';
import { USDINR_SPOT_SYMBOL } from '../../fx/fx-spot.service';
import { IndicatorCode, MacroMove, MacroSnapshot } from './macro.types';

const FRED = 'https://api.stlouisfed.org/fred/series/observations';
const FRED_TIMEOUT_MS = 8000;

const iso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * How the main market indicators moved over a period, from the close it opens
 * on to its last close.
 *
 * Prices come from HistoricalPriceService, the source every valuation uses, so
 * the index move here and the benchmark in the pack are read off one series. A
 * close it cannot vouch for ('stale') is reported as missing, not used.
 *
 * The federal funds rate is not a market price. It needs a free FRED key
 * (FRED_API_KEY) and is skipped without one. No feed we have carries the RBI
 * repo rate, so the advisor is asked for it.
 */
@Injectable()
export class MacroSnapshotService {
  private readonly logger = new Logger(MacroSnapshotService.name);
  private readonly cache = new Map<string, { value: Promise<MacroSnapshot>; expires: number }>();

  constructor(
    private prices: HistoricalPriceService,
    private config: ConfigService,
  ) {}

  /** Kept as long as the live quotes behind it, because every pack of a period asks for the same one. */
  snapshot(market: Market, from: Date, to: Date): Promise<MacroSnapshot> {
    const now = Date.now();
    for (const [key, entry] of this.cache) if (entry.expires <= now) this.cache.delete(key);

    const key = `${market}|${iso(from)}|${iso(to)}`;
    const kept = this.cache.get(key);
    if (kept) return kept.value;
    const value = this.measure(market, from, to);
    this.cache.set(key, { value, expires: quoteWindowEnd(now) });
    return value;
  }

  private async measure(market: Market, from: Date, to: Date): Promise<MacroSnapshot> {
    const index = MARKETS[market].defaultBenchmark;
    const moves = await Promise.all([
      this.price('BENCHMARK', index.name, index.symbol, from, to),
      this.price('US10Y', 'US 10-year Treasury yield', '^TNX', from, to, 'percent'),
      this.price('WTI', 'WTI crude oil', 'CL=F', from, to),
      this.price('GOLD', 'Gold', 'GC=F', from, to),
      this.price('USDINR', 'USD/INR', USDINR_SPOT_SYMBOL, from, to),
      this.fedFunds(from, to),
    ]);

    const missing = moves.filter((m): m is string => typeof m === 'string');
    if (market === 'INDIA') missing.push('RBI repo rate');
    return {
      from: iso(from),
      to: iso(to),
      moves: moves.filter((m): m is MacroMove => typeof m !== 'string'),
      missing,
    };
  }

  /** The move, or the indicator's name when either end cannot be verified. */
  private async price(
    code: IndicatorCode,
    label: string,
    symbol: string,
    from: Date,
    to: Date,
    unit: MacroMove['unit'] = 'level',
  ): Promise<MacroMove | string> {
    try {
      const [start, end] = await Promise.all([
        this.prices.resolveClose(symbol, from),
        this.prices.resolveClose(symbol, to),
      ]);
      if (!start || !end || start.status === 'stale' || end.status === 'stale' || start.price <= 0) return label;
      return {
        code,
        label,
        start: start.price,
        end: end.price,
        startDate: start.priceDate,
        endDate: end.priceDate,
        unit,
        source: 'Yahoo Finance',
      };
    } catch (error) {
      this.logger.warn(`${label} could not be measured: ${(error as Error).message}`);
      return label;
    }
  }

  private async fedFunds(from: Date, to: Date): Promise<MacroMove | string> {
    const label = 'Federal funds rate';
    const key = this.config.get('fredApiKey');
    if (!key) return label;
    try {
      // From ten days earlier: the opening day may be a holiday with no figure.
      const params = new URLSearchParams({
        series_id: 'DFF',
        api_key: key,
        file_type: 'json',
        observation_start: iso(new Date(from.getTime() - 10 * 86_400_000)),
        observation_end: iso(to),
      });
      const res = await fetch(`${FRED}?${params}`, { signal: AbortSignal.timeout(FRED_TIMEOUT_MS) });
      if (!res.ok) throw new Error(`FRED answered ${res.status}`);
      const { observations = [] } = (await res.json()) as { observations?: Array<{ date: string; value: string }> };
      // FRED writes a missing day as ".".
      const days = observations
        .map((o) => ({ date: o.date, value: Number(o.value) }))
        .filter((o) => Number.isFinite(o.value));
      const start = [...days].reverse().find((o) => o.date <= iso(from));
      const end = days[days.length - 1];
      if (!start || !end || end.date <= start.date) return label;
      return {
        code: 'FED_FUNDS',
        label,
        start: start.value,
        end: end.value,
        startDate: start.date,
        endDate: end.date,
        unit: 'percent',
        source: 'FRED (DFF)',
      };
    } catch (error) {
      // The message, never the URL: it carries the key.
      this.logger.warn(`${label} could not be read: ${(error as Error).name}`);
      return label;
    }
  }
}
