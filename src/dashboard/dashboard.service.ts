import { nativeCurrency, spotRate } from '../market/book-price';
import { livePrices, priceOf, valueBook } from '../portfolio-summary/portfolio-valuation';
import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { MarketService, DailyClose, DayChange } from '../market/market.service';
import { HouseService } from '../analytics/services/house.service';
import { ClientYtd, PerformanceInsightsService } from '../portfolio-reconstruction/performance-insights.service';
import {
  DEFAULT_MARKET,
  MARKETS,
  Market,
  currencyForMarket,
  displaySymbol,
} from '../common/market-scope';
import { Actor, clientWhere } from '../common/ownership-scope';

export interface HoldingMover {
  ticker: string;
  /** Suffix-stripped ticker for display ('RELIANCE.NS' → 'RELIANCE'). */
  displayTicker: string;
  company: string;
  clientId: string;
  marketValue: number;
  currentPrice: number;
  changePercent: number;
}

export interface TopHolding {
  ticker: string;
  displayTicker: string;
  company: string;
  marketValue: number;
  weight: number;
  numClients: number;
}

export interface MarketQuote {
  code: string;
  label: string;
  symbol: string;
  currentPrice: number | null;
  dayChangePercent: number | null;
  ytdChangePercent: number | null;
  /**
   * The currency this particular quote is denominated in. Needed because a
   * market's strip is not uniform: the Indian book shows Nifty/Sensex in INR
   * alongside WTI and gold, which Yahoo quotes in USD no matter who is looking.
   * Formatting the whole strip in the book's currency would misprice them.
   */
  currency: string;
}

export interface ClientMover {
  clientId: string;
  clientName: string;
  marketValue: number;
  changePercent: number;
}

// Commodities are dollar-denominated globally, so their quotes are labelled USD
// regardless of which book is selected — see MarketQuote.currency.
const COMMODITY_CURRENCY = 'USD';

@Injectable()
export class DashboardService {
  constructor(
    private prisma: PrismaService,
    private market: MarketService,
    private house: HouseService,
    private insights: PerformanceInsightsService,
  ) {}

  /**
   * The house-level overview for ONE book of business.
   *
   * Every figure here is scoped to `market`: AUM, cash, client and holding
   * counts, movers, sector allocation and top holdings all describe the selected
   * book alone. The two books are deliberately never summed — they are
   * denominated in different currencies, and adding rupees to dollars without an
   * FX rate would produce a meaningless headline number.
   *
   * Holdings are reached through their client rather than filtered directly,
   * because market lives on Client: a holding's book is a property of whose
   * mandate it sits in, not of the ticker (the same ADR could in principle be
   * held either side).
   */
  async getOverview(market: Market = DEFAULT_MARKET, actor?: Actor) {
    // Ownership narrows all four reads to the caller's own book. Holdings and
    // cash reach it through the client relation, exactly as `market` does —
    // there is no owner column on Holding to keep in step.
    const ownScope = actor ? clientWhere(actor) : {};
    const [clients, stored, exposure] = await Promise.all([
      this.prisma.client.findMany({
        where: { ...ownScope, market },
        // Idle cash is read straight off the client records, so a balance
        // counts once regardless of how many positions the client holds.
        select: { id: true, name: true, cashBalance: true },
      }),
      this.prisma.holding.findMany({
        where: { client: { ...ownScope, market } },
      }),
      this.house.exposure(market, actor),
    ]);

    // Closed lots keep their row for the realized P&L they booked, but they are
    // not positions: counting them would inflate numHoldings and let a
    // sold-out name sit in top holdings at $0.
    const open = stored.filter((h) => Math.abs(h.quantity) > 1e-9);
    const live = await livePrices(this.market, open.map((h) => h.ticker), currencyForMarket(market));
    const holdings = open.map((h) => ({ ...h, marketValue: h.quantity * priceOf(h, live) }));
    // The same valuation the Holdings page, the Clients list and
    // /portfolio/summary make. AUM is securities AND the cash beside them, and
    // every weight on the dashboard divides by it, as the house exposure does.
    const { investedMarketValue: holdingsValue, cash: totalCash, totalAum: totalAUM } = valueBook(clients, open, live);
    const dayChanges = await this.dayChangesForTickers(holdings.map((h) => h.ticker), currencyForMarket(market));
    const movers = this.dailyMovers(holdings, dayChanges);

    return {
      // Echoed back so the UI formats this payload in the currency it was
      // actually computed in, rather than trusting its own selector state —
      // which can be a render ahead of the response it is labelling.
      market,
      currency: currencyForMarket(market),
      /** Holdings plus cash. */
      totalAUM,
      /** The securities alone, at live prices. */
      holdingsValue,
      // Cash the house holds across every client — deployable, not yet invested.
      // Already inside totalAUM: never add the two together.
      totalCash,
      numClients: clients.length,
      numHoldings: holdings.length,
      // movers is sorted best-to-worst. Split by sign so a flat/green day
      // can't list a riser under "losers" (and vice versa) just to fill three
      // slots — either card is allowed to come back short.
      topGainers: movers.filter((m) => m.changePercent > 0).slice(0, 3),
      topLosers: movers
        .filter((m) => m.changePercent < 0)
        .reverse()
        .slice(0, 3),
      // House-wide, not per-client: every client's holdings merged into one
      // book before grouping by sector, with ETFs exploded via look-through.
      sectorAllocation: exposure.data.sectors,
      // Same book, grouped by ticker instead of sector: one row per stock
      // regardless of how many clients hold it, ranked by combined market value.
      topHoldings: this.topHoldingsByTicker(holdings, totalAUM),
      // Per-client day change, weighted by each client's own holdings — reuses
      // the same day changes fetched for movers so this doesn't double the Yahoo calls.
      clientMovers: this.clientDailyMovers(holdings, clients, dayChanges),
    };
  }

