import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { Actor, clientWhere, ownedWhere } from '../common/ownership-scope';
import { isMutualFundSymbol } from '../common/asset-class';
import { IsinResolverService } from '../holdings/contract-note/isin-resolver.service';
import { MarketService } from '../market/market.service';
import { ExchangeFilesService } from './exchange-files.service';
import type { PriceAction } from './eod-files';
import { packJson, packRows, unpackJson, unpackRows } from './eod-store';
import { LOOKBACKS, MarketScan, ScanRow, WINDOW_SESSIONS } from './scan';

const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 330 * 60_000;
/** Calendar days that always contain 252 sessions. */
const MAX_DAYS_BACK = 400;
/** A session missing its BSE or delivery file is retried for this long, then taken as it is. */
const COMPLETE_WITHIN_DAYS = 7;
/** NSE's daily report lists ex-dates about a week ahead; one report is trusted for this many days. */
const ACTIONS_HORIZON_DAYS = 6;
/** Stop asking once the exchange has refused this many days running. */
const MAX_CONSECUTIVE_FAILURES = 3;
const READ_BATCH = 12;
/** Symbols per MarketService.marketCaps call, which answers for 300 at most. */
const CAP_BATCH = 300;
/** The widest filters the page offers: anything inside them is sent. */
const NEAR_HIGH_PCT = -5;
const LOWEST_MULTIPLE = 1.5;

export interface ScanHolder {
  clientId: string;
  clientName: string;
  ticker: string;
  quantity: number;
}

export type ScanResult = Omit<ScanRow, 'formerSymbols'> & {
  holders: ScanHolder[];
  onWatchlist: boolean;
};

export interface ScanView {
  /** Null until the first scan has run. */
  asOf: string | null;
  computedAt: string | null;
  sessions: number;
  windowSessions: number;
  missing: string[];
  /** Stocks traded in the session, before any filter. */
  universe: { nse: number; bse: number };
  rows: ScanResult[];
}

export interface RefreshStatus {
  running: boolean;
  phase: 'prices' | 'actions' | 'scan' | null;
  loaded: number;
  /** Sessions still to load when the run began; more than one or two means the first year is loading. */
  toLoad: number;
  finishedAt: string | null;
  asOf: string | null;
  error: string | null;
}

interface Scan {
  computedAt: number;
  asOf: string;
  sessions: number;
  missing: string[];
  rows: ScanRow[];
  isinOf: Map<string, string>;
}

/**
 * 52-week highs, 52-week lows and volume shockers across NSE and BSE.
 *
 * DB-first like the Event Center: reads serve the last scan and never call an
 * exchange. `refresh()` is the only writer. It loads whichever of the last 252
 * sessions are not stored, so the first run loads the year, a normal night loads
 * one day, and a run that died part-way is resumed by the next.
 */
@Injectable()
export class MarketScannerService {
  private readonly logger = new Logger(MarketScannerService.name);
  private running: Promise<void> | null = null;
  private cache: Scan | null = null;
  private status: RefreshStatus = {
    running: false,
    phase: null,
    loaded: 0,
    toLoad: 0,
    finishedAt: null,
    asOf: null,
    error: null,
  };

  constructor(
    private prisma: PrismaService,
    private files: ExchangeFilesService,
    private isins: IsinResolverService,
    private market: MarketService,
  ) {}

  // ── Refresh ───────────────────────────────────────────────────────────────

  refreshStatus(): RefreshStatus {
    return this.status;
  }

  /**
   * Starts a refresh, or joins the one under way. The first load takes several
   * minutes, so callers over HTTP do not await it; they poll `refreshStatus`.
   */
  refresh(): Promise<void> {
    this.running ??= this.run().finally(() => (this.running = null));
    return this.running;
  }

  private async run(): Promise<void> {
    this.status = { ...this.status, running: true, phase: 'prices', loaded: 0, toLoad: 0, error: null };
    let error: string | null = null;
    try {
      const { sessions, missing } = await this.loadPrices();
      if (sessions.length === 0) throw new Error('No exchange files could be fetched');
      this.status.phase = 'actions';
      const newActions = await this.loadActions(sessions);
      if (this.status.loaded > 0 || newActions || !(await this.isScanned(sessions))) {
        this.status.phase = 'scan';
        await this.scan(sessions, missing);
      }
      this.status.asOf = sessions[sessions.length - 1];
      if (missing.length) error = `${missing.length} trading day(s) could not be fetched and will be retried`;
    } catch (e) {
      // Recorded, not rethrown: the callers are a cron and an unawaited request,
      // and the last good scan stays on the page either way.
      // Prisma's messages are a page long and end with the reason.
      error = (e as Error).message.trim().split('\n').pop();
      this.logger.error(`Market scan refresh failed: ${(e as Error).message}`);
    }
    this.status = { ...this.status, running: false, phase: null, error, finishedAt: new Date().toISOString() };
  }

