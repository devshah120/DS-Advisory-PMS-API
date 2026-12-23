import { isForeignListing } from '../../common/trade-currency';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { Actor, assertCanAccessClient } from '../../common/ownership-scope';
import { MarketService } from '../../market/market.service';
import { HistoricalPriceService } from '../../historical-price/historical-price.service';
import { isBulkImportClient } from '../../analytics/calculators/flows';
import { LotLedgerRow, istDayKey } from '../../analytics/calculators/tax-lots';
import {
  DailyCloseRaw,
  FxQuote,
  ScheduleFaResult,
  buildScheduleFa,
} from '../../analytics/calculators/schedule-fa';
import { FxRateService } from './fx-rate.service';
import { TaxReferenceService } from './tax-reference.service';

/**
 * ITR Schedule FA (Table A3) for one US-book client and one calendar year.
 *
 * Thin by design, like the capital-gains service: it gathers the ledger, the
 * year's closes and the SBI card, and hands them to the pure calculator in
 * analytics/calculators/schedule-fa.ts, where every rule lives.
 *
 * Table A3 is CALENDAR-year (1 January – 31 December) even though the return
 * it is filed with covers the April–March financial year: the CY 2026 table
 * goes with the return for FY 2026-27.
 */

export interface ScheduleFaReport extends ScheduleFaResult {
  clientId: string;
  clientName: string;
  /** Years the ledger touches, newest first. */
  availableYears: number[];
  /** Lots carry the 1-July-2026 bulk-import date, not a contract-note date. */
  hasSyntheticAcquisitionDates: boolean;
  fx: { latestDate: string | null; sourceUrl: string };
}

const MS_PER_DAY = 86_400_000;
/** Stored bars further apart than this are a hole in the series, not a closure. */
const MAX_GAP_DAYS = 7;
/** The bulk import stamped every pre-existing position on this day. */
const IMPORT_DAY = '2026-07-01';

const dayNumber = (day: string) => Math.round(Date.parse(`${day}T00:00:00Z`) / MS_PER_DAY);
const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * MS_PER_DAY).toISOString().slice(0, 10);

@Injectable()
export class ScheduleFaService {
  private readonly logger = new Logger(ScheduleFaService.name);

  constructor(
    private prisma: PrismaService,
    private market: MarketService,
    private fxRates: FxRateService,
    private reference: TaxReferenceService,
    private prices: HistoricalPriceService,
  ) {}

