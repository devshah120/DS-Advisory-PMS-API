import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { FxQuote } from '../../analytics/calculators/schedule-fa';

/**
 * SBI telegraphic-transfer BUYING rates, USD → INR, for tax reporting.
 *
 * Rule 115 and the Schedule FA instructions convert foreign figures at the
 * State Bank of India's TT buying rate, a card SBI publishes each banking day.
 * It is not a market rate. Yahoo's USDINR=X sits between SBI's buying and
 * selling cards and runs 0.5–1% above the buying rate, which on a peak value
 * of ₹1 crore is a ₹50,000–₹1,00,000 misstatement. So the card is stored in
 * its own table and is never derived.
 *
 * SOURCE
 *
 * SBI publishes the card only as a daily PDF and keeps no archive. The
 * open-source sbi-fx-ratekeeper project has archived every card since January
 * 2020 and republishes them as CSV, one row per card, with the PDF linked for
 * audit. `sync()` reads that CSV (override with SBI_FX_CSV_URL). Where a day
 * has several cards (SBI re-issues one when the market moves sharply), the
 * FIRST card of the day is kept: it is the one in force for most of the day's
 * business. Cards with a zero TT rate (a few early-2020 PDFs carry none) are
 * skipped. A rate entered by hand (`setManual`) is never overwritten.
 *
 * LOOKUP
 *
 * A date with no card (a Sunday, a bank holiday) takes the last card before
 * it, which is what the Schedule FA instructions direct. The quote records the
 * card date it came from, so a stale fallback is visible in the workings
 * rather than hidden in the figure.
 */

export const USD_INR = 'USDINR';
export const SBI_TT_SOURCE = 'sbi-tt-buy';
export const MANUAL_SOURCE = 'manual';

const DEFAULT_CSV_URL =
  'https://raw.githubusercontent.com/sahilgupta/sbi-fx-ratekeeper/main/csv_files/SBI_REFERENCE_RATES_USD.csv';

const REQUEST_TIMEOUT_MS = 30_000;
/** Don't re-download the archive more often than this from the lazy path. */
const AUTO_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** The in-memory table is re-read this often, so another instance's sync shows up. */
const CACHE_TTL_MS = 15 * 60 * 1000;
/** A table whose last card is this many days behind the date asked for gets a sync attempt. */
const STALE_TABLE_DAYS = 3;

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface FxTableStatus {
  pair: string;
  count: number;
  firstDate: string | null;
  latestDate: string | null;
  manualCount: number;
  sourceUrl: string;
}

export interface FxSyncResult {
  added: number;
  updated: number;
  skippedManual: number;
  latestDate: string | null;
}

interface FxTable {
  at: number;
  days: string[];
  rates: number[];
}

const dayKeyOf = (d: Date) => d.toISOString().slice(0, 10);
const dayNumber = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / 86_400_000);

/** Parses the archive CSV into one rate per day (the day's first non-zero card). */
export function parseSbiCsv(text: string): Map<string, number> {
  const [header, ...lines] = text.split(/\r?\n/);
  const cols = header.split(',').map((c) => c.trim().toUpperCase());
  const dateCol = cols.indexOf('DATE');
  const ttBuyCol = cols.indexOf('TT BUY');
  if (dateCol < 0 || ttBuyCol < 0) {
    throw new Error('SBI rate CSV has no DATE / TT BUY columns');
  }

  const cards: Array<{ stamp: string; day: string; rate: number }> = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const cells = line.split(',');
    const stamp = (cells[dateCol] ?? '').trim();
    const day = stamp.slice(0, 10);
    const rate = Number(cells[ttBuyCol]);
    if (!DAY_RE.test(day) || !Number.isFinite(rate) || rate <= 0) continue;
    cards.push({ stamp, day, rate });
  }

  cards.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : 0));
  const byDay = new Map<string, number>();
  for (const c of cards) if (!byDay.has(c.day)) byDay.set(c.day, c.rate);
  return byDay;
}