  /** Brings the stored history up to the last 252 sessions. Returns their dates, oldest first. */
  private async loadPrices(): Promise<{ sessions: string[]; missing: string[] }> {
    const stored = new Map(
      (
        await this.prisma.dailyMarketEod.findMany({
          select: { id: true, status: true, hasBse: true, hasDelivery: true },
        })
      ).map((d) => [d.id, d]),
    );
    this.status.toLoad = Math.max(1, WINDOW_SESSIONS - [...stored.values()].filter((d) => d.status === 'TRADED').length);

    const today = istDate(Date.now());
    const sessions: string[] = [];
    const missing: string[] = [];
    let failures = 0;

    // Newest first, so a load that is cut short has the days that matter most.
    for (let back = 0; back < MAX_DAYS_BACK && sessions.length < WINDOW_SESSIONS; back++) {
      const date = addDays(today, -back);
      const have = stored.get(date);
      if (have?.status === 'CLOSED') continue;
      if (have && ((have.hasBse && have.hasDelivery) || back > COMPLETE_WITHIN_DAYS)) {
        sessions.push(date);
        continue;
      }
      // Once the exchange is refusing, what is stored still makes a scan.
      if (failures >= MAX_CONSECUTIVE_FAILURES) {
        if (have) sessions.push(date);
        continue;
      }

      try {
        const day = await this.files.session(date);
        failures = 0;
        if (day) {
          const nseCount = day.rows.filter((r) => r.exchange === 'NSE').length;
          const data = {
            status: 'TRADED',
            nseCount,
            bseCount: day.rows.length - nseCount,
            hasBse: day.hasBse,
            hasDelivery: day.hasDelivery,
            rows: packRows(day.rows),
          };
          await this.prisma.dailyMarketEod.upsert({ where: { id: date }, create: { id: date, ...data }, update: data });
          sessions.push(date);
          this.status.loaded += 1;
        } else if (have) {
          sessions.push(date);
        } else if (sessions.length > 0) {
          // No file for a day older than one that has its file: the market was
          // closed. Without a newer session it may only be late, so it is left
          // to be asked again.
          await this.prisma.dailyMarketEod.upsert({
            where: { id: date },
            create: { id: date, status: 'CLOSED' },
            update: {},
          });
        }
      } catch (e) {
        failures += 1;
        this.logger.warn(`End-of-day files for ${date}: ${(e as Error).message}`);
        // A session already stored without its BSE or delivery file still counts.
        if (have) sessions.push(date);
        else missing.push(date);
      }
    }

    sessions.reverse();
    if (sessions.length === WINDOW_SESSIONS) {
      await this.prisma.dailyMarketEod.deleteMany({ where: { id: { lt: sessions[0] } } });
    }
    return { sessions, missing };
  }

  /** Fetches NSE's action report for the latest session, and wherever the stored reports leave a gap. */
  private async loadActions(sessions: string[]): Promise<boolean> {
    const have = new Set(
      (
        await this.prisma.dailyMarketEod.findMany({
          where: { id: { in: sessions }, hasActions: true },
          select: { id: true },
        })
      ).map((d) => d.id),
    );
    let coveredTo = '';
    let added = false;
    for (const [i, date] of sessions.entries()) {
      const next = sessions[i + 1];
      if (!have.has(date)) {
        if (next && next <= coveredTo) continue;
        try {
          const actions = await this.files.priceActions(date);
          if (!actions) continue;
          await this.prisma.dailyMarketEod.update({
            where: { id: date },
            data: { hasActions: true, actions: actions as any },
          });
          added = true;
        } catch (e) {
          // The scan recognises a split from the price when no terms are on file.
          this.logger.warn(`NSE corporate actions for ${date}: ${(e as Error).message}`);
          continue;
        }
      }
      coveredTo = addDays(date, ACTIONS_HORIZON_DAYS);
    }
    return added;
  }

  /** Whether the stored scan already covers exactly these sessions, market caps included. */
  private async isScanned(sessions: string[]): Promise<boolean> {
    const head = await this.prisma.marketScanSnapshot.findUnique({
      where: { id: 'latest' },
      select: { asOf: true, sessions: true },
    });
    if (head?.asOf !== sessions[sessions.length - 1] || head.sessions !== sessions.length) return false;
    // A scan stored before market caps were added carries none, and is run again.
    return !!(await this.latest())?.rows.some((r) => r.marketCapInr);
  }