  /** Year to date for every client in the caller's book, on that book's calendar. */
  async clientYtd(market: Market, actor: Actor): Promise<ClientYtd[]> {
    const clients = await this.prisma.client.findMany({
      where: { ...clientWhere(actor), market },
      select: { id: true, inceptionDate: true },
    });
    return this.insights.clientsYtd(clients, market);
  }

  /** Combines one ticker's positions across every client into a single ranked row. */
  private topHoldingsByTicker(
    holdings: Array<{ ticker: string; company: string; clientId: string; marketValue: number }>,
    totalAUM: number,
  ): TopHolding[] {
    const byTicker = new Map<string, { company: string; marketValue: number; clientIds: Set<string> }>();

    for (const h of holdings) {
      const entry = byTicker.get(h.ticker);
      if (entry) {
        entry.marketValue += h.marketValue;
        entry.clientIds.add(h.clientId);
      } else {
        byTicker.set(h.ticker, { company: h.company, marketValue: h.marketValue, clientIds: new Set([h.clientId]) });
      }
    }

    return [...byTicker.entries()]
      .map(([ticker, v]) => ({
        ticker,
        displayTicker: displaySymbol(ticker),
        company: v.company,
        marketValue: v.marketValue,
        weight: totalAUM > 0 ? v.marketValue / totalAUM : 0,
        numClients: v.clientIds.size,
      }))
      .sort((a, b) => b.marketValue - a.marketValue);
  }

  /**
   * Fetches the current session's move for every distinct ticker, once.
   *
   * Prices come back in the book's currency, both ends at today's rate, so the
   * percentage stays the security's own move and the values can be summed.
   */
  private async dayChangesForTickers(tickers: string[], book: string): Promise<Map<string, DayChange>> {
    const distinct = [...new Set(tickers)];
    const byTicker = new Map<string, DayChange>();
    await Promise.all(
      distinct.map(async (ticker) => {
        try {
          const change = await this.market.dayChange(ticker);
          if (!change) return;
          const native = await nativeCurrency(this.market, ticker);
          const rate = await spotRate(this.market, native, book);
          byTicker.set(
            ticker,
            rate === 1 ? change : { ...change, currentPrice: change.currentPrice * rate, priorClose: change.priorClose * rate },
          );
        } catch {
          // A ticker we can't price is left out of the map, and dailyMovers
          // drops it rather than showing a fabricated 0%.
        }
      }),
    );
    return byTicker;
  }

  /**
   * Day-over-day % change per ticker (the live price vs. the prior trading
   * day's close), ranked. One ticker held by multiple clients collapses
   * to a single row, so a widely-held name can't fill the board on its own.
   */
  private dailyMovers(
    holdings: Array<{ ticker: string; company: string; clientId: string; marketValue: number }>,
    dayChanges: Map<string, DayChange>,
  ): HoldingMover[] {
    // Collapse to one row per ticker. The % move belongs to the security, not
    // to any one client's lot, so multiple holders would otherwise produce
    // identical duplicate rows and crowd out genuinely different names.
    // marketValue is summed across holders to keep it house-wide, matching
    // how topHoldingsByTicker reports the same book.
    const byTicker = new Map<string, HoldingMover>();
    for (const h of holdings) {
      const existing = byTicker.get(h.ticker);
      if (existing) {
        existing.marketValue += h.marketValue;
        continue;
      }

      const change = dayChanges.get(h.ticker);
      if (!change) continue;
      byTicker.set(h.ticker, {
        ticker: h.ticker,
        displayTicker: displaySymbol(h.ticker),
        company: h.company,
        clientId: h.clientId,
        marketValue: h.marketValue,
        currentPrice: change.currentPrice,
        changePercent: change.changePercent,
      });
    }

    return [...byTicker.values()].sort((a, b) => b.changePercent - a.changePercent);
  }

