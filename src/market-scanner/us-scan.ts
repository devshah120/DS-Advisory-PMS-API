import { LOOKBACKS, MIN_SESSIONS_FOR_EXTREMES, WINDOW_SESSIONS } from './scan';

/**
 * The US scan: 52-week highs and lows and volume shockers over NYSE and Nasdaq
 * stocks, from Yahoo's daily bars.
 *
 * Unlike the Indian exchange files, Yahoo's bars are already restated for
 * splits as of the day they are fetched, so nothing is restated here. Instead a
 * stock whose split falls after its stored history is fetched again whole (see
 * UsMarketScannerService), which keeps every stored series in one share basis.
 */

export interface UsBar {
  date: string;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface UsSplit {
  date: string;
  /** "4:1" for four new shares for one. */
  ratio: string;
}

export interface UsChart {
  name: string | null;
  /** Yahoo's exchange code: NMS, NYQ, PCX… */
  exchangeCode: string | null;
  /** Yahoo's exchange name: NasdaqGS, NYSE, NYSEArca… What TradingView's prefix is worked out from. */
  listing: string | null;
  /** EQUITY, ETF, MUTUALFUND… */
  instrumentType: string | null;
  bars: UsBar[];
  splits: UsSplit[];
}

export interface UsSeries {
  ticker: string;
  name: string;
  exchange: 'NYSE' | 'NASDAQ' | 'CBOE';
  listing: string;
  kind: 'STOCK' | 'ETF';
  sector: string | null;
  bars: UsBar[];
  splits: UsSplit[];
}

export interface UsScanRow {
  /** As Yahoo and the rest of the app spell it: AAPL, BRK-B. */
  ticker: string;
  name: string;
  exchange: 'NYSE' | 'NASDAQ' | 'CBOE';
  listing: string;
  kind: 'STOCK' | 'ETF';
  sector: string | null;
  close: number;
  dayChangePct: number | null;
  high52: number;
  high52Date: string;
  low52: number;
  low52Date: string;
  isHigh: boolean;
  isLow: boolean;
  pctFromHigh: number;
  pctFromLow: number;
  volume: number;
  avgVol5: number | null;
  avgVol10: number | null;
  avgVol20: number | null;
  /** Close × volume, in dollars. */
  dollarVolume: number;
  sessions: number;
  /** The latest split inside the window; the prices before it are restated by Yahoo. */
  adjustment: { date: string; label: string } | null;
}

const NY = 'America/New_York';
/** Yahoo's daily bar settles a few minutes after the 4 PM close. */
const SETTLED_AFTER_MINUTES = 16 * 60 + 20;

/**
 * The last New York date whose session has closed. Before 4:20 PM ET today's
 * bar is still moving, so a Refresh pressed during the session must not store
 * it as a close.
 */
export function settledThrough(nowMs: number): string {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone: NY,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(nowMs))
      .map((p) => [p.type, p.value]),
  );
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  const minutes = Number(parts.hour) * 60 + Number(parts.minute);
  if (minutes >= SETTLED_AFTER_MINUTES) return today;
  return new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
}

/** A Yahoo v8 chart response as daily bars through `settled`, oldest first. Null when Yahoo has no series. */
export function parseChart(json: any, settled: string): UsChart | null {
  const result = json?.chart?.result?.[0];
  if (!result) return null;
  const meta = result.meta ?? {};
  const gmtOffset: number = typeof meta.gmtoffset === 'number' ? meta.gmtoffset : 0;
  // Yahoo stamps a daily bar at the session's open, in the exchange's own calendar.
  const day = (epochSeconds: number) => new Date((epochSeconds + gmtOffset) * 1000).toISOString().slice(0, 10);

  const timestamps: number[] = result.timestamp ?? [];
  const q = result.indicators?.quote?.[0] ?? {};
  const byDate = new Map<string, UsBar>();
  timestamps.forEach((t, i) => {
    const close = q.close?.[i];
    if (typeof close !== 'number' || !(close > 0)) return;
    const date = day(t);
    if (date > settled) return;
    const high = typeof q.high?.[i] === 'number' ? q.high[i] : close;
    const low = typeof q.low?.[i] === 'number' ? q.low[i] : close;
    byDate.set(date, {
      date,
      high: Math.max(high, close),
      low: Math.min(low, close),
      close,
      volume: typeof q.volume?.[i] === 'number' ? q.volume[i] : 0,
    });
  });

  const splits = Object.values<{ date: number; numerator: number; denominator: number }>(result.events?.splits ?? {})
    .filter((s) => s.numerator > 0 && s.denominator > 0)
    .map((s) => ({ date: day(s.date), ratio: `${s.numerator}:${s.denominator}` }))
    .sort((a, b) => a.date.localeCompare(b.date));

  return {
    name: meta.longName || meta.shortName || null,
    exchangeCode: meta.exchangeName ?? null,
    listing: meta.fullExchangeName ?? null,
    instrumentType: meta.instrumentType ?? null,
    bars: [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)),
    splits,
  };
}