  private async scan(sessions: string[], missing: string[]): Promise<void> {
    const reports = await this.prisma.dailyMarketEod.findMany({
      where: { id: { in: sessions }, hasActions: true },
      select: { actions: true },
    });
    const scan = new MarketScan(reports.flatMap((r) => (r.actions ?? []) as unknown as PriceAction[]));

    // A few sessions at a time: the whole year unpacked is several hundred megabytes.
    for (let i = 0; i < sessions.length; i += READ_BATCH) {
      const batch = await this.prisma.dailyMarketEod.findMany({
        where: { id: { in: sessions.slice(i, i + READ_BATCH) } },
        orderBy: { id: 'asc' },
        select: { id: true, rows: true },
      });
      for (const s of batch) scan.addSession(s.id, unpackRows(s.rows));
    }

    const asOf = sessions[sessions.length - 1];
    const rows = await this.withMarketCaps(await this.withFullNames(scan.results()), asOf);
    const data = { asOf, sessions: sessions.length, missing, rows: packJson(rows.map(rounded)), computedAt: new Date() };
    await this.prisma.marketScanSnapshot.upsert({
      where: { id: 'latest' },
      create: { id: 'latest', ...data },
      update: data,
    });
    this.logger.log(`Market scan for ${asOf}: ${rows.length} stocks over ${sessions.length} sessions`);
  }

  /** NSE's bhavcopy abbreviates names in capitals; its security master has them as the company writes them. */
  private async withFullNames(rows: ScanRow[]): Promise<ScanRow[]> {
    try {
      const master = await this.isins.describe(rows.filter((r) => r.exchange === 'NSE').map((r) => r.ticker));
      return rows.map((r) => ({ ...r, name: master.get(r.ticker)?.name || r.name }));
    } catch (e) {
      this.logger.warn(`NSE security masters unavailable, using bhavcopy names: ${(e as Error).message}`);
      return rows;
    }
  }

  /**
   * NSE's own figure for its shares, Yahoo's for the BSE-only ones, which no
   * public BSE file covers. A source that does not answer leaves each share the
   * cap from the last scan: a day old is still the right size.
   */
  private async withMarketCaps(rows: ScanRow[], asOf: string): Promise<ScanRow[]> {
    const nse = await this.files.marketCaps(asOf).catch((e: Error): null => {
      this.logger.warn(`NSE market caps for ${asOf}: ${e.message}`);
      return null;
    });

    const bse = new Map<string, number | null>();
    const bseOnly = rows.filter((r) => r.exchange === 'BSE' && r.kind === 'STOCK').map((r) => r.ticker);
    try {
      for (let i = 0; i < bseOnly.length; i += CAP_BATCH) {
        const quotes = await this.market.marketCaps(bseOnly.slice(i, i + CAP_BATCH));
        for (const [ticker, q] of Object.entries(quotes)) bse.set(ticker, q.marketCapInr);
      }
    } catch (e) {
      this.logger.warn(`BSE market caps: ${(e as Error).message}`);
    }

    const before = new Map((await this.latest())?.rows.map((r) => [r.isin, r.marketCapInr]) ?? []);
    return rows.map((r) => ({
      ...r,
      marketCapInr:
        r.kind === 'ETF'
          ? null
          : ((r.exchange === 'NSE' ? nse?.get(r.symbol) : bse.get(r.ticker)) ?? before.get(r.isin) ?? null),
    }));
  }

  // ── Read ──────────────────────────────────────────────────────────────────

  /** Every stock inside the page's widest filters, with the caller's own clients and watchlist attached. */
  async view(actor: Actor): Promise<ScanView> {
    const scan = await this.latest();
    if (!scan) {
      return {
        asOf: null,
        computedAt: null,
        sessions: 0,
        windowSessions: WINDOW_SESSIONS,
        missing: [],
        universe: { nse: 0, bse: 0 },
        rows: [],
      };
    }
    const { holders, watched } = await this.exposure(actor, scan);
    const nse = scan.rows.filter((r) => r.exchange === 'NSE').length;
    return {
      asOf: scan.asOf,
      computedAt: new Date(scan.computedAt).toISOString(),
      sessions: scan.sessions,
      windowSessions: WINDOW_SESSIONS,
      missing: scan.missing,
      universe: { nse, bse: scan.rows.length - nse },
      rows: scan.rows.filter(isCandidate).map(({ formerSymbols: _, ...r }) => ({
        ...r,
        holders: holders.get(r.isin) ?? [],
        onWatchlist: watched.has(r.isin),
      })),
    };
  }

