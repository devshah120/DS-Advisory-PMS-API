import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { Actor, clientWhere, ownedWhere } from '../common/ownership-scope';
import { packJson, unpackJson } from './eod-store';
import type { RefreshStatus, ScanHolder } from './market-scanner.service';
import { LOOKBACKS, WINDOW_SESSIONS } from './scan';
import {
  INDEX_PAGES,
  MIN_MEMBERS,
  UsIndex,
  UsSource,
  exchangeOf,
  isUsEquityTicker,
  parseIndexPage,
  usTicker,
} from './us-universe';
import {
  UsBar,
  UsScanRow,
  UsSeries,
  UsSplit,
  mergeBars,
  parseChart,
  scanUs,
  sessionCalendar,
  settledThrough,
} from './us-scan';

const YAHOO = 'https://query2.finance.yahoo.com';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const TIMEOUT_MS = 30_000;
const DAY_MS = 86_400_000;
/** Calendar days that always hold 252 US sessions. */
const HISTORY_DAYS = 400;
/** A stock this far behind is fetched whole rather than topped up. */
const STALE_DAYS = 20;
/** Overlap on a top-up, so a bar Yahoo corrected after the close is corrected here too. */
const OVERLAP_DAYS = 10;
/** Requests in flight at once: quick enough for ~1,100 stocks, gentle enough for Yahoo. */
const CONCURRENCY = 6;
/** Stop asking once Yahoo has refused this many stocks running; what is stored still scans. */
const MAX_CONSECUTIVE_FAILURES = 30;
/** A fund or OTC quote the scan leaves out is looked at again weekly, in case that changes. */
const RECHECK_EXCLUDED_DAYS = 7;
const SNAPSHOT_ID = 'us-latest';
const INDEXES: UsIndex[] = ['SP500', 'R1000', 'NDX'];
/** The widest filters the page offers: anything inside them is sent. */
const NEAR_HIGH_PCT = -5;
const LOWEST_MULTIPLE = 1.5;
/** Sectors that are not an answer, so the index list's GICS sector is used instead. */
const NO_SECTOR = new Set(['', 'unclassified', 'miscellaneous', 'unknown', 'n/a']);

export type UsScanResult = UsScanRow & { holders: ScanHolder[]; onWatchlist: boolean };

export interface UsScanView {
  market: 'US';
  asOf: string | null;
  computedAt: string | null;
  sessions: number;
  windowSessions: number;
  /** Tickers Yahoo could not supply on the last refresh. */
  missing: string[];
  /** Stocks that traded in the session, before any filter. */
  universe: { nyse: number; nasdaq: number; cboe: number };
  rows: UsScanResult[];
}

interface Member {
  sources: Set<UsSource>;
  name: string | null;
  sector: string | null;
}

interface Scan {
  computedAt: number;
  asOf: string;
  sessions: number;
  missing: string[];
  rows: UsScanRow[];
}

/**
 * 52-week highs, 52-week lows and volume shockers across NYSE and Nasdaq.
 *
 * The same shape as the Indian scanner, a separate pipeline: reads serve the
 * last scan and never call Yahoo, and `refresh()` is the only writer. Each run
 * tops every stock's stored year up with the sessions since its last bar, and
 * fetches a stock's year again when Yahoo reports a split after it.
 */
@Injectable()
export class UsMarketScannerService {
  private readonly logger = new Logger(UsMarketScannerService.name);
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

  constructor(private prisma: PrismaService) {}

  // ── Refresh ───────────────────────────────────────────────────────────────

  refreshStatus(): RefreshStatus {
    return this.status;
  }

  /** Starts a refresh, or joins the one under way. Callers over HTTP poll `refreshStatus`. */
  refresh(): Promise<void> {
    this.running ??= this.run().finally(() => (this.running = null));
    return this.running;
  }