  async forClient(clientId: string, actor: Actor, year?: number): Promise<ScheduleFaReport> {
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: {
        id: true,
        name: true,
        ownerId: true,
        market: true,
        dividendWithholdingPercent: true,
        baseline: { select: { baselineDate: true } },
      },
    });
    assertCanAccessClient(actor, client);
    if (!client) throw new NotFoundException('Client not found');
    if (client.market !== 'US') {
      throw new BadRequestException(
        'Schedule FA Table A3 reports foreign equity; this client is in the Indian book.',
      );
    }

    const rows = await this.prisma.transaction.findMany({
      where: { clientId },
      orderBy: { date: 'asc' },
      select: {
        type: true,
        ticker: true,
        quantity: true,
        price: true,
        amount: true,
        date: true,
        costBasis: true,
        acquisitionDate: true,
      },
    });
    const ledger: LotLedgerRow[] = rows;

    // The latest settled US session, seen from India: on IST day D the US has
    // not yet traded D (it opens at 19:00 IST), so the newest close is D − 1.
    const asOfDay = addDays(istDayKey(new Date()), -1);
    const currentYear = Number(asOfDay.slice(0, 4));
    const firstYear = rows.length ? Number(istDayKey(rows[0].date).slice(0, 4)) : currentYear;
    const availableYears: number[] = [];
    for (let y = currentYear; y >= Math.min(firstYear, currentYear); y -= 1) availableYears.push(y);

    const calendarYear =
      year !== undefined && year >= 2000 && year <= currentYear ? year : currentYear;
    const periodStart = `${calendarYear}-01-01`;
    const periodEnd = asOfDay < `${calendarYear}-12-31` ? asOfDay : `${calendarYear}-12-31`;

    const bulkImport = isBulkImportClient({ baselineDate: client.baseline?.baselineDate });
    const base = {
      calendarYear,
      ledger,
      fx: (_day: string): FxQuote | null => null,
      names: new Map<string, string>(),
      withholdingPercent: client.dividendWithholdingPercent,
      asOfDay,
      syntheticOnOrBefore: bulkImport ? IMPORT_DAY : undefined,
    };

    // First pass, with no prices or rates, only to learn which securities were
    // held in the year and from when — so closes are fetched for those alone.
    const scout = buildScheduleFa({ ...base, closes: new Map() });
    const tickers = scout.rows.map((r) => r.ticker);

    const [fx, info, closes] = await Promise.all([
      this.fxRates.lookup(periodEnd),
      this.reference.instruments('US', tickers),
      this.closesFor(scout.rows, periodStart, periodEnd),
    ]);
    const names = new Map([...info].map(([t, i]) => [t, i.name]));

    const countries = await this.foreignCountries(client.id, tickers);

    const result = buildScheduleFa({ ...base, fx, names, countries, closes });
    const status = await this.fxRates.status();

    return {
      clientId: client.id,
      clientName: client.name,
      availableYears,
      hasSyntheticAcquisitionDates: result.rows.some((r) => r.flags.syntheticAcquisition),
      fx: { latestDate: status.latestDate, sourceUrl: status.sourceUrl },
      ...result,
    };
  }

  /** The country of each security listed outside the US, as the holding records it. */
  private async foreignCountries(clientId: string, tickers: string[]): Promise<Map<string, string>> {
    const foreign = tickers.filter(isForeignListing);
    if (foreign.length === 0) return new Map();
    const held = await this.prisma.holding.findMany({
      where: { clientId, ticker: { in: foreign } },
      select: { ticker: true, country: true },
    });
    const known = new Map(held.map((h) => [h.ticker, h.country]));
    return new Map(foreign.map((t) => [t, known.get(t) || 'Unknown']));
  }

  /** Closes in dollars, each at its own day's spot rate; a day with no rate is dropped. */
  private async inDollars(ticker: string, bars: DailyCloseRaw[]): Promise<DailyCloseRaw[]> {
    if (!isForeignListing(ticker) || bars.length === 0) return bars;
    const native = await this.market.currencyOf(ticker);
    if (native === 'USD') return bars;
    const day = (d: string) => new Date(`${d}T00:00:00.000Z`);
    const rate = await this.prices.rateSeries(
      native,
      'USD',
      day(bars[0].date),
      day(bars[bars.length - 1].date),
      bars.map((b) => b.date),
    );
    return bars.flatMap((b) => {
      const fx = rate(day(b.date));
      return fx ? [{ date: b.date, close: b.close * fx }] : [];
    });
  }

  /** Raw closes for each security, from the day it was first held in the year. */
  private async closesFor(
    scoutRows: Array<{ ticker: string; acquiredOn: string | null }>,
    periodStart: string,
    periodEnd: string,
  ): Promise<Map<string, DailyCloseRaw[]>> {
    const out = new Map<string, DailyCloseRaw[]>();
    await Promise.all(
      scoutRows.map(async ({ ticker, acquiredOn }) => {
        const from = acquiredOn && acquiredOn > periodStart ? acquiredOn : periodStart;
        if (from > periodEnd) return;
        out.set(ticker, await this.inDollars(ticker, await this.dailyCloses(ticker, from, periodEnd)));
      }),
    );
    return out;
  }

  /**
   * Settled session closes for one security over [from, to].
   *
   * The store answers when it covers the window without holes; otherwise the
   * series is fetched from Yahoo (raw closes, split-undone) for this report
   * only. It is not written back: a report should not be the thing that
   * rewrites the price store, and HistoricalPriceService already owns that.
   */
  private async dailyCloses(ticker: string, from: string, to: string): Promise<DailyCloseRaw[]> {
    const stored = await this.prisma.priceBar.findMany({
      where: {
        symbol: ticker,
        source: { in: HistoricalPriceService.SETTLED_SOURCES },
        date: { gte: new Date(`${from}T00:00:00.000Z`), lte: new Date(`${to}T00:00:00.000Z`) },
      },
      select: { date: true, close: true },
      orderBy: { date: 'asc' },
    });
    const bars = stored.map((b) => ({ date: b.date.toISOString().slice(0, 10), close: b.close }));
    if (this.covers(bars, from, to)) return bars;

    try {
      const fetched = await this.market.history(ticker, from);
      const byDay = new Map(bars.map((b) => [b.date, b.close]));
      for (const b of fetched) {
        if (b.date >= from && b.date <= to && b.rawClose > 0) byDay.set(b.date, b.rawClose);
      }
      return [...byDay].map(([date, close]) => ({ date, close })).sort((a, b) => (a.date < b.date ? -1 : 1));
    } catch (error) {
      this.logger.warn(`Schedule FA price history failed for ${ticker}: ${(error as Error).message}`);
      return bars;
    }
  }

  private covers(bars: DailyCloseRaw[], from: string, to: string): boolean {
    if (bars.length === 0) return false;
    if (dayNumber(bars[0].date) - dayNumber(from) > MAX_GAP_DAYS) return false;
    if (dayNumber(to) - dayNumber(bars[bars.length - 1].date) > MAX_GAP_DAYS) return false;
    for (let i = 1; i < bars.length; i += 1) {
      if (dayNumber(bars[i].date) - dayNumber(bars[i - 1].date) > MAX_GAP_DAYS) return false;
    }
    return true;
  }
}
