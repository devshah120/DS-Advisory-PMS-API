import { livePriceInBook } from '../market/book-price';
import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { HoldingsService } from '../holdings/holdings.service';
import { IsinResolverService } from '../holdings/contract-note/isin-resolver.service';
import { MarketService } from '../market/market.service';
import { TransactionsService } from '../transactions/transactions.service';
import { HoldingsAsOf, parseAsOfDate } from '../portfolio-reconstruction/holdings-as-of';
import { DEFAULT_MARKET, Market, currencyForMarket, normalizeSymbol } from '../common/market-scope';
import {
  IMPORT_CUTOVER_DATE,
  JUN30_REBASE_DATE,
  isBulkImportClient,
} from '../analytics/calculators/flows';
import { CLOSED_POSITION_EPSILON } from '../holdings/ledger-replay';
import { isMutualFundSymbol } from '../common/asset-class';
import { Actor } from '../common/ownership-scope';
import {
  ReconciliationAdjustmentDto,
  ReconciliationContextDto,
  ReconciliationTradeDto,
} from './dto/reconciliation.dto';

/** Two letters, nine alphanumerics, one check digit. */
const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}\d$/;

/**
 * Most statements quote fewer than this many securities Orbit360 does not hold. The
 * cap stops a whole-family eCAS uploaded against the wrong client from turning
 * into hundreds of Yahoo calls.
 */
const MAX_QUOTES = 80;
const QUOTE_CONCURRENCY = 6;

export interface ReconciliationBookPosition {
  ticker: string;
  displayTicker: string;
  company: string;
  isin: string | null;
  /** Shares in the replayed book at the close of the date. */
  quantity: number;
  closingPrice: number;
  priceDate: string | null;
  priceStatus: HoldingsAsOf['positions'][number]['priceStatus'];
  marketValue: number;
}

export interface ReconciliationContext {
  clientId: string;
  clientName: string;
  market: Market;
  currency: string;
  asOfDate: string;
  positions: ReconciliationBookPosition[];
  /**
   * What the Holdings page shows today, by ticker. It can differ from the
   * replay: a few positions' stored rows do not sum to their ledger. The UI
   * discloses the difference rather than choosing one figure.
   */
  storedQuantities: Record<string, number>;
  /** ISIN on the statement → the symbol Orbit360 trades it under. */
  symbolByIsin: Record<string, string>;
  /** Normalised statement ticker → qualified symbol (RELIANCE → RELIANCE.NS). */
  symbolByTicker: Record<string, string>;
  /** Live quote and name for statement securities the book does not hold. */
  quotes: Record<string, { price: number | null; company: string }>;
  priceExceptions: HoldingsAsOf['priceExceptions'];
}

/**
 * Why a row of this date would be ignored by the replay, or null when it counts.
 * A fix that does not show up in the next reconciliation is worse than none:
 * the user believes the gap is closed, but every return figure still runs on
 * the old ledger.
 *
 * Every book opens on the 30-June close (rows on or before it are
 * pre-baseline). A bulk-imported book also reads its 1-July BUYs as the
 * opening import.
 */
export function replayProblem(
  date: Date,
  type: 'BUY' | 'SELL' | 'BONUS',
  baselineDate: Date | null | undefined,
): string | null {
  if (date.getTime() <= JUN30_REBASE_DATE.getTime()) {
    return 'Every book opens on the 30 June 2026 close. Date the entry 1 July 2026 or later.';
  }
  if (baselineDate && date.getTime() <= baselineDate.getTime()) {
    return `This book's baseline is ${baselineDate.toISOString().slice(0, 10)}. Date the entry after it.`;
  }
  if (type === 'BUY' && isBulkImportClient({ baselineDate }) && date.getTime() <= IMPORT_CUTOVER_DATE.getTime()) {
    return 'This book was bulk-imported, so a 1 July BUY is read as part of the opening import. Date the purchase 2 July 2026 or later.';
  }
  return null;
}

/**
 * Lines a broker or depository statement up with the Orbit360 book.
 *
 * The comparison itself runs in the browser (reconciliationEngine.ts), on the
 * rows it parsed from the upload. This service supplies what only the server
 * can: the book replayed to the statement date, the ISINs behind Orbit360's
 * symbols, and quotes for securities the book does not hold. It also books
 * the fixes. Each fix goes through a write path that moves the ledger and
 * the stored Holding together.
 */
@Injectable()
export class ReconciliationService {
  private readonly logger = new Logger(ReconciliationService.name);