  private async run(): Promise<void> {
    this.status = { ...this.status, running: true, phase: 'prices', loaded: 0, toLoad: 0, error: null };
    let error: string | null = null;
    try {
      const universe = await this.universe();
      const { missing, abandoned } = await this.loadBars(universe);
      this.status.phase = 'scan';
      const asOf = await this.scan(missing);
      if (!asOf) throw new Error('No US prices could be fetched');
      this.status.asOf = asOf;
      if (abandoned) error = `Yahoo stopped answering; ${missing.length} stock(s) will be retried on the next refresh`;
      else if (missing.length) error = `${missing.length} stock(s) could not be fetched and will be retried`;
    } catch (e) {
      // Recorded, not rethrown: the last good scan stays on the page either way.
      error = (e as Error).message.trim().split('\n').pop() ?? 'Refresh failed';
      this.logger.error(`US market scan refresh failed: ${(e as Error).message}`);
    }
    this.status = { ...this.status, running: false, phase: null, error, finishedAt: new Date().toISOString() };
  }

  /**
   * Every ticker to cover, and why. An index list that cannot be read, or reads
   * implausibly short, keeps the members stored from its last good read, so a
   * changed Wikipedia page never empties the scan.
   */
  private async universe(): Promise<Map<string, Member>> {
    const stored = await this.prisma.dailyUsMarketEod.findMany({ select: { id: true, sources: true, name: true, sector: true } });
    const members = new Map<string, Member>();
    const add = (ticker: string, source: UsSource, name: string | null, sector: string | null) => {
      const m = members.get(ticker) ?? { sources: new Set<UsSource>(), name: null, sector: null };
      m.sources.add(source);
      m.name ??= name;
      m.sector ??= sector;
      members.set(ticker, m);
    };

    for (const index of INDEXES) {
      const list = await this.indexMembers(index);
      if (list) {
        for (const m of list) add(m.ticker, index, m.name, m.sector);
      } else {
        for (const s of stored) if (s.sources.includes(index)) add(s.id, index, s.name, s.sector);
      }
    }

    const [held, watched] = await Promise.all([
      this.prisma.holding.findMany({
        where: { client: { market: 'US', status: 'ACTIVE' } },
        select: { ticker: true, quantity: true },
      }),
      this.prisma.watchlist.findMany({ where: { market: 'US' }, select: { ticker: true } }),
    ]);
    for (const h of held) {
      const t = usTicker(h.ticker);
      if (Math.abs(h.quantity) > 1e-9 && isUsEquityTicker(t)) add(t, 'HELD', null, null);
    }
    for (const w of watched) {
      const t = usTicker(w.ticker);
      if (isUsEquityTicker(t)) add(t, 'WATCH', null, null);
    }
    return members;
  }