/** Last card on or before `day`, by binary search over sorted days. */
export function quoteOn(days: string[], rates: number[], day: string): FxQuote | null {
  let lo = 0;
  let hi = days.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (days[mid] <= day) {
      hit = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hit < 0 ? null : { rate: rates[hit], rateDate: days[hit] };
}

@Injectable()
export class FxRateService {
  private readonly logger = new Logger(FxRateService.name);
  private readonly sourceUrl = process.env.SBI_FX_CSV_URL || DEFAULT_CSV_URL;
  private table: FxTable | null = null;
  private syncing: Promise<FxSyncResult> | null = null;
  private lastAutoSync = 0;

  constructor(private prisma: PrismaService) {}

  /**
   * A synchronous lookup for every day up to `neededThrough`, ready to hand
   * to a pure calculator. Tries one sync first when the stored table stops
   * short of the period. A failed sync is logged and the stored table is used:
   * days past its last card then fall back to that card and show up as stale.
   */
  async lookup(neededThrough: string): Promise<(day: string) => FxQuote | null> {
    let table = await this.load();
    const latest = table.days[table.days.length - 1];
    const todayIst = dayKeyOf(new Date(Date.now() + 330 * 60_000));
    const target = neededThrough < todayIst ? neededThrough : todayIst;

    const behind = !latest || dayNumber(target) - dayNumber(latest) > STALE_TABLE_DAYS;
    if (behind && Date.now() - this.lastAutoSync > AUTO_SYNC_INTERVAL_MS) {
      this.lastAutoSync = Date.now();
      try {
        await this.sync();
        table = await this.load(true);
      } catch (error) {
        this.logger.warn(`SBI TT rate sync failed: ${(error as Error).message}`);
      }
    }

    const { days, rates } = table;
    return (day: string) => quoteOn(days, rates, day);
  }

  async status(): Promise<FxTableStatus> {
    const table = await this.load();
    const manualCount = await this.prisma.fxRate.count({
      where: { pair: USD_INR, source: MANUAL_SOURCE },
    });
    return {
      pair: USD_INR,
      count: table.days.length,
      firstDate: table.days[0] ?? null,
      latestDate: table.days[table.days.length - 1] ?? null,
      manualCount,
      sourceUrl: this.sourceUrl,
    };
  }

  /** Rates in a window, oldest first — for the workings sheet and spot checks. */
  async range(from: string, to: string): Promise<Array<{ date: string; rate: number }>> {
    if (!DAY_RE.test(from) || !DAY_RE.test(to)) throw new BadRequestException('Dates must be YYYY-MM-DD');
    const table = await this.load();
    return table.days
      .map((date, i) => ({ date, rate: table.rates[i] }))
      .filter((r) => r.date >= from && r.date <= to);
  }

  /** Downloads the archive and stores any card not yet held. One run at a time. */
  sync(): Promise<FxSyncResult> {
    this.syncing ??= this.runSync().finally(() => (this.syncing = null));
    return this.syncing;
  }

  /** A rate entered by hand for a day the archive lacks. Never overwritten by a sync. */
  async setManual(day: string, rate: number): Promise<{ date: string; rate: number }> {
    if (!DAY_RE.test(day)) throw new BadRequestException('Date must be YYYY-MM-DD');
    if (!Number.isFinite(rate) || rate <= 0 || rate > 1000) {
      throw new BadRequestException('Rate must be a positive number of rupees per dollar');
    }
    const date = new Date(`${day}T00:00:00.000Z`);
    await this.prisma.fxRate.upsert({
      where: { pair_date: { pair: USD_INR, date } },
      create: { pair: USD_INR, date, rate, source: MANUAL_SOURCE },
      update: { rate, source: MANUAL_SOURCE },
    });
    this.table = null;
    return { date: day, rate };
  }

  private async runSync(): Promise<FxSyncResult> {
    const res = await fetch(this.sourceUrl, {
      headers: { Accept: 'text/csv,*/*' },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${this.sourceUrl}`);
    const cards = parseSbiCsv(await res.text());

    const existing = await this.prisma.fxRate.findMany({
      where: { pair: USD_INR },
      select: { id: true, date: true, rate: true, source: true },
    });
    const byDay = new Map(existing.map((r) => [dayKeyOf(r.date), r]));

    const toCreate: Array<{ pair: string; date: Date; rate: number; source: string }> = [];
    let updated = 0;
    let skippedManual = 0;

    for (const [day, rate] of cards) {
      const held = byDay.get(day);
      if (!held) {
        toCreate.push({ pair: USD_INR, date: new Date(`${day}T00:00:00.000Z`), rate, source: SBI_TT_SOURCE });
      } else if (held.source === MANUAL_SOURCE) {
        skippedManual += 1;
      } else if (Math.abs(held.rate - rate) > 1e-9) {
        await this.prisma.fxRate.update({ where: { id: held.id }, data: { rate } });
        updated += 1;
      }
    }

    // Mongo's connector has no skipDuplicates; the existence check above stands in for it.
    for (let i = 0; i < toCreate.length; i += 500) {
      await this.prisma.fxRate.createMany({ data: toCreate.slice(i, i + 500) });
    }

    this.table = null;
    const days = [...cards.keys()].sort();
    this.logger.log(`SBI TT rates synced: ${toCreate.length} added, ${updated} updated`);
    return { added: toCreate.length, updated, skippedManual, latestDate: days[days.length - 1] ?? null };
  }

  private async load(force = false): Promise<FxTable> {
    if (!force && this.table && Date.now() - this.table.at < CACHE_TTL_MS) return this.table;
    const rows = await this.prisma.fxRate.findMany({
      where: { pair: USD_INR },
      select: { date: true, rate: true },
      orderBy: { date: 'asc' },
    });
    // One rate per day even if the store ever holds a duplicate (the unique
    // index exists only once `db push` has run).
    const days: string[] = [];
    const rates: number[] = [];
    for (const r of rows) {
      const day = dayKeyOf(r.date);
      if (days[days.length - 1] === day) {
        rates[rates.length - 1] = r.rate;
      } else {
        days.push(day);
        rates.push(r.rate);
      }
    }
    this.table = { at: Date.now(), days, rates };
    return this.table;
  }
}