  constructor(
    private prisma: PrismaService,
    private holdings: HoldingsService,
    private isins: IsinResolverService,
    private market: MarketService,
    private transactions: TransactionsService,
  ) {}

  async context(clientId: string, dto: ReconciliationContextDto, actor: Actor): Promise<ReconciliationContext> {
    const date = parseAsOfDate(dto.date);
    // Checks the caller may see this client before anything else is read.
    const asOf = await this.holdings.getPortfolioAsOfDate(clientId, date, actor);

    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { name: true, market: true },
    });
    const market = ((client?.market as Market) ?? DEFAULT_MARKET) as Market;

    const stored = await this.prisma.holding.findMany({
      where: { clientId, quantity: { gt: CLOSED_POSITION_EPSILON } },
      select: { ticker: true, quantity: true },
    });

    const held = asOf.positions.map((p) => p.ticker);
    const heldSet = new Set(held);
    const statementIsins = [...new Set(dto.isins.map((i) => i.trim().toUpperCase()).filter((i) => ISIN_RE.test(i)))];

    // ── ISINs on both sides ──────────────────────────────────────────────
    // InstrumentProfile covers the US book. NSE's masters cover India.
    const isinBySymbol = new Map<string, string>();
    const symbolByIsin = new Map<string, string>();

    const profiles = await this.prisma.instrumentProfile.findMany({
      where: { OR: [{ symbol: { in: held } }, { isin: { in: statementIsins } }] },
      select: { symbol: true, isin: true },
    });
    for (const p of profiles) {
      if (!p.isin) continue;
      if (heldSet.has(p.symbol)) isinBySymbol.set(p.symbol, p.isin.toUpperCase());
    }

    // A fund is held under its ISIN, so it is its own identifier.
    for (const t of held) if (isMutualFundSymbol(t)) isinBySymbol.set(t, t.toUpperCase());

    if (market === 'INDIA') {
      const described = await this.isins.describe(held.filter((t) => !isinBySymbol.has(t)));
      for (const [symbol, sec] of described) isinBySymbol.set(symbol, sec.isin.toUpperCase());
    }

    // A statement ISIN the book already holds maps to the book's own symbol.
    // This keeps a .BO holding matched to itself rather than its NSE twin.
    for (const [symbol, isin] of isinBySymbol) {
      if (!symbolByIsin.has(isin)) symbolByIsin.set(isin, symbol);
    }
    for (const p of profiles) {
      const isin = p.isin?.toUpperCase();
      if (isin && !symbolByIsin.has(isin)) symbolByIsin.set(isin, p.symbol);
    }

    if (market === 'INDIA') {
      // An INF… ISIN is an ETF when NSE lists it and a fund when it does not.
      // Yahoo knows neither by ISIN, so asking it only adds a timeout per row.
      const unresolved = statementIsins.filter((i) => !symbolByIsin.has(i) && i.startsWith('IN'));
      const inf = unresolved.filter(isMutualFundSymbol);
      const listed = await this.isins.listed(inf);
      for (const i of inf) symbolByIsin.set(i, listed.get(i) ?? i);
      const shares = unresolved.filter((i) => !isMutualFundSymbol(i));
      if (shares.length > 0) {
        const resolved = await this.isins.resolve(shares);
        for (const [isin, symbol] of resolved) symbolByIsin.set(isin, symbol);
      }
    }

    // ── Tickers without an ISIN ──────────────────────────────────────────
    const symbolByTicker = new Map<string, string>();
    for (const raw of dto.symbols) {
      const t = raw.trim().toUpperCase();
      if (t) symbolByTicker.set(t, normalizeSymbol(t, market));
    }

    // ── Quotes for what the book does not hold ───────────────────────────
    const wanted = [
      ...new Set([
        ...statementIsins.map((i) => symbolByIsin.get(i)).filter((s): s is string => !!s),
        ...symbolByTicker.values(),
      ]),
    ].filter((s) => !heldSet.has(s));
    if (wanted.length > MAX_QUOTES) {
      this.logger.warn(`Reconciliation for ${clientId}: quoting ${MAX_QUOTES} of ${wanted.length} unheld securities`);
    }
    const quotes = await this.quote(wanted.slice(0, MAX_QUOTES), market);

    return {
      clientId,
      clientName: client?.name ?? '',
      market,
      currency: currencyForMarket(market),
      asOfDate: asOf.asOfDate,
      positions: asOf.positions.map((p) => ({
        ticker: p.ticker,
        displayTicker: p.displayTicker,
        company: p.company,
        isin: isinBySymbol.get(p.ticker) ?? null,
        quantity: p.quantity,
        closingPrice: p.closingPrice,
        priceDate: p.priceDate,
        priceStatus: p.priceStatus,
        marketValue: p.marketValue,
      })),
      storedQuantities: Object.fromEntries(stored.map((h) => [h.ticker, h.quantity])),
      symbolByIsin: Object.fromEntries(statementIsins.filter((i) => symbolByIsin.has(i)).map((i) => [i, symbolByIsin.get(i)!])),
      symbolByTicker: Object.fromEntries(symbolByTicker),
      quotes,
      priceExceptions: asOf.priceExceptions,
    };
  }

  /** Books a missing BUY or SELL through the Add Position path (Holding + ledger row). */
  async recordTrade(clientId: string, dto: ReconciliationTradeDto, actor: Actor) {
    const market = await this.marketOf(clientId);
    const date = this.tradeDate(dto.date);
    await this.assertReplayable(clientId, date, dto.side);
    return this.holdings.recordTrade(
      {
        clientId,
        market,
        symbol: dto.symbol,
        side: dto.side,
        quantity: dto.quantity,
        amount: dto.amount,
        date,
        reference: dto.reference,
      },
      actor,
    );
  }

  /** Books shares received at no cost as a BONUS row, moving the Holding by the same delta. */
  async recordAdjustment(clientId: string, dto: ReconciliationAdjustmentDto, actor: Actor) {
    const market = await this.marketOf(clientId);
    const date = this.tradeDate(dto.date);
    await this.assertReplayable(clientId, date, 'BONUS');
    const ticker = normalizeSymbol(dto.symbol.toUpperCase(), market);

    // Only used when the book has never held the symbol. A failed lookup
    // still books the shares; the position is then classified later.
    let profile: Awaited<ReturnType<MarketService['lookup']>> | undefined;
    try {
      const hit = await this.market.lookup(ticker, market);
      profile = { ...hit, currentPrice: await livePriceInBook(this.market, ticker, currencyForMarket(market), market) };
    } catch (error) {
      this.logger.warn(`Adjustment lookup failed for ${ticker}: ${(error as Error).message}`);
    }

    return this.transactions.createShareAdjustment(
      {
        clientId,
        ticker,
        quantity: dto.quantity,
        date,
        description: dto.description?.trim() || `Reconciliation adjustment +${dto.quantity} ${ticker}`,
        reference: dto.reference,
        profile,
      },
      actor,
    );
  }

  // ── Helpers ─────────────────────────────────────────────────────────────

  private async marketOf(clientId: string): Promise<Market> {
    const client = await this.prisma.client.findUnique({ where: { id: clientId }, select: { market: true } });
    // Ownership is proved by the write path itself (create / createShareAdjustment).
    return ((client?.market as Market) ?? DEFAULT_MARKET) as Market;
  }

  /** A calendar day as midnight UTC, the convention the as-of replay bounds by. */
  private tradeDate(value: string): Date {
    const day = value.slice(0, 10);
    const date = new Date(`${day}T00:00:00.000Z`);
    if (Number.isNaN(date.getTime())) throw new BadRequestException('A valid date is required');
    return date;
  }

  /** Refuses a date the replay would silently ignore. See replayProblem. */
  private async assertReplayable(clientId: string, date: Date, type: 'BUY' | 'SELL' | 'BONUS') {
    const baseline = await this.prisma.portfolioBaseline.findUnique({
      where: { clientId },
      select: { baselineDate: true },
    });
    const problem = replayProblem(date, type, baseline?.baselineDate);
    if (problem) throw new BadRequestException(problem);
  }

  private async quote(
    symbols: string[],
    market: Market,
  ): Promise<Record<string, { price: number | null; company: string }>> {
    const out: Record<string, { price: number | null; company: string }> = {};
    let next = 0;
    const worker = async () => {
      while (next < symbols.length) {
        const symbol = symbols[next++];
        try {
          const hit = await this.market.lookup(symbol, market);
          const price = await livePriceInBook(this.market, symbol, currencyForMarket(market), market);
          out[symbol] = { price: price ?? null, company: hit.company };
        } catch {
          // Unknown to Yahoo: the row still reconciles, it just has no value impact.
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(QUOTE_CONCURRENCY, symbols.length) }, worker));
    return out;
  }
}