  private async indexMembers(index: UsIndex) {
    try {
      const res = await fetch(INDEX_PAGES[index], {
        headers: { 'User-Agent': 'Orbit360-PMS-market-scanner/1.0', Accept: 'text/html' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const list = parseIndexPage(await res.text());
      if (list.length < MIN_MEMBERS[index]) throw new Error(`only ${list.length} members read`);
      return list;
    } catch (e) {
      this.logger.warn(`${index} constituents unavailable, keeping the stored list: ${(e as Error).message}`);
      return null;
    }
  }

  /** Brings every covered stock's bars up to the last settled session. Returns the tickers that failed. */
  private async loadBars(universe: Map<string, Member>): Promise<{ missing: string[]; abandoned: boolean }> {
    const stored = new Map(
      (await this.prisma.dailyUsMarketEod.findMany()).map((d) => [d.id, d]),
    );
    const gone = [...stored.keys()].filter((t) => !universe.has(t));
    if (gone.length) await this.prisma.dailyUsMarketEod.deleteMany({ where: { id: { in: gone } } });

    const settled = settledThrough(Date.now());
    const now = Date.now();
    const toFetch = [...universe.keys()].filter((t) => {
      const have = stored.get(t);
      if (!have) return true;
      if ((!have.exchange || have.kind === 'OTHER') && have.fetchedAt && now - have.fetchedAt.getTime() < RECHECK_EXCLUDED_DAYS * DAY_MS) {
        return false;
      }
      return !have.lastDate || have.lastDate < settled;
    });
    // Index membership and names change without a price changing.
    for (const t of universe.keys()) {
      if (toFetch.includes(t)) continue;
      await this.writeMembership(t, universe.get(t) as Member, stored.get(t));
    }

    this.status.toLoad = toFetch.length;
    const missing: string[] = [];
    let failures = 0;
    let abandoned = false;
    let next = 0;

    const worker = async () => {
      while (next < toFetch.length) {
        const ticker = toFetch[next++];
        if (abandoned) {
          missing.push(ticker);
          continue;
        }
        try {
          await this.loadOne(ticker, universe.get(ticker) as Member, stored.get(ticker), settled);
          failures = 0;
          this.status.loaded += 1;
        } catch (e) {
          failures += 1;
          missing.push(ticker);
          this.logger.warn(`US bars for ${ticker}: ${(e as Error).message}`);
          if (failures >= MAX_CONSECUTIVE_FAILURES) abandoned = true;
        }
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    return { missing: missing.sort(), abandoned };
  }

  private async writeMembership(ticker: string, m: Member, have: { sources: string[]; sector: string | null } | undefined) {
    const sources = [...m.sources].sort();
    if (have && have.sources.join() === sources.join() && have.sector === m.sector) return;
    await this.prisma.dailyUsMarketEod.update({ where: { id: ticker }, data: { sources, sector: m.sector } });
  }

  private async loadOne(
    ticker: string,
    member: Member,
    have: { bars: Uint8Array | null; lastDate: string | null; splits: unknown; name: string } | undefined,
    settled: string,
  ): Promise<void> {
    const storedBars = have?.bars ? unpackBars(have.bars) : [];
    const lastDate = have?.lastDate ?? null;
    const full = !lastDate || !storedBars.length || daysBetween(lastDate, settled) > STALE_DAYS;

    let chart = parseChart(await this.chart(ticker, full ? addDays(settled, -HISTORY_DAYS) : addDays(lastDate, -OVERLAP_DAYS)), settled);
    let bars: UsBar[];
    if (full) {
      bars = chart?.bars ?? [];
    } else if (chart?.splits.some((s) => s.date > lastDate)) {
      // Yahoo has restated the stock for a split the stored year predates:
      // the stored bars are in the old share, so the year is fetched again.
      chart = parseChart(await this.chart(ticker, addDays(settled, -HISTORY_DAYS)), settled);
      bars = chart?.bars ?? [];
    } else {
      bars = mergeBars(storedBars, chart?.bars ?? []);
    }
    if (!chart) throw new Error('Yahoo has no series for it');

    const cutoff = addDays(settled, -HISTORY_DAYS);
    bars = bars.filter((b) => b.date >= cutoff);
    const splits = mergeSplits((have?.splits as UsSplit[] | null) ?? [], chart.splits).filter((s) => s.date >= cutoff);
    const type = (chart.instrumentType ?? '').toUpperCase();
    const data = {
      name: chart.name || member.name || have?.name || ticker,
      exchange: exchangeOf(chart.exchangeCode),
      listing: chart.listing,
      kind: type === 'ETF' ? 'ETF' : type === 'EQUITY' ? 'STOCK' : 'OTHER',
      sector: member.sector,
      sources: [...member.sources].sort(),
      bars: packBars(bars),
      lastDate: bars.length ? bars[bars.length - 1].date : null,
      splits: splits as any,
      fetchedAt: new Date(),
    };
    await this.prisma.dailyUsMarketEod.upsert({ where: { id: ticker }, create: { id: ticker, ...data }, update: data });
  }

  /** One Yahoo chart response; null on 404. Retries a refusal or timeout twice. */
  private async chart(ticker: string, from: string): Promise<unknown | null> {
    const period1 = Math.floor(Date.parse(`${from}T00:00:00Z`) / 1000);
    const period2 = Math.floor(Date.now() / 1000);
    const url =
      `${YAHOO}/v8/finance/chart/${encodeURIComponent(ticker)}` +
      `?period1=${period1}&period2=${period2}&interval=1d&events=split&includePrePost=false`;
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(url, { headers: { 'User-Agent': UA, Accept: 'application/json' }, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return await res.json();
      } catch (error) {
        if (attempt === 3) throw error;
        await new Promise((r) => setTimeout(r, attempt * 2000));
      }
    }
  }

  private async scan(missing: string[]): Promise<string | null> {
    const docs = await this.prisma.dailyUsMarketEod.findMany();
    const listed = docs.filter((d) => d.exchange && (d.kind === 'STOCK' || d.kind === 'ETF') && d.bars);
    const profiles = await this.prisma.instrumentProfile.findMany({
      where: { symbol: { in: listed.map((d) => d.id) } },
      select: { symbol: true, sector: true },
    });
    // The firm's own classification wins: it is what Holdings shows for the name.
    const ownSector = new Map(
      profiles.filter((p) => !NO_SECTOR.has(p.sector.trim().toLowerCase())).map((p) => [p.symbol, p.sector]),
    );

    const series: UsSeries[] = listed.map((d) => ({
      ticker: d.id,
      name: d.name,
      exchange: d.exchange as UsSeries['exchange'],
      listing: d.listing ?? d.exchange ?? '',
      kind: d.kind as UsSeries['kind'],
      sector: ownSector.get(d.id) ?? d.sector ?? null,
      bars: unpackBars(d.bars as Uint8Array),
      splits: (d.splits as unknown as UsSplit[] | null) ?? [],
    }));
    const calendar = sessionCalendar(series);
    if (!calendar.length) return null;

    const rows = scanUs(series, calendar).map(rounded);
    const asOf = calendar[calendar.length - 1];
    const data = { asOf, sessions: calendar.length, missing, rows: packJson(rows), computedAt: new Date() };
    await this.prisma.marketScanSnapshot.upsert({
      where: { id: SNAPSHOT_ID },
      create: { id: SNAPSHOT_ID, ...data },
      update: data,
    });
    this.logger.log(`US market scan for ${asOf}: ${rows.length} stocks over ${calendar.length} sessions`);
    return asOf;
  }

  // ── Read ──────────────────────────────────────────────────────────────────

  /** Every stock inside the page's widest filters, with the caller's own clients and watchlist attached. */
  async view(actor: Actor): Promise<UsScanView> {
    const scan = await this.latest();
    if (!scan) {
      return {
        market: 'US',
        asOf: null,
        computedAt: null,
        sessions: 0,
        windowSessions: WINDOW_SESSIONS,
        missing: [],
        universe: { nyse: 0, nasdaq: 0, cboe: 0 },
        rows: [],
      };
    }
    const { holders, watched } = await this.exposure(actor);
    const count = (ex: UsScanRow['exchange']) => scan.rows.filter((r) => r.exchange === ex).length;
    return {
      market: 'US',
      asOf: scan.asOf,
      computedAt: new Date(scan.computedAt).toISOString(),
      sessions: scan.sessions,
      windowSessions: WINDOW_SESSIONS,
      missing: scan.missing,
      universe: { nyse: count('NYSE'), nasdaq: count('NASDAQ'), cboe: count('CBOE') },
      rows: scan.rows.filter(isUsCandidate).map((r) => ({
        ...r,
        holders: holders.get(r.ticker) ?? [],
        onWatchlist: watched.has(r.ticker),
      })),
    };
  }

  private async latest(): Promise<Scan | null> {
    const head = await this.prisma.marketScanSnapshot.findUnique({
      where: { id: SNAPSHOT_ID },
      select: { computedAt: true },
    });
    if (!head) return null;
    if (this.cache?.computedAt === head.computedAt.getTime()) return this.cache;

    const full = await this.prisma.marketScanSnapshot.findUnique({ where: { id: SNAPSHOT_ID } });
    if (!full) return null;
    this.cache = {
      computedAt: full.computedAt.getTime(),
      asOf: full.asOf,
      sessions: full.sessions,
      missing: full.missing,
      rows: unpackJson<UsScanRow[]>(full.rows),
    };
    return this.cache;
  }

  /** Who holds or watches what, by ticker, within the caller's own US book. Open positions only. */
  private async exposure(actor: Actor): Promise<{ holders: Map<string, ScanHolder[]>; watched: Set<string> }> {
    const [held, watch] = await Promise.all([
      this.prisma.holding.findMany({
        where: { client: { market: 'US', status: 'ACTIVE', ...clientWhere(actor) } },
        select: { ticker: true, quantity: true, clientId: true, client: { select: { name: true } } },
      }),
      this.prisma.watchlist.findMany({
        where: { market: 'US', ...ownedWhere(actor) },
        select: { ticker: true },
      }),
    ]);

    const holders = new Map<string, ScanHolder[]>();
    for (const h of held) {
      if (Math.abs(h.quantity) < 1e-9) continue;
      const key = usTicker(h.ticker);
      const list = holders.get(key) ?? [];
      const own = list.find((x) => x.clientId === h.clientId);
      if (own) own.quantity += h.quantity;
      else list.push({ clientId: h.clientId, clientName: h.client?.name ?? 'Unknown client', ticker: h.ticker, quantity: h.quantity });
      holders.set(key, list);
    }
    for (const list of holders.values()) list.sort((a, b) => b.quantity - a.quantity);
    return { holders, watched: new Set(watch.map((w) => usTicker(w.ticker))) };
  }
}

/* ── Helpers ────────────────────────────────────────────────────────────── */

const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
const daysBetween = (from: string, to: string) => (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS;

export function packBars(bars: UsBar[]): Buffer {
  return packJson({
    d: bars.map((b) => b.date),
    h: bars.map((b) => b.high),
    l: bars.map((b) => b.low),
    c: bars.map((b) => b.close),
    v: bars.map((b) => b.volume),
  });
}

export function unpackBars(packed: Uint8Array): UsBar[] {
  const t = unpackJson<{ d: string[]; h: number[]; l: number[]; c: number[]; v: number[] }>(packed);
  return t.d.map((date, i) => ({ date, high: t.h[i], low: t.l[i], close: t.c[i], volume: t.v[i] }));
}

function mergeSplits(a: UsSplit[], b: UsSplit[]): UsSplit[] {
  const byDate = new Map([...a, ...b].map((s) => [s.date, s]));
  return [...byDate.values()].sort((x, y) => x.date.localeCompare(y.date));
}

export function isUsCandidate(r: UsScanRow): boolean {
  if (r.isHigh || r.isLow || r.pctFromHigh >= NEAR_HIGH_PCT) return true;
  const averages: Record<(typeof LOOKBACKS)[number], number | null> = { 5: r.avgVol5, 10: r.avgVol10, 20: r.avgVol20 };
  return LOOKBACKS.some((n) => averages[n] !== null && r.volume / (averages[n] as number) >= LOWEST_MULTIPLE);
}

function rounded(r: UsScanRow): UsScanRow {
  const dp = (n: number | null, d: number) => (n === null ? null : Number(n.toFixed(d)));
  return {
    ...r,
    close: dp(r.close, 4) as number,
    dayChangePct: dp(r.dayChangePct, 4),
    high52: dp(r.high52, 4) as number,
    low52: dp(r.low52, 4) as number,
    pctFromHigh: dp(r.pctFromHigh, 4) as number,
    pctFromLow: dp(r.pctFromLow, 4) as number,
    avgVol5: dp(r.avgVol5, 1),
    avgVol10: dp(r.avgVol10, 1),
    avgVol20: dp(r.avgVol20, 1),
    dollarVolume: Math.round(r.dollarVolume),
  };
}