  private async latest(): Promise<Scan | null> {
    const head = await this.prisma.marketScanSnapshot.findUnique({
      where: { id: 'latest' },
      select: { asOf: true, sessions: true, missing: true, computedAt: true },
    });
    if (!head) return null;
    const computedAt = head.computedAt.getTime();
    if (this.cache?.computedAt === computedAt) return this.cache;

    const full = await this.prisma.marketScanSnapshot.findUnique({ where: { id: 'latest' } });
    const rows = unpackJson<ScanRow[]>(full.rows);
    this.cache = {
      computedAt: full.computedAt.getTime(),
      asOf: full.asOf,
      sessions: full.sessions,
      missing: full.missing,
      rows,
      isinOf: isinIndex(rows),
    };
    return this.cache;
  }

  /**
   * Who holds or watches what, by ISIN, within the caller's own book. Open
   * positions only, like the Event Center: a sold-out holding keeps its row for
   * the gain it booked but is no longer anyone's exposure.
   */
  private async exposure(
    actor: Actor,
    scan: Scan,
  ): Promise<{ holders: Map<string, ScanHolder[]>; watched: Set<string> }> {
    const [held, watch] = await Promise.all([
      this.prisma.holding.findMany({
        where: { client: { market: 'INDIA', status: 'ACTIVE', ...clientWhere(actor) } },
        select: { ticker: true, quantity: true, clientId: true, client: { select: { name: true } } },
      }),
      this.prisma.watchlist.findMany({
        where: { market: 'INDIA', ...ownedWhere(actor) },
        select: { ticker: true },
      }),
    ]);

    const holders = new Map<string, ScanHolder[]>();
    for (const h of held) {
      if (Math.abs(h.quantity) < 1e-9 || isMutualFundSymbol(h.ticker)) continue;
      const isin = scan.isinOf.get(symbolKey(h.ticker));
      if (!isin) continue;
      const list = holders.get(isin) ?? [];
      const own = list.find((x) => x.clientId === h.clientId);
      if (own) own.quantity += h.quantity;
      else {
        list.push({
          clientId: h.clientId,
          clientName: h.client?.name ?? 'Unknown client',
          ticker: h.ticker,
          quantity: h.quantity,
        });
      }
      holders.set(isin, list);
    }
    for (const list of holders.values()) list.sort((a, b) => b.quantity - a.quantity);

    const watched = new Set(watch.map((w) => scan.isinOf.get(symbolKey(w.ticker))).filter((i): i is string => !!i));
    return { holders, watched };
  }
}

/* ── Helpers ────────────────────────────────────────────────────────────── */

const istDate = (ms: number) => new Date(ms + IST_OFFSET_MS).toISOString().slice(0, 10);
const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);

/** "AIMTRON-SM.NS" → "NSE|AIMTRON". Series tags come and go as a share changes board, so they are dropped. */
export function symbolKey(ticker: string): string {
  const t = ticker.trim().toUpperCase();
  const base = t.replace(/\.(NS|BO)$/, '');
  return t.endsWith('.BO') ? `BSE|${base}` : `NSE|${base.replace(/-(EQ|BE|BZ|SM|ST)$/, '')}`;
}

/**
 * Holdings and watchlists store tickers, not ISINs, so the exchange files supply
 * the ISIN for each: today's symbols first, then symbols a share has since given up.
 */
export function isinIndex(rows: ScanRow[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of rows) {
    out.set(`${r.exchange}|${r.symbol}`, r.isin);
    if (r.bseSymbol) out.set(`BSE|${r.bseSymbol}`, r.isin);
  }
  for (const r of rows) {
    for (const s of r.formerSymbols) {
      const key = `${r.exchange}|${s}`;
      if (!out.has(key)) out.set(key, r.isin);
    }
  }
  return out;
}

export function isCandidate(r: ScanRow): boolean {
  if (r.isHigh || r.isLow || r.pctFromHigh >= NEAR_HIGH_PCT) return true;
  const averages: Record<(typeof LOOKBACKS)[number], number | null> = { 5: r.avgVol5, 10: r.avgVol10, 20: r.avgVol20 };
  return LOOKBACKS.some((n) => averages[n] !== null && r.volume / averages[n] >= LOWEST_MULTIPLE);
}

/** Drops the float tails left by restating prices; they double the size of the response. */
function rounded(r: ScanRow): ScanRow {
  const dp = (n: number | null, d: number) => (n === null ? null : Number(n.toFixed(d)));
  return {
    ...r,
    marketCapInr: dp(r.marketCapInr, 0),
    dayChangePct: dp(r.dayChangePct, 4),
    high52: dp(r.high52, 2),
    low52: dp(r.low52, 2),
    pctFromHigh: dp(r.pctFromHigh, 4),
    pctFromLow: dp(r.pctFromLow, 4),
    avgVol5: dp(r.avgVol5, 1),
    avgVol10: dp(r.avgVol10, 1),
    avgVol20: dp(r.avgVol20, 1),
  };
}