/** Stored bars with fresh ones laid over them: a date in both takes the fresh bar. */
export function mergeBars(stored: UsBar[], fresh: UsBar[]): UsBar[] {
  const byDate = new Map(stored.map((b) => [b.date, b]));
  for (const b of fresh) byDate.set(b.date, b);
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * The market's sessions, newest WINDOW_SESSIONS of them, oldest first: every
 * date at least a fifth of the stocks have a bar for. The share keeps one
 * stray bar (a print on a holiday) from becoming a session of its own.
 */
export function sessionCalendar(series: Array<{ bars: UsBar[] }>): string[] {
  const counts = new Map<string, number>();
  for (const s of series) for (const b of s.bars) counts.set(b.date, (counts.get(b.date) ?? 0) + 1);
  const floor = Math.max(1, Math.floor(series.length / 5));
  return [...counts.entries()]
    .filter(([, n]) => n >= floor)
    .map(([d]) => d)
    .sort()
    .slice(-WINDOW_SESSIONS);
}

/**
 * Every stock with a bar on the calendar's last session, measured over the
 * calendar. The same rules as the Indian scan: a high is today's high at or
 * above every high in the window; averages are over the sessions before today,
 * a session without a bar counting as zero volume, and are null until the
 * stock has been listed for that many sessions.
 */
export function scanUs(series: UsSeries[], calendar: string[]): UsScanRow[] {
  if (!calendar.length) return [];
  const asOf = calendar[calendar.length - 1];
  const index = new Map(calendar.map((d, i) => [d, i]));
  const last = calendar.length - 1;
  const out: UsScanRow[] = [];

  for (const s of series) {
    const bars = s.bars.filter((b) => index.has(b.date));
    const today = bars[bars.length - 1];
    if (!today || today.date !== asOf) continue;

    const firstIdx = index.get(bars[0].date) as number;
    const sessions = last - firstIdx + 1;
    const seasoned = sessions >= MIN_SESSIONS_FOR_EXTREMES;

    let high52 = -Infinity;
    let high52Date = asOf;
    let low52 = Infinity;
    let low52Date = asOf;
    for (const b of bars) {
      // Ties go to the later day, so a stock that matches its high is at it today.
      if (b.high >= high52) [high52, high52Date] = [b.high, b.date];
      if (b.low <= low52) [low52, low52Date] = [b.low, b.date];
    }

    const volumeAt = new Map(bars.map((b) => [index.get(b.date) as number, b.volume]));
    const average = (n: number): number | null => {
      if (firstIdx > last - n) return null;
      let total = 0;
      for (let i = last - n; i < last; i++) total += volumeAt.get(i) ?? 0;
      return total > 0 ? total / n : null;
    };
    const prev = bars.length > 1 ? bars[bars.length - 2] : null;
    const split = s.splits.filter((x) => x.date > calendar[0] && x.date <= asOf).pop() ?? null;
    const [avgVol5, avgVol10, avgVol20] = LOOKBACKS.map(average);

    out.push({
      ticker: s.ticker,
      name: s.name,
      exchange: s.exchange,
      listing: s.listing,
      kind: s.kind,
      sector: s.sector,
      close: today.close,
      dayChangePct: prev ? (today.close / prev.close - 1) * 100 : null,
      high52,
      high52Date,
      low52,
      low52Date,
      isHigh: seasoned && high52Date === asOf,
      isLow: seasoned && low52Date === asOf,
      pctFromHigh: (today.close / high52 - 1) * 100,
      pctFromLow: (today.close / low52 - 1) * 100,
      volume: today.volume,
      avgVol5,
      avgVol10,
      avgVol20,
      dollarVolume: today.close * today.volume,
      sessions,
      adjustment: split ? { date: split.date, label: `SPLIT ${split.ratio}` } : null,
    });
  }
  return out;
}