  /**
   * Day-over-day % change per client, weighted by each holding's market value
   * (today's close vs. prior close), so a client's box mirrors a market
   * index's day change rather than a simple average across their tickers.
   * Clients with no priceable holdings (e.g. all-cash, or every ticker
   * missing two closes) are omitted rather than shown as a false 0%.
   */
  private clientDailyMovers(
    holdings: Array<{ ticker: string; clientId: string; marketValue: number; quantity: number }>,
    clients: Array<{ id: string; name: string }>,
    dayChanges: Map<string, DayChange>,
  ): ClientMover[] {
    const nameById = new Map(clients.map((c) => [c.id, c.name]));
    const byClient = new Map<string, { priorValue: number; currentValue: number }>();

    for (const h of holdings) {
      const change = dayChanges.get(h.ticker);
      if (!change) continue;

      const entry = byClient.get(h.clientId) ?? { priorValue: 0, currentValue: 0 };
      entry.priorValue += h.quantity * change.priorClose;
      entry.currentValue += h.quantity * change.currentPrice;
      byClient.set(h.clientId, entry);
    }

    return [...byClient.entries()]
      .map(([clientId, v]) => ({
        clientId,
        clientName: nameById.get(clientId) ?? 'Unknown',
        marketValue: v.currentValue,
        changePercent: v.priorValue !== 0 ? ((v.currentValue - v.priorValue) / v.priorValue) * 100 : 0,
      }))
      .sort((a, b) => b.changePercent - a.changePercent);
  }

  /**
   * Live daily and YTD % change for the selected book's indices, plus the
   * globally-quoted commodities.
   *
   * The Indian book tracks Nifty/Sensex where the US book tracks the S&P/Nasdaq,
   * so the strip is driven off MARKETS rather than a module constant. Each quote
   * carries its own currency because the two halves of the list disagree: the
   * indices follow the book, the commodities are always USD.
   */
  async marketOverview(market: Market = DEFAULT_MARKET): Promise<MarketQuote[]> {
    const def = MARKETS[market];
    const all = [
      ...def.indices.map((i) => ({ ...i, currency: def.currency })),
      ...def.commodities.map((c) => ({ ...c, currency: COMMODITY_CURRENCY })),
    ];
    const ytdBase = toIsoDate(new Date(Date.UTC(new Date().getUTCFullYear() - 1, 11, 31)));
    // A week of headroom before Dec 31 so a base date landing on a
    // holiday/weekend still has an earlier bar to walk back to.
    const from = toIsoDate(addDays(new Date(`${ytdBase}T00:00:00Z`), -7));

    return Promise.all(
      all.map(async (entry) => {
        try {
          // The YTD base still needs the full series, but the day change comes
          // from the quote metadata: a gap in the daily bars would otherwise
          // turn a multi-day move into today's headline number.
          const [bars, change] = await Promise.all([
            this.market.history(entry.symbol, from),
            this.market.dayChange(entry.symbol).catch((): DayChange | null => null),
          ]);
          const currentPrice =
            change?.currentPrice ?? (bars.length > 0 ? bars[bars.length - 1].close : null);
          const { dayChangePercent, ytdChangePercent } = changeFromBars(bars, ytdBase);
          return {
            ...entry,
            currentPrice,
            dayChangePercent: change ? change.changePercent : dayChangePercent,
            ytdChangePercent,
          };
        } catch {
          return { ...entry, currentPrice: null, dayChangePercent: null, ytdChangePercent: null };
        }
      }),
    );
  }
}

function changeFromBars(bars: DailyClose[], ytdBase: string): { dayChangePercent: number | null; ytdChangePercent: number | null } {
  if (bars.length === 0) return { dayChangePercent: null, ytdChangePercent: null };

  const last = bars[bars.length - 1];
  const prior = bars.length >= 2 ? bars[bars.length - 2] : null;

  // Last bar on/before the YTD base date — walks back through any
  // holiday/weekend the base itself lands on, same convention as watchlist.
  let base: DailyClose | null = null;
  for (const bar of bars) {
    if (bar.date <= ytdBase) base = bar;
    else break;
  }

  return {
    dayChangePercent: prior && prior.close !== 0 ? ((last.close - prior.close) / prior.close) * 100 : null,
    ytdChangePercent: base && base.close !== 0 ? ((last.close - base.close) / base.close) * 100 : null,
  };
}

function addDays(d: Date, n: number): Date {
  const copy = new Date(d);
  copy.setUTCDate(copy.getUTCDate() + n);
  return copy;
}

function daysAgo(n: number): Date {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() - n);
  return d;
}

function toIsoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}
