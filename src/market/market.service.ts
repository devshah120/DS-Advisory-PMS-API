import {
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { AmfiService } from './amfi/amfi.service';
import { MasterOverrideStore, PriceOverride } from './master-override.store';
import { isMutualFundSymbol } from '../common/asset-class';
import { FALLBACK_SYMBOLS, SymbolProfile, deriveTheme } from './symbol-fallback';
import {
  Market,
  currencyForMarket,
  displaySymbol,
  marketForSymbol,
  normalizeSymbol,
} from '../common/market-scope';
import { isForeignListing, nativeCurrencyOf, parseQuoteCurrency } from '../common/trade-currency';

/**
 * Yahoo could not be asked: a 429, a 5xx, a timeout. Not the same as "Yahoo
 * does not know this symbol" (NotFoundException), which is a fact about the
 * security; this is a fact about the moment. Holdings reads keep the stored
 * price on it and do NOT mark the row Needs Review — on a cloud host Yahoo
 * refuses a share of every 156-symbol burst, and flagging those flagged every
 * row (2026-12-21).
 */
export class QuoteUnavailableError extends ServiceUnavailableException {}

export interface LookupResult extends SymbolProfile {
  theme: string;
  /**
   * Where the classification came from, so the UI can flag guessed data.
   * 'manual': the price is one a person fixed in the security master.
   */
  source: 'yahoo' | 'fallback' | 'amfi' | 'manual';
  /**
   * True when `currency` is the provider's own answer; false when it was
   * inferred from the exchange, which the Add Position form lets a person
   * correct.
   */
  currencyConfirmed: boolean;
  /** Set when the price was rescaled from a minor unit (pence to pounds). */
  priceNote?: string;
  /** Which book this symbol trades in, derived from its suffix. */
  market: Market;
  /** The ticker without its exchange suffix — 'RELIANCE.NS' reads as 'RELIANCE'. */
  displayTicker: string;
}

export interface DailyClose {
  /** ISO date (YYYY-MM-DD), in the exchange's local trading day. */
  date: string;
  /**
   * Yahoo's close, adjusted for every split since. Continuous across a split,
   * so it is the right series for returns and charts — and the wrong number to
   * multiply a ledger quantity by on any date before that split.
   */
  close: number;
  /**
   * What the stock actually closed at that day, with Yahoo's split adjustment
   * undone. This is the price a share count from the ledger is valued at:
   * 100 RELIANCE.NS on 1-Oct-2024 were worth 100 × ~2,930, not 100 × ~1,465,
   * which is what `close` reports after the 1:1 bonus later that month.
   */
  rawClose: number;
}

/** A security's move over the current session, against the prior session's close. */
export interface DayChange {
  currentPrice: number;
  priorClose: number;
  changePercent: number;
}

/** A security's market capitalisation, for the size-band (small/mid/large cap) split. */
export interface MarketCapQuote {
  /**
   * Market capitalisation in INR (the firm's bands are set in crore), converted
   * from the listing's own currency where that isn't INR. Null when Yahoo
   * reports none: ETFs and funds, and symbols it doesn't know.
   */
  marketCapInr: number | null;
  /**
   * The cap in its listing currency (`currency`), unconverted. US books band on
   * this in dollars ($10bn / $50bn), so they don't depend on the FX rate.
   */
  marketCap: number | null;
  /** The currency Yahoo reported the cap in before conversion; null with no cap. */
  currency: string | null;
  /** Yahoo's quoteType for the symbol as held ('EQUITY', 'ETF', 'MUTUALFUND'…). */
  quoteType: string | null;
  /**
   * The security master's Cap/Type line, when one is set ('Bond ETF',
   * 'Individual Bond / CD', 'Delisted', or a pinned 'Large Cap'…). Wins over
   * any band the cap figure would imply. See common/security-master.ts.
   */
  instrumentType?: string | null;
  /**
   * The security master's asset class (EQUITY | FIXED_INCOME | COMMODITIES |
   * CASH), when one is recorded. The exports group holdings and weigh each
   * sleeve by it.
   */
  assetCategory?: string | null;
}

/** One row of Yahoo's v7 batch quote, reduced to what the size bands need. */
interface YahooQuote {
  marketCap: number | null;
  currency: string | null;
  quoteType: string | null;
  price: number | null;
}

const YAHOO = 'https://query2.finance.yahoo.com';
const REQUEST_TIMEOUT_MS = 6000;
/** Symbols per v7 quote request; Yahoo accepts more, but long URLs start failing. */
const QUOTE_BATCH_SIZE = 50;
/** Upper bound on one market-caps call, comfortably above the largest household. */
const MAX_MARKET_CAP_SYMBOLS = 300;

/**
 * Where else to look when the held symbol carries no market cap. Yahoo quotes
 * an NSE Emerge listing live as 'AIMTRON-SM.NS' but reports its market cap only
 * on the bare 'AIMTRON.NS'; a BSE-only smallcap stored under '.NS' has its
 * figures on '.BO' (the same retry `lookup` and `history` apply).
 */
function marketCapAlternates(symbol: string): string[] {
  const emerge = EMERGE_SYMBOL.exec(symbol);
  if (emerge) return [`${emerge[1]}.NS`, `${emerge[1]}.BO`];
  if (symbol.endsWith('.NS')) return [`${symbol.slice(0, -3)}.BO`];
  return [];
}

// Yahoo rejects requests that don't look like a browser.
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36';

const NSE = 'https://www.nseindia.com';
/** Calendar days per NSE archive request — about 62 sessions, under the ~70 it returns. */
const NSE_CHUNK_DAYS = 90;

/** An NSE Emerge (SME) symbol as Yahoo quotes it: 'AIMTRON-SM.NS' → base 'AIMTRON'. */
const EMERGE_SYMBOL = /^(.+)-(SM|ST)\.NS$/;
/** NSE's series codes for the Emerge platform (regular SME lots, and trade-for-trade). */
const EMERGE_SERIES = new Set(['SM', 'ST']);

const MONTHS: Record<string, string> = {
  Jan: '01', Feb: '02', Mar: '03', Apr: '04', May: '05', Jun: '06',
  Jul: '07', Aug: '08', Sep: '09', Oct: '10', Nov: '11', Dec: '12',
};

/** NSE's '30-Sep-2026' as '2026-09-30'; null if it is not in that form. */
function parseNseDate(value: unknown): string | null {
  const m = typeof value === 'string' ? /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(value) : null;
  const month = m && MONTHS[m[2]];
  return month ? `${m![3]}-${month}-${m![1]}` : null;
}

function sortBars(byDate: Map<string, DailyClose>): DailyClose[] {
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

/** One series from two, oldest first; on a date both hold, `preferred`'s bar wins. */
function mergeBars(archive: DailyClose[], preferred: DailyClose[]): DailyClose[] {
  const byDate = new Map(archive.map((b) => [b.date, b]));
  for (const b of preferred) byDate.set(b.date, b);
  return sortBars(byDate);
}

/** How long one set of live prices serves every screen. */
export const QUOTE_WINDOW_MS = 2 * 60 * 1000;

/** The start of the quote window `now` falls in: the time a valuation's prices are stamped with. */
export function quoteWindowStart(now: number = Date.now()): Date {
  return new Date(now - (now % QUOTE_WINDOW_MS));
}

/** When every price fetched in the current window expires, whenever in it each was fetched. */
export function quoteWindowEnd(now: number = Date.now()): number {
  return quoteWindowStart(now).getTime() + QUOTE_WINDOW_MS;
}

@Injectable()
export class MarketService {
  private readonly logger = new Logger(MarketService.name);

  // Classification data (company/sector/industry) is effectively static, but
  // this cache also carries currentPrice, which is not — a hoisted holdings
  // read can otherwise show a quote that's stale by up to a full cache
  // lifetime. Kept short so "Last Price" tracks the market during the
  // session; still long enough to collapse a fast-typing user's per-keystroke
  // lookups and the burst of identical calls one holdings list fires.
  //
  // Every quote expires at the same moment (see quoteWindowEnd), so all the
  // screens that value a book inside one window use one set of prices.
  private readonly cache = new Map<string, { value: LookupResult; expiresAt: number }>();
  /** Lookups under way, so two requests that miss together get one answer. */
  private readonly pending = new Map<string, Promise<LookupResult>>();

  // The last answer that carried a price, kept past the cache's lifetime. When
  // Yahoo refuses a refresh, a quote from earlier today is a better answer than
  // the stored ledger price or an error — so it is served, up to this age.
  private readonly lastPriced = new Map<string, { value: LookupResult; at: number }>();
  private static readonly STALE_QUOTE_MAX_MS = 24 * 60 * 60 * 1000;

  // Daily closes only change once a day (at market close), so a cache keyed by
  // ticker+fromDate can live a lot longer than the quote/classification cache.
  private readonly historyCache = new Map<string, { value: DailyClose[]; expiresAt: number }>();
  private static readonly HISTORY_CACHE_TTL_MS = 4 * 60 * 60 * 1000;

  // Day changes move with the live price, so this expires far sooner than the
  // daily-close cache — long enough to collapse the burst of identical lookups
  // one dashboard load fires, short enough that the board stays current.
  private readonly dayChangeCache = new Map<string, { value: DayChange; expiresAt: number }>();
  private static readonly DAY_CHANGE_CACHE_TTL_MS = 60 * 1000;

  // A market cap moves with the price, but the size bands it feeds are an
  // order of magnitude wide — hours-old figures classify the same stock the
  // same way, and an export of a 60-name household shouldn't refetch them all.
  private readonly marketCapCache = new Map<string, { value: MarketCapQuote; expiresAt: number }>();
  private static readonly MARKET_CAP_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

  // `quoteSummary` requires a cookie+crumb pair; both are reusable for a while.
  private session: { cookie: string; crumb: string; expiresAt: number } | null = null;
  private static readonly SESSION_TTL_MS = 30 * 60 * 1000;

  /**
   * Mutual funds (INF… ISINs) are priced from AMFI, not Yahoo. Optional so the
   * specs that construct this service bare still can; Nest always injects it.
   */
  private readonly amfi: AmfiService;

  /**
   * Manual prices and Cap/Type lines from the security master. Optional for
   * the same reason as `amfi`; without it every symbol is priced live.
   */
  private readonly overrides: MasterOverrideStore | null;

  /**
   * The currency Yahoo last quoted a foreign listing in. A listing does not
   * change currency, so an answer is kept for the life of the process.
   */
  private readonly quoteCurrencies = new Map<string, string>();

  constructor(@Optional() amfi?: AmfiService, @Optional() overrides?: MasterOverrideStore) {
    this.amfi = amfi ?? new AmfiService();
    this.overrides = overrides ?? null;
  }

  /**
   * Drops a symbol's cached quote and the master's overrides, so the next
   * lookup reflects an edit made in the Edit Security dialog straight away.
   */
  invalidate(symbol: string): void {
    this.cache.delete(symbol.trim().toUpperCase());
    this.lastPriced.delete(symbol.trim().toUpperCase());
    this.marketCapCache.delete(symbol.trim().toUpperCase());
    this.overrides?.invalidate();
  }

  /**
   * Resolves a ticker to its profile and live price.
   *
   * `market` is a hint for how to interpret a BARE ticker, not a filter: an
   * Indian mandate's user types "RELIANCE", which Yahoo knows nothing about
   * until it becomes "RELIANCE.NS". A symbol that already carries a suffix (or a
   * '^' index) is passed through untouched, so this stays a no-op for the US
   * book and for anyone who types the fully-qualified symbol themselves.
   */
  async lookup(rawTicker: string, market?: Market): Promise<LookupResult> {
    const input = rawTicker.trim().toUpperCase();
    if (!input) throw new NotFoundException('Ticker is required');

    const ticker = market ? normalizeSymbol(input, market) : input;

    // A price a person fixed (MANUAL_PRICE, including 0 for a written-off
    // line, or PAR_FIXED) is the answer, ahead of any provider. Checked before
    // the quote cache so a save takes effect without waiting it out, and
    // before Yahoo, which has nothing to say about a delisted CUSIP anyway.
    const fixed = await this.overrides?.price(ticker);
    if (fixed) return this.fromOverride(ticker, fixed);

    const cached = this.cache.get(ticker);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    const key = `${ticker}|${market ?? ''}`;
    const underWay = this.pending.get(key);
    if (underWay) return underWay;
    const fetched = this.fetchQuote(input, ticker, market).finally(() => this.pending.delete(key));
    this.pending.set(key, fetched);
    return fetched;
  }

  /** `lookup` past its cache: the provider, its fallbacks, and what each failure means. */
  private async fetchQuote(input: string, ticker: string, market?: Market): Promise<LookupResult> {
    if (isMutualFundSymbol(ticker)) {
      const fund = await this.fromAmfi(ticker);
      if (!fund) throw new NotFoundException(`No mutual fund with ISIN "${ticker}" in AMFI's NAV list`);
      this.cache.set(ticker, { value: fund, expiresAt: quoteWindowEnd() });
      return fund;
    }

    let result: LookupResult | null;
    try {
      result = (await this.fromYahoo(ticker)) ?? this.fromFallback(ticker);

      // A bare Indian ticker that Yahoo rejects on the NSE may still be a BSE-only
      // listing. Retrying '.BO' here (rather than making the user discover the
      // suffix) is what makes a smallcap resolve on first entry.
      if (!result && market === 'INDIA' && !input.includes('.')) {
        const bse = `${input}.BO`;
        result = (await this.fromYahoo(bse)) ?? this.fromFallback(bse);
      }
    } catch (error) {
      if (!(error instanceof QuoteUnavailableError)) throw error;
      // Yahoo refused; nothing was learned about the symbol. Serve the last
      // priced answer if it is recent, else the offline table, else say so —
      // and cache none of it, so the next read asks Yahoo again.
      const stale = this.lastPriced.get(ticker);
      if (stale && Date.now() - stale.at < MarketService.STALE_QUOTE_MAX_MS) return stale.value;
      // The offline table mostly carries no price; a priceless answer here
      // would read as "cannot be priced", which is what this branch avoids.
      const offline = this.fromFallback(ticker);
      if (typeof offline?.currentPrice === 'number') return offline;
      throw error;
    }

    if (!result) {
      throw new NotFoundException(`No symbol found for "${input}"`);
    }

    this.cache.set(ticker, {
      value: result,
      expiresAt: quoteWindowEnd(),
    });
    if (typeof result.currentPrice === 'number') this.lastPriced.set(ticker, { value: result, at: Date.now() });
    return result;
  }

  /**
   * The currency a symbol's PRICE HISTORY is in. Only a foreign listing needs
   * asking for (see CSPX.L in trade-currency.ts); a manual price's currency is
   * deliberately not consulted, because it says nothing about past closes.
   */
  async currencyOf(rawTicker: string): Promise<string> {
    const ticker = rawTicker.trim().toUpperCase();
    if (!isForeignListing(ticker)) return nativeCurrencyOf(ticker);
    const known = this.quoteCurrencies.get(ticker);
    if (known) return known;
    try {
      await this.fromYahoo(ticker);
    } catch (error) {
      this.logger.warn(`Currency of ${ticker} inferred from its exchange: ${(error as Error).message}`);
    }
    return this.quoteCurrencies.get(ticker) ?? nativeCurrencyOf(ticker);
  }

  /** A lookup answered from the security master's fixed price rather than a quote. */
  private fromOverride(ticker: string, o: PriceOverride): LookupResult {
    const market = marketForSymbol(ticker);
    return {
      ticker,
      company: o.company,
      sector: o.sector,
      industry: o.industry,
      country: o.country,
      exchange: o.exchange,
      currentPrice: o.price,
      currency: nativeCurrencyOf(ticker, o.currency),
      currencyConfirmed: true,
      theme: deriveTheme(o.sector, o.industry),
      source: 'manual',
      market,
      displayTicker: displaySymbol(ticker),
    };
  }

  /**
   * Daily closes from `fromDate` (inclusive) through today, oldest first.
   * Used to resolve "closing price on or before date X" for return windows
   * (MTD/QTD/YTD) — the caller walks the array backward from the target date
   * to skip weekends/holidays rather than this method knowing the calendar.
   *
   * The window always runs to today, and that is load-bearing for `rawClose`:
   * Yahoo adjusts every bar for splits that happen AFTER it, but only reports
   * the split events that fall inside the requested window. A window ending
   * before a split returns adjusted closes with no event to undo them by.
   */
  async history(rawTicker: string, fromDate: string): Promise<DailyClose[]> {
    const ticker = rawTicker.trim().toUpperCase();
    if (!ticker) throw new NotFoundException('Ticker is required');

    const cacheKey = `${ticker}:${fromDate}`;
    const cached = this.historyCache.get(cacheKey);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    if (isMutualFundSymbol(ticker)) {
      const navs = await this.amfi.history(ticker, fromDate);
      if (!navs?.length) throw new NotFoundException(`No NAV history found for "${ticker}"`);
      // A fund has no splits: the NAV is both the continuous and the raw series.
      const bars = navs.map((b) => ({ date: b.date, close: b.nav, rawClose: b.nav }));
      this.historyCache.set(cacheKey, {
        value: bars,
        expiresAt: Date.now() + MarketService.HISTORY_CACHE_TTL_MS,
      });
      return bars;
    }

    const emerge = EMERGE_SYMBOL.exec(ticker);

    let bars = await this.yahooHistory(ticker, fromDate);

    // Same BSE retry as `lookup` and `dayChange`. Without it a BSE-only
    // smallcap stored as '.NS' had no history at all, and every back-dated
    // valuation quietly priced it at its last transaction instead.
    if (!bars && ticker.endsWith('.NS') && !emerge) {
      bars = await this.yahooHistory(`${ticker.slice(0, -3)}.BO`, fromDate);
    }

    // An NSE Emerge (SME) symbol quotes live on Yahoo as 'AIMTRON-SM.NS', but
    // that symbol's chart holds only the latest session or two — the history
    // stayed on the bare 'AIMTRON.NS'. Valuing an SME position on any past date
    // found no bar, and the statement fell back to whatever stale bar happened
    // to be stored (AIMTRON on 30-Sep-2026 came out at its 23-Sep close). The
    // bare symbol supplies the archive; failing that (SAFEENTP has none on
    // Yahoo at all), NSE's own bhavcopy archive does. The Emerge symbol's own
    // bars win any date both cover, since it is the one Yahoo keeps current.
    if (emerge && !this.reachesBack(bars, fromDate)) {
      const base = emerge[1];
      const archive =
        (await this.yahooHistory(`${base}.NS`, fromDate)) ??
        (await this.yahooHistory(`${base}.BO`, fromDate)) ??
        (await this.nseHistory(base, fromDate));
      if (archive) bars = mergeBars(archive, bars ?? []);
    }

    if (!bars) {
      throw new NotFoundException(`No price history found for "${ticker}"`);
    }

    this.historyCache.set(cacheKey, {
      value: bars,
      expiresAt: Date.now() + MarketService.HISTORY_CACHE_TTL_MS,
    });
    return bars;
  }

  /** Does `bars` start within a week of `fromDate`, i.e. cover the window asked for? */
  private reachesBack(bars: DailyClose[] | null, fromDate: string): boolean {
    if (!bars?.length) return false;
    const slackMs = 7 * 86_400_000;
    return Date.parse(`${bars[0].date}T00:00:00Z`) <= Date.parse(`${fromDate}T00:00:00Z`) + slackMs;
  }

  /** One Yahoo chart series as DailyClose bars, oldest first; null when Yahoo has no history for `symbol`. */
  private async yahooHistory(symbol: string, fromDate: string): Promise<DailyClose[] | null> {
    const period1 = Math.floor(new Date(`${fromDate}T00:00:00Z`).getTime() / 1000);
    const period2 = Math.floor(Date.now() / 1000);
    const data = await this.fetchJson(
      `${YAHOO}/v8/finance/chart/${encodeURIComponent(symbol)}` +
        `?period1=${period1}&period2=${period2}&interval=1d&events=split`
    );

    const result = data?.chart?.result?.[0];
    const timestamps: number[] | undefined = result?.timestamp;
    const closes: Array<number | null> | undefined = result?.indicators?.quote?.[0]?.close;
    if (!timestamps || !closes) return null;

    // Bars and split events are both dated in the exchange's own calendar.
    // Yahoo stamps a daily bar at the session open, so slicing the raw UTC
    // instant happens to work for NSE and NYSE, but it is the offset that makes
    // it true rather than a coincidence of where those sessions open.
    const gmtOffset: number = typeof result?.meta?.gmtoffset === 'number' ? result.meta.gmtoffset : 0;
    const localDay = (epochSeconds: number) =>
      new Date((epochSeconds + gmtOffset) * 1000).toISOString().slice(0, 10);

    const splits = Object.values<{ date: number; numerator: number; denominator: number }>(
      result?.events?.splits ?? {}
    )
      .filter((s) => s.numerator > 0 && s.denominator > 0)
      .map((s) => ({ day: localDay(s.date), factor: s.numerator / s.denominator }));

    const quoted = parseQuoteCurrency(result?.meta?.currency);
    if (quoted) this.quoteCurrencies.set(symbol, quoted.currency);
    const divisor = quoted?.divisor ?? 1;

    const bars: DailyClose[] = [];
    for (let i = 0; i < timestamps.length; i++) {
      const raw = closes[i];
      // A null close is usually the still-open current session, but Yahoo also
      // drops whole settled sessions for thinly-traded symbols (common on .NS).
      // Either way there is no close to record, so the bar is skipped here.
      if (raw == null) continue;
      // London quotes pence: 126.70 is 1.267 pounds.
      const close = raw / divisor;
      const date = localDay(timestamps[i]);
      // A bar before a split's ex-date was divided by that split's factor;
      // multiplying it back restores the price the market actually printed.
      // The ex-date's own bar already trades post-split and is left alone.
      const unadjust = splits.reduce((f, s) => (date < s.day ? f * s.factor : f), 1);
      bars.push({ date, close, rawClose: close * unadjust });
    }
    return bars;
  }

  /**
   * Official NSE closes for `symbol` from `fromDate` through today, oldest
   * first; null if NSE could not be reached or knows no such symbol.
   *
   * The last resort for Emerge stocks Yahoo has no archive for. NSE prints the
   * actual session close, so `close` and `rawClose` are the same number — this
   * series is not split-adjusted, which is right for valuing a ledger quantity
   * and only approximate as a return series across a split.
   */
  private async nseHistory(symbol: string, fromDate: string): Promise<DailyClose[] | null> {
    const DAY_MS = 86_400_000;
    const nseDate = (ms: number) => {
      const [y, m, d] = new Date(ms).toISOString().slice(0, 10).split('-');
      return `${d}-${m}-${y}`;
    };

    const byDate = new Map<string, DailyClose>();
    const end = Date.now();
    let found = false;

    // The endpoint silently truncates to about 70 sessions per request, so a
    // longer window is walked in chunks that stay under that.
    for (let start = Date.parse(`${fromDate}T00:00:00Z`); start <= end; start += NSE_CHUNK_DAYS * DAY_MS) {
      const stop = Math.min(start + (NSE_CHUNK_DAYS - 1) * DAY_MS, end);
      const data = await this.fetchJson(
        `${NSE}/api/historicalOR/generateSecurityWiseHistoricalData` +
          `?from=${nseDate(start)}&to=${nseDate(stop)}&symbol=${encodeURIComponent(symbol)}` +
          `&type=priceVolumeDeliverable&series=ALL`,
        { Referer: `${NSE}/` }
      );
      const rows: any[] | undefined = data?.data;
      if (!Array.isArray(rows)) return found ? sortBars(byDate) : null;
      found = true;

      for (const row of rows) {
        if (!EMERGE_SERIES.has(row?.CH_SERIES)) continue;
        const close = Number(row?.CH_CLOSING_PRICE);
        const date = parseNseDate(row?.mTIMESTAMP);
        if (!date || !Number.isFinite(close) || close <= 0) continue;
        byDate.set(date, { date, close, rawClose: close });
      }
    }

    return found ? sortBars(byDate) : null;
  }

  /**
   * Today's price and the prior session's close, straight from Yahoo's quote
   * metadata.
   *
   * Deriving a one-day move from the last two daily bars looks equivalent but
   * is not: Yahoo silently omits whole settled sessions for thinly-traded
   * symbols (routine on the NSE smallcaps this book holds), and the bars either
   * side of that hole span several days. A multi-day move then gets reported as
   * a one-day change, which is enough to seat a stock that fell today at the
   * top of a gainers board. Asking for a 1-day range makes Yahoo resolve the
   * previous close against its own calendar, so a missing bar can't shift it.
   */
  async dayChange(rawTicker: string): Promise<DayChange | null> {
    const ticker = rawTicker.trim().toUpperCase();
    if (!ticker) return null;

    const cached = this.dayChangeCache.get(ticker);
    if (cached && cached.expiresAt > Date.now()) return cached.value;

    if (isMutualFundSymbol(ticker)) return this.fundDayChange(ticker);

    let data = await this.fetchJson(
      `${YAHOO}/v8/finance/chart/${encodeURIComponent(ticker)}?range=1d&interval=1d`
    );

    // A BSE-only smallcap is often stored with the '.NS' suffix the rest of the
    // Indian book uses, and Yahoo reports that symbol as delisted. Retrying on
    // '.BO' is the same fallback `lookup` applies, and without it these holdings
    // would silently vanish from the movers board rather than be ranked.
    if (!data?.chart?.result?.[0]?.meta && ticker.endsWith('.NS')) {
      data = await this.fetchJson(
        `${YAHOO}/v8/finance/chart/${encodeURIComponent(`${ticker.slice(0, -3)}.BO`)}?range=1d&interval=1d`
      );
    }

    const meta = data?.chart?.result?.[0]?.meta;
    const price: unknown = meta?.regularMarketPrice;
    // For NSE/BSE indices (^NSEI, ^BSESN, ^NSEBANK, ^NSEMDCP50) Yahoo serves a
    // chartPreviousClose a session stale: on 7-Oct-2026 Nifty's was the 5-Oct
    // close, so a -0.76% day printed as +0.21%. fulldayChange is measured from
    // the true prior session for every symbol, and for equities, US indices and
    // futures it reconciles exactly with chartPreviousClose, so derive the prior
    // close from it and keep chartPreviousClose only as the fallback.
    const fullDayChange: unknown = meta?.fulldayChange;
    const prior: unknown =
      typeof price === 'number' && typeof fullDayChange === 'number' && Number.isFinite(fullDayChange)
        ? price - fullDayChange
        : meta?.chartPreviousClose;

    // A zero/negative prior close would make the percentage meaningless, so
    // treat it as missing and let the caller drop the row.
    if (
      typeof price !== 'number' || !Number.isFinite(price) ||
      typeof prior !== 'number' || !Number.isFinite(prior) || prior <= 0
    ) {
      return null;
    }

    const divisor = parseQuoteCurrency(meta?.currency)?.divisor ?? 1;
    const value: DayChange = {
      currentPrice: price / divisor,
      priorClose: prior / divisor,
      changePercent: ((price - prior) / prior) * 100,
    };
    this.dayChangeCache.set(ticker, {
      value,
      expiresAt: Date.now() + MarketService.DAY_CHANGE_CACHE_TTL_MS,
    });
    return value;
  }

  /**
   * Market capitalisation in INR for each symbol, keyed by the symbol as asked.
   *
   * Every symbol in the request gets an entry; one Yahoo has no cap for comes
   * back with `marketCapInr: null` rather than being dropped, so the caller can
   * tell "no figure" (an ETF) from "not asked". Throws only when Yahoo could
   * not be reached at all, so an outage never reads as a book of ETFs.
   */
  async marketCaps(rawSymbols: string[]): Promise<Record<string, MarketCapQuote>> {
    const quotes = await this.providerMarketCaps(rawSymbols);
    // The master's Cap/Type ('Bond ETF', 'Individual Bond / CD', 'Delisted'…)
    // rides on the quote, so every holdings export — live, family, report or
    // as-of — prints it without each caller fetching the master itself.
    const types = (await this.overrides?.instrumentTypes()) ?? new Map<string, string>();
    const categories = (await this.overrides?.assetCategories()) ?? new Map<string, string>();
    for (const [symbol, quote] of Object.entries(quotes)) {
      quotes[symbol] = {
        ...quote,
        instrumentType: types.get(symbol) ?? null,
        assetCategory: categories.get(symbol) ?? null,
      };
    }
    return quotes;
  }

  private async providerMarketCaps(rawSymbols: string[]): Promise<Record<string, MarketCapQuote>> {
    const symbols = [
      ...new Set(rawSymbols.map((s) => s.trim().toUpperCase()).filter(Boolean)),
    ].slice(0, MAX_MARKET_CAP_SYMBOLS);

    const out: Record<string, MarketCapQuote> = {};
    let pending: string[] = [];
    for (const symbol of symbols) {
      const cached = this.marketCapCache.get(symbol);
      if (cached && cached.expiresAt > Date.now()) out[symbol] = cached.value;
      else pending.push(symbol);
    }
    // A fund has no market capitalisation; it is its own line in the size
    // split, and Yahoo is not asked about it.
    for (const symbol of pending.filter(isMutualFundSymbol)) {
      out[symbol] = { marketCapInr: null, marketCap: null, currency: null, quoteType: 'MUTUALFUND' };
    }
    pending = pending.filter((s) => !isMutualFundSymbol(s));
    if (pending.length === 0) return out;

    const primary = await this.yahooQuotes(pending);
    if (!primary) {
      throw new ServiceUnavailableException('Market capitalisation data is unavailable right now');
    }

    const alternates = new Map<string, string[]>();
    for (const symbol of pending) {
      if (primary.get(symbol)?.marketCap) continue;
      const alts = marketCapAlternates(symbol);
      if (alts.length) alternates.set(symbol, alts);
    }
    const secondary =
      alternates.size > 0
        ? ((await this.yahooQuotes([...new Set([...alternates.values()].flat())])) ?? new Map())
        : new Map<string, YahooQuote>();

    const resolved = pending.map((symbol) => {
      const own = primary.get(symbol);
      const source = own?.marketCap
        ? own
        : (alternates.get(symbol) ?? []).map((a) => secondary.get(a)).find((q) => q?.marketCap);
      return { symbol, own, source };
    });

    const foreign = new Set(
      resolved
        .map((r) => r.source?.currency)
        .filter((c): c is string => !!c && c !== 'INR'),
    );
    const toInr = await this.inrRates(foreign);

    for (const { symbol, own, source } of resolved) {
      const rate = source?.currency === 'INR' ? 1 : source?.currency ? toInr.get(source.currency) : undefined;
      const value: MarketCapQuote = {
        marketCapInr: source?.marketCap && rate ? source.marketCap * rate : null,
        marketCap: source?.marketCap || null,
        currency: source?.marketCap ? source.currency : null,
        // The held symbol's own type — an alternate can disagree (Yahoo types
        // the bare 'AIMTRON.NS' as MUTUALFUND while its Emerge line is EQUITY).
        quoteType: own?.quoteType ?? source?.quoteType ?? null,
      };
      out[symbol] = value;
      // Only an answer is cached. A symbol Yahoo didn't return this time may
      // well resolve on the next export, and caching its absence would pin it
      // as unclassified for hours.
      if (own || value.marketCapInr != null) {
        this.marketCapCache.set(symbol, {
          value,
          expiresAt: Date.now() + MarketService.MARKET_CAP_CACHE_TTL_MS,
        });
      }
    }
    return out;
  }

  /** INR per unit of each currency, from Yahoo's '<CCY>INR=X' pairs; missing pairs are omitted. */
  private async inrRates(currencies: Set<string>): Promise<Map<string, number>> {
    const rates = new Map<string, number>();
    if (currencies.size === 0) return rates;
    const quotes = await this.yahooQuotes([...currencies].map((c) => `${c}INR=X`));
    for (const currency of currencies) {
      const price = quotes?.get(`${currency}INR=X`)?.price;
      if (price && price > 0) rates.set(currency, price);
    }
    return rates;
  }

  /**
   * Yahoo's v7 batch quote for `symbols`, keyed by upper-cased symbol. Symbols
   * Yahoo doesn't know are simply absent. Null only when no batch could be
   * fetched at all — the session couldn't be minted or every request failed.
   */
  private async yahooQuotes(symbols: string[]): Promise<Map<string, YahooQuote> | null> {
    const quotes = new Map<string, YahooQuote>();
    let answered = false;

    for (let i = 0; i < symbols.length; i += QUOTE_BATCH_SIZE) {
      const batch = symbols.slice(i, i + QUOTE_BATCH_SIZE);
      // The crumb is cached for half an hour, and Yahoo can retire it sooner.
      // A rejected crumb looks like any other failure, so mint a fresh session
      // and retry the batch once before giving up on it.
      let data = await this.fetchQuoteBatch(batch);
      if (!data) {
        this.session = null;
        data = await this.fetchQuoteBatch(batch);
      }
      const rows: any[] | undefined = data?.quoteResponse?.result;
      if (!Array.isArray(rows)) continue;
      answered = true;

      for (const q of rows) {
        if (typeof q?.symbol !== 'string') continue;
        const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
        quotes.set(q.symbol.toUpperCase(), {
          marketCap: num(q.marketCap),
          currency: typeof q.currency === 'string' ? q.currency : null,
          quoteType: typeof q.quoteType === 'string' ? q.quoteType : null,
          price: num(q.regularMarketPrice),
        });
      }
    }
    return answered ? quotes : null;
  }

  private async fetchQuoteBatch(symbols: string[]): Promise<any | null> {
    const session = await this.getSession();
    if (!session) return null;
    return this.fetchJson(
      `${YAHOO}/v7/finance/quote?symbols=${encodeURIComponent(symbols.join(','))}` +
        `&fields=marketCap,currency,quoteType,regularMarketPrice` +
        `&crumb=${encodeURIComponent(session.crumb)}`,
      { Cookie: session.cookie },
    );
  }

  /** A fund's profile and latest NAV from AMFI's master, shaped like a quote. */
  private async fromAmfi(isin: string): Promise<LookupResult | null> {
    const scheme = await this.amfi.byIsin(isin);
    if (!scheme) return null;
    return {
      ticker: isin,
      company: scheme.name,
      // One sector for the whole sleeve, so the sector table shows funds as a
      // single line rather than scattering them across the stock taxonomy. The
      // AMFI category ("Equity Scheme - Flexi Cap Fund") is the industry.
      sector: 'Mutual Funds',
      industry: scheme.category || 'Mutual Fund',
      country: 'India',
      exchange: 'AMFI',
      currentPrice: scheme.nav ?? undefined,
      currency: 'INR',
      currencyConfirmed: true,
      theme: scheme.amc,
      source: 'amfi',
      market: 'INDIA',
      displayTicker: isin,
    };
  }

  /** NAV move between the two latest published NAVs. */
  private async fundDayChange(isin: string): Promise<DayChange | null> {
    const from = new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10);
    const bars = await this.amfi.history(isin, from).catch((): null => null);
    if (!bars || bars.length < 2) return null;
    const [prior, last] = bars.slice(-2);
    if (!(prior.nav > 0)) return null;
    const value: DayChange = {
      currentPrice: last.nav,
      priorClose: prior.nav,
      changePercent: ((last.nav - prior.nav) / prior.nav) * 100,
    };
    this.dayChangeCache.set(isin, {
      value,
      expiresAt: Date.now() + MarketService.DAY_CHANGE_CACHE_TTL_MS,
    });
    return value;
  }

  private fromFallback(ticker: string): LookupResult | null {
    const hit = FALLBACK_SYMBOLS[ticker];
    if (!hit) return null;
    const market = marketForSymbol(ticker);
    return {
      ticker,
      ...hit,
      // The offline table predates multi-market support and carries no currency,
      // so derive it from the symbol rather than letting an Indian fallback
      // report a US dollar price.
      currency: nativeCurrencyOf(ticker, hit.currency, hit.exchange),
      currencyConfirmed: !!hit.currency,
      theme: deriveTheme(hit.sector, hit.industry),
      source: 'fallback',
      market,
      displayTicker: displaySymbol(ticker),
    };
  }

  private async fromYahoo(ticker: string): Promise<LookupResult | null> {
    // `search` carries name/sector/industry/exchange without any auth, and
    // `chart` carries live price. Both are cheap, so run them together.
    const [search, chartReply] = await Promise.all([
      this.fetchJson(
        `${YAHOO}/v1/finance/search?q=${encodeURIComponent(ticker)}&quotesCount=6&newsCount=0`
      ),
      this.fetchJsonStatus(
        `${YAHOO}/v8/finance/chart/${encodeURIComponent(ticker)}?range=1d&interval=1d`
      ),
    ]);

    // The chart is the price. Yahoo answers it 200 for a symbol it knows and
    // 404 for one it doesn't; anything else (429, 5xx, timeout) means it was
    // not asked, and a priceless result built from the search alone would be
    // cached and read as "this security cannot be priced".
    if (chartReply.status !== 200 && chartReply.status !== 404) {
      throw new QuoteUnavailableError(`Yahoo did not answer for "${ticker}" (${chartReply.status || 'no response'})`);
    }
    const chart = chartReply.data;

    const meta = chart?.chart?.result?.[0]?.meta;
    const quote = this.pickQuote(search?.quotes, ticker);

    // Neither endpoint knows the symbol -> let the caller try the fallback table.
    if (!meta && !quote) return null;

    const fallback = FALLBACK_SYMBOLS[ticker];
    const company =
      quote?.longname || quote?.shortname || meta?.longName || meta?.shortName || fallback?.company || '';
    if (!company) return null;

    // Sector/industry are present for equities; ETFs, indices and funds omit them.
    const sector = quote?.sectorDisp || quote?.sector || fallback?.sector || '';
    const industry = quote?.industryDisp || quote?.industry || fallback?.industry || '';

    // Only `quoteSummary` reports country, and only with a crumb — so fetch it
    // lazily and treat failure as non-fatal.
    const country =
      (await this.fetchCountry(ticker)) || fallback?.country || '';

    const exchange = quote?.exchDisp || meta?.fullExchangeName || meta?.exchangeName || fallback?.exchange || '';
    // Yahoo reports the quote's own currency, which is authoritative; the
    // exchange decides only when it is absent. The book the ticker was typed
    // in never does. Pence are turned into pounds here, once, for every reader.
    const quoted = parseQuoteCurrency(meta?.currency);
    if (quoted) this.quoteCurrencies.set(ticker, quoted.currency);

    return {
      ticker,
      company,
      sector,
      industry,
      country,
      exchange,
      currentPrice:
        typeof meta?.regularMarketPrice === 'number' ? meta.regularMarketPrice / (quoted?.divisor ?? 1) : undefined,
      currency: quoted?.currency ?? nativeCurrencyOf(ticker, null, exchange),
      currencyConfirmed: !!quoted,
      ...(quoted?.note ? { priceNote: quoted.note } : {}),
      theme: deriveTheme(sector, industry),
      source: 'yahoo',
      market: marketForSymbol(ticker),
      displayTicker: displaySymbol(ticker),
    };
  }

  /** Yahoo ranks by fuzzy score, so prefer an exact symbol match over quotes[0]. */
  private pickQuote(quotes: any[] | undefined, ticker: string): any | undefined {
    if (!Array.isArray(quotes) || quotes.length === 0) return undefined;
    return quotes.find((q) => String(q?.symbol).toUpperCase() === ticker) ?? undefined;
  }

  private async fetchCountry(ticker: string): Promise<string> {
    const session = await this.getSession();
    if (!session) return '';

    const data = await this.fetchJson(
      `${YAHOO}/v10/finance/quoteSummary/${encodeURIComponent(ticker)}` +
        `?modules=assetProfile&crumb=${encodeURIComponent(session.crumb)}`,
      { Cookie: session.cookie }
    );

    const country = data?.quoteSummary?.result?.[0]?.assetProfile?.country;
    if (!country) {
      // A rejected crumb looks like any other failure here; drop it so the next
      // lookup mints a fresh one rather than reusing a dead session.
      this.session = null;
    }
    return country ?? '';
  }

  /**
   * Yahoo's own classification of one symbol: quote type, GICS-style sector and
   * industry, and the fund category. Null when Yahoo could not be reached or
   * does not know the symbol. Used by the sector classifier
   * (services/sectorClassifierService.ts), never by pricing.
   *
   * Yahoo types Indian ETFs (HDFCGOLD.NS) as EQUITY, so a caller must not take
   * `quoteType` alone as proof that a symbol is a company.
   */
  async classificationProfile(ticker: string): Promise<{
    quoteType: string;
    sector: string;
    industry: string;
    name: string;
    fundCategory: string;
  } | null> {
    const session = await this.getSession();
    if (!session) return null;

    const data = await this.fetchJson(
      `${YAHOO}/v10/finance/quoteSummary/${encodeURIComponent(ticker)}` +
        `?modules=assetProfile,quoteType,fundProfile&crumb=${encodeURIComponent(session.crumb)}`,
      { Cookie: session.cookie },
    );
    const result = data?.quoteSummary?.result?.[0];
    if (!result) {
      // Same reasoning as fetchCountry: a dead crumb looks like any failure.
      if (!data) this.session = null;
      return null;
    }
    return {
      quoteType: String(result.quoteType?.quoteType ?? ''),
      sector: String(result.assetProfile?.sector ?? ''),
      industry: String(result.assetProfile?.industry ?? ''),
      name: String(result.quoteType?.longName ?? result.quoteType?.shortName ?? ''),
      fundCategory: String(result.fundProfile?.categoryName ?? ''),
    };
  }

  /**
   * NSE's official industry metadata for one listing (bare NSE symbol, e.g.
   * 'GESHIP'): the four-level macro / sector / industry / basic-industry tree
   * plus the ISIN. Null when NSE refuses the request or knows no such symbol.
   *
   * NSE screens automated traffic and often answers 403, so a null here is
   * routine and the classifier treats it as "no answer", never as an error.
   */
  async nseIndustryInfo(symbol: string): Promise<{
    macro: string;
    sector: string;
    industry: string;
    basicIndustry: string;
    isin: string;
  } | null> {
    const data = await this.fetchJson(
      `${NSE}/api/quote-equity?symbol=${encodeURIComponent(symbol)}`,
      { Referer: `${NSE}/` },
    );
    const info = data?.industryInfo;
    if (!info) return null;
    return {
      macro: String(info.macro ?? ''),
      sector: String(info.sector ?? ''),
      industry: String(info.industry ?? ''),
      basicIndustry: String(info.basicIndustry ?? ''),
      isin: String(data?.info?.isin ?? data?.metadata?.isin ?? ''),
    };
  }

  private async getSession(): Promise<{ cookie: string; crumb: string } | null> {
    if (this.session && this.session.expiresAt > Date.now()) return this.session;

    try {
      // fc.yahoo.com answers 404 but still sets the consent cookie we need.
      const seed = await fetch('https://fc.yahoo.com', {
        headers: { 'User-Agent': UA },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const cookie = seed.headers
        .getSetCookie()
        .map((c) => c.split(';')[0])
        .join('; ');
      if (!cookie) return null;

      const res = await fetch(`${YAHOO}/v1/test/getcrumb`, {
        headers: { 'User-Agent': UA, Cookie: cookie },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const crumb = (await res.text()).trim();
      if (!res.ok || !crumb || crumb.includes('<')) return null;

      this.session = { cookie, crumb, expiresAt: Date.now() + MarketService.SESSION_TTL_MS };
      return this.session;
    } catch (error) {
      this.logger.warn(`Could not establish Yahoo session: ${(error as Error).message}`);
      return null;
    }
  }

  /** Returns parsed JSON, or null on any network/parse/status failure. */
  private async fetchJson(url: string, extraHeaders: Record<string, string> = {}): Promise<any | null> {
    const { status, data } = await this.fetchJsonStatus(url, extraHeaders);
    return status >= 200 && status < 300 ? data : null;
  }

  /**
   * The body and the HTTP status, so a caller can tell "the provider said no
   * such symbol" (404) from "the provider was not reached" (429, 5xx, or
   * status 0 for a timeout / network error).
   */
  private async fetchJsonStatus(
    url: string,
    extraHeaders: Record<string, string> = {},
  ): Promise<{ status: number; data: any | null }> {
    try {
      const response = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json', ...extraHeaders },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) return { status: response.status, data: null };
      return { status: response.status, data: await response.json() };
    } catch (error) {
      this.logger.warn(`Market data request failed (${url}): ${(error as Error).message}`);
      return { status: 0, data: null };
    }
  }
}
