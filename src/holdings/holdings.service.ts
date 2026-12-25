import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { assertLedgerWritesAllowed } from '../corporate-actions/demerger-lock';
import { SecurityMasterService } from '../services/securityMasterService';
import { PricingMode, effectivePricingMode, isMissingName, isParOnly } from '../common/security-master';

/**
 * What the holdings read adds to each row from the price lookup and the
 * security master: the Needs Review badge, the pre-export check and the
 * exports' Cap/Type column all read these.
 */
export interface SecurityFlags {
  /** No provider priced it on this read; the row carries its last stored price. */
  priceFetchFailed: boolean;
  pricingMode: PricingMode;
  instrumentType: string | null;
  assetCategory: string | null;
  isManualOverride: boolean;
}
import * as XLSX from 'xlsx';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { MarketService, QuoteUnavailableError } from '../market/market.service';
import { bookKey, livePriceInBook } from '../market/book-price';
import { bookCurrencyOf } from '../common/trade-currency';
import { NativeColumns, editNativeTrade, nativeTrade } from './native-trade';
import { MISCELLANEOUS, isUnclassified } from '../common/sectors';
import { PortfolioReconstructionService } from '../portfolio-reconstruction/portfolio-reconstruction.service';
import { HoldingsAsOf, buildHoldingsAsOf } from '../portfolio-reconstruction/holdings-as-of';
import { CreateHoldingDto } from './dto/create-holding.dto';
import { UpdateHoldingDto } from './dto/update-holding.dto';
import { UpdateLotDto } from './dto/update-lot.dto';
import { BulkImportRowResult, BulkImportSummary } from './dto/bulk-import-result.dto';
import {
  CLOSED_POSITION_EPSILON,
  POSITION_MOVING_TYPES,
  derive,
  istDay,
  replayLots,
} from './ledger-replay';
import {
  DEFAULT_MARKET,
  Market,
  currencyForMarket,
  marketForSymbol,
  normalizeSymbol,
} from '../common/market-scope';
import {
  Actor,
  assertCanAccessClient,
  clientWhere,
  relatedClientWhere,
} from '../common/ownership-scope';

/**
 * The bulk-import sheet, in the order the columns appear in the sample workbook.
 *
 * This is deliberately the trade blotter a manager already keeps — what was
 * done, when, for whom, in what size — and nothing else. Every other field a
 * holding needs (company, sector, industry, country, exchange, theme, live
 * price) is resolved from the ticker at import time, exactly as the Add
 * Position screen auto-fills them from the same market lookup.
 *
 * Keeping this list as the single source of truth means the generated sample
 * and the parser can never drift apart.
 */
const IMPORT_COLUMNS: { header: string; key: string; width: number }[] = [
  { header: 'Action', key: 'action', width: 10 },
  { header: 'Date', key: 'date', width: 14 },
  { header: 'Client Name', key: 'clientName', width: 22 },
  { header: 'Symbol', key: 'symbol', width: 12 },
  { header: 'Quantity', key: 'quantity', width: 12 },
  { header: 'Amount Invested', key: 'amountInvested', width: 18 },
];

/**
 * Accepted spellings for each column, normalised to lowercase alphanumerics.
 * A manager's own blotter says "Scrip" or "Trade Date" as readily as "Symbol"
 * or "Date", and rejecting the file over a synonym would be needless friction.
 */
const COLUMN_ALIASES: Record<string, string[]> = {
  action: ['action', 'type', 'side', 'transactiontype', 'buysell'],
  date: ['date', 'transactiondate', 'tradedate', 'dateoftransaction'],
  clientName: ['clientname', 'client', 'name', 'clientaccount', 'account'],
  symbol: ['symbol', 'ticker', 'scrip', 'stock', 'security'],
  quantity: ['quantity', 'qty', 'shares', 'units'],
  amountInvested: [
    'amountinvested',
    'amount',
    'investedamount',
    'value',
    'consideration',
    'netamount',
    'totalamount',
  ],
};

const normaliseHeader = (h: string) => h.toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Maps a raw sheet row onto our canonical keys via COLUMN_ALIASES, so the rest
 * of the parser never has to care what the user titled their columns.
 */
function canonicalise(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [rawHeader, value] of Object.entries(raw)) {
    const norm = normaliseHeader(rawHeader);
    const key = Object.keys(COLUMN_ALIASES).find((k) =>
      COLUMN_ALIASES[k].includes(norm),
    );
    // First match wins: a sheet with both "Amount" and "Amount Invested"
    // shouldn't have the blank one overwrite the populated one.
    if (key && out[key] === undefined) out[key] = value;
  }
  return out;
}

/** Reads a spreadsheet cell as a finite number, or null if it isn't one. */
function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  // Currency symbols, thousands separators and a trailing minus or bracketed
  // negative are all things a real blotter contains.
  const cleaned = String(value)
    .replace(/[,\s$₹€£]/g, '')
    .replace(/^\((.*)\)$/, '-$1')
    .trim();
  const n = typeof value === 'number' ? value : Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

function toText(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const s = String(value).trim();
  return s === '' ? undefined : s;
}

/**
 * Reads the Action column as a trade direction.
 *
 * Only buys and sells are positions; anything else in a blotter (dividends,
 * cash movements) belongs on the Transactions screen, so it is rejected here
 * rather than being silently coerced into a trade.
 */
function toSide(value: unknown): 'BUY' | 'SELL' {
  const s = toText(value)?.toUpperCase();
  if (!s) throw new Error('Action is required (Buy or Sell)');
  if (['BUY', 'B', 'PURCHASE', 'BOUGHT'].includes(s)) return 'BUY';
  if (['SELL', 'S', 'SALE', 'SOLD'].includes(s)) return 'SELL';
  throw new Error(`Action must be Buy or Sell, got "${s}"`);
}

/**
 * Reads the Date column into a Date.
 *
 * Excel hands back a serial number for a real date cell and a string for a
 * text-formatted one. The string case is read day-first (20-07-2026 is the
 * 20th of July), because that is how the sample is written and how the
 * managers using it write dates; month-first parsing would silently mis-date
 * every trade before the 13th of a month.
 */
function toDate(value: unknown): Date {
  if (value === null || value === undefined || value === '') {
    throw new Error('Date is required');
  }

  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error('Date is not a valid date');
    return value;
  }

  // Excel serial: days since 1899-12-30, read as UTC midnight.
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = Math.round((value - 25569) * 86400 * 1000);
    const d = new Date(ms);
    if (Number.isNaN(d.getTime())) throw new Error(`Could not read "${value}" as a date`);
    return d;
  }

  const s = String(value).trim();

  const dmy = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (dmy) {
    const [, dd, mm, yyyy] = dmy;
    const d = new Date(Date.UTC(+yyyy, +mm - 1, +dd));
    // Rejects 31-02-2026 rather than letting JS roll it into March.
    if (d.getUTCMonth() !== +mm - 1 || d.getUTCDate() !== +dd) {
      throw new Error(`"${s}" is not a real calendar date`);
    }
    return d;
  }

  const ymd = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (ymd) {
    const [, yyyy, mm, dd] = ymd;
    const d = new Date(Date.UTC(+yyyy, +mm - 1, +dd));
    if (d.getUTCMonth() !== +mm - 1 || d.getUTCDate() !== +dd) {
      throw new Error(`"${s}" is not a real calendar date`);
    }
    return d;
  }

  const parsed = new Date(s);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Could not read "${s}" as a date — use DD-MM-YYYY`);
  }
  return parsed;
}

/**
 * Open positions only — what the client actually still owns.
 *
 * A sold-out holding keeps its DB row on purpose: it carries the realizedPnL
 * that the sale booked, and deleting it would erase the gain from the record.
 * But it is no longer a *holding*, so it must not reach the holdings table, the
 * exports, or any exposure/allocation rollup built off them. Filtering on read
 * keeps that distinction in one place rather than asking every caller to
 * remember it.
 */
function openOnly<T extends { quantity: number }>(holdings: T[]): T[] {
  return holdings.filter((h) => Math.abs(h.quantity) > CLOSED_POSITION_EPSILON);
}

/** What the bulk import compares a blotter row against to spot a re-upload. */
type LedgerTrade = { ticker: string | null; type: string; quantity: number | null; date: Date };

@Injectable()
export class HoldingsService {
  private readonly logger = new Logger(HoldingsService.name);

  constructor(
    private prisma: PrismaService,
    private market: MarketService,
    private reconstruction: PortfolioReconstructionService,
    // Optional so the specs that build this service by hand still can.
    @Optional() private securityMaster?: SecurityMasterService,
    @Optional() private audit?: AuditService,
  ) {}

  /**
   * Proves the caller owns the mandate a write names, before anything is
   * persisted into it. NotFound (not Forbidden) for the usual reason — see
   * common/ownership-scope.ts.
   */
  private async assertOwnsClient(clientId: string, actor: Actor): Promise<{ book: string }> {
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { id: true, ownerId: true, market: true },
    });
    assertCanAccessClient(actor, client);
    return { book: bookCurrencyOf(client) };
  }

  /**
   * Overlays each holding's stored `currentPrice`/`marketValue`/`unrealizedPnL`
   * with a live quote. The DB row stays untouched (it's the cost-basis ledger,
   * not a price cache) — this only affects what a read returns. One ticker
   * lookup per distinct symbol, shared across every client holding it, and a
   * failed quote just falls back to the last stored price rather than failing
   * the whole list.
   */
  private async withLivePrices<T extends { ticker: string; quantity: number; averageCost: number; currentPrice: number; company: string; sector: string; industry: string; client?: { market?: unknown } }>(
    holdings: T[],
    /** The mandate's currency, for rows read without their client. */
    clientBook?: string,
  ): Promise<Array<T & SecurityFlags>> {
    const tickers = [...new Set(holdings.map((h) => h.ticker))];
    // Priced per book as well as per symbol: the stored cost is in the book's
    // currency, so the price it is compared with has to be too.
    const bookOf = (h: T) => clientBook ?? bookCurrencyOf(h.client ?? { market: marketForSymbol(h.ticker) });
    const wanted = new Map(holdings.map((h) => [bookKey(h.ticker, bookOf(h)), { ticker: h.ticker, book: bookOf(h) }]));
    const quotes = new Map<string, number>();
    const failed = new Set<string>();

    await Promise.all(
      [...wanted].map(async ([key, { ticker, book }]) => {
        try {
          // Stored tickers are fully qualified, so the book is read off the
          // symbol's own suffix — no caller-supplied hint is needed here. A
          // MANUAL_PRICE / PAR_FIXED security is answered by the master here
          // (MarketService.lookup), so a price of 0 reaches the row like any quote.
          const price = await livePriceInBook(this.market, ticker, book, marketForSymbol(ticker));
          if (price !== undefined) quotes.set(key, price);
          else failed.add(ticker);
        } catch (error) {
          // Only a definite "no such symbol" marks the row. Yahoo refusing this
          // read (QuoteUnavailableError) says nothing about the security: the
          // stored price stands and the row is not flagged Needs Review.
          if (!(error instanceof QuoteUnavailableError)) failed.add(ticker);
          this.logger.warn(`Live price lookup failed for ${ticker}: ${(error as Error).message}`);
        }
      }),
    );

    // A symbol no provider could price is handed to OpenFIGI in the
    // background (a CUSIP Yahoo has never heard of); the read does not wait.
    for (const ticker of failed) this.securityMaster?.resolveInBackground(ticker);
    // A CUSIP never fails its quote (it is valued at par, see isParOnly), so
    // one still carrying its code as its name is sent to OpenFIGI here instead.
    for (const h of holdings) {
      if (isParOnly(h.ticker) && isMissingName(h.company, h.ticker)) this.securityMaster?.resolveInBackground(h.ticker);
    }

    const masters = (await this.securityMaster?.overlays(tickers).catch((): null => null)) ?? new Map();

    return holdings.map((h) => {
      const m = masters.get(h.ticker);
      const flags: SecurityFlags = {
        // The stored price is still shown, but the row says it is not live, so
        // the Needs Review badge and the pre-export check can flag it.
        priceFetchFailed: failed.has(h.ticker),
        pricingMode: effectivePricingMode(h.ticker, m?.pricingMode),
        instrumentType: m?.instrumentType ?? null,
        assetCategory: m?.assetCategory ?? null,
        isManualOverride: !!m?.isManualOverride,
      };
      // A person's name and sector outrank the row's cached copy — including
      // on another manager's rows, which the save did not mirror onto.
      const named = m?.isManualOverride ? { company: m.company, sector: m.sector, industry: m.industry } : {};
      const livePrice = quotes.get(bookKey(h.ticker, bookOf(h)));
      // No live quote: the stored price times the quantity held NOW, as every
      // other screen values it. The stored marketValue can predate either.
      if (livePrice == null) {
        return { ...h, ...named, ...flags, ...derive(h.quantity, h.averageCost, h.currentPrice) };
      }
      return {
        ...h,
        ...named,
        ...flags,
        currentPrice: livePrice,
        ...derive(h.quantity, h.averageCost, livePrice),
      };
    });
  }

  /**
   * Records a buy or a sell against a client's position in a ticker.
   *
   * A negative quantity is a sell. Buys fold into the existing lot at the
   * weighted-average cost across both the old and new amounts invested; sells
   * only draw the position down, leaving averageCost untouched, so realised
   * gains never distort the basis of the remaining shares.
   */
  /**
   * Records a trade: it moves the position *and* writes the matching ledger
   * row, because a position that no transaction explains is invisible to the
   * Transactions screen and — more importantly — to XIRR, which reads its cash
   * flows straight out of the ledger. The two writes live together here so
   * every caller gets both; no caller should be writing a Transaction for a
   * trade itself.
   */
  async create(
    createHoldingDto: CreateHoldingDto,
    actor: Actor,
    /** A transaction the caller has open. The position and its ledger row then commit with it. */
    db: Prisma.TransactionClient = this.prisma,
  ) {
    const {
      clientId,
      marketValue: _ignored,
      date: tradeDate,
      amountInvested: baseAmount,
      reference,
      tradeCurrency,
      amountNative,
      fxRateToBase,
      ...rest
    } = createHoldingDto;

    // The mandate is named in the payload, so prove the caller owns it before
    // writing a position (and its paired transaction) into that book.
    const { book } = await this.assertOwnsClient(clientId, actor);

    // A trade in another currency: its cost in the book's own is worked out
    // here from the native amount and the trade-date rate, never taken from
    // the caller, so the ledger's three figures always multiply out.
    const native = nativeTrade({ tradeCurrency, amountNative, fxRateToBase }, rest.quantity, book);
    const amountInvested = native?.amount ?? baseAmount;
    const data =
      native && rest.quantity > 0 ? { ...rest, averageCost: native.amount / rest.quantity } : rest;
    const { ticker, quantity, averageCost, currentPrice } = data;

    // Every trade path (Add Position, bulk import, contract notes) lands here,
    // so this one check keeps them all out of a booked demerger's window.
    await assertLedgerWritesAllowed(this.prisma, [
      { ticker, type: quantity < 0 ? 'SELL' : 'BUY', date: tradeDate ? new Date(tradeDate) : new Date() },
    ]);

    if (quantity === 0) {
      throw new BadRequestException('Quantity must be non-zero');
    }

    const existing = await db.holding.findUnique({
      where: { clientId_ticker: { clientId, ticker } },
    });

    // The securities master (InstrumentProfile) outranks the trade-time lookup:
    // a symbol classified once — by hand or by sectorClassifierService — must
    // land in the same sector for the next client who buys it, and Yahoo
    // returns nothing at all for an Indian ETF. Only consulted for a new row.
    const master = existing
      ? null
      : await this.prisma.instrumentProfile.findUnique({
          where: { symbol: ticker },
          select: { sector: true, industry: true },
        });
    // A Miscellaneous master is no better than the lookup, so it does not win.
    const masterSector =
      master && !isUnclassified(master.sector) && master.sector !== MISCELLANEOUS ? master : null;

    const classified = {
      ...data,
      // Yahoo leaves these blank for ETFs and indices, but the schema (and the
      // sector-exposure grouping) expect a value.
      sector: masterSector?.sector || data.sector?.trim() || 'Unclassified',
      industry:
        (masterSector && !isUnclassified(masterSector.industry) ? masterSector.industry : '') ||
        data.industry?.trim() ||
        'Unclassified',
      country: data.country?.trim() || 'Unknown',
      exchange: data.exchange?.trim() || 'Unknown',
    };

    if (!existing) {
      if (quantity < 0) {
        throw new BadRequestException(`No open position in ${ticker} to sell`);
      }
      const created = await db.holding.create({
        data: {
          ...classified,
          ...derive(quantity, averageCost, currentPrice),
          ...(native
            ? { tradeCurrency: native.columns.tradeCurrency, averageCostNative: native.columns.priceNative }
            : {}),
          client: { connect: { id: clientId } },
        },
      });
      return this.withLedgerRow(created, null, {
        clientId,
        ticker,
        quantity,
        averageCost,
        currentPrice,
        tradeDate,
        amountInvested,
        reference,
        native: native?.columns,
      }, db);
    }

    const rawQuantity = existing.quantity + quantity;
    if (rawQuantity < -CLOSED_POSITION_EPSILON) {
      throw new BadRequestException(
        `Cannot sell ${Math.abs(quantity)} shares of ${ticker}; only ${existing.quantity} held`,
      );
    }

    // Selling the whole lot must land on a clean zero. Fractional quantities
    // mean `held - sold` can leave dust (7e-15) instead, and that dust is
    // exactly what keeps a fully-exited name rendering as a $0.00 position.
    // Snapping here closes it at the source rather than relying on every
    // reader to filter it out afterwards.
    const newQuantity = Math.abs(rawQuantity) < CLOSED_POSITION_EPSILON ? 0 : rawQuantity;

    let newAverageCost = existing.averageCost;
    let realizedPnL = existing.realizedPnL;

    if (quantity > 0) {
      // Weighted average across the existing and incoming amounts invested.
      const totalInvested = existing.averageCost * existing.quantity + averageCost * quantity;
      newAverageCost = totalInvested / newQuantity;
    } else {
      // Sold shares realise (proceeds - basis given up) and leave averageCost
      // alone, so the remaining shares keep the basis they were bought at.
      //
      // Proceeds come from the amount the caller actually transacted; falling
      // back to currentPrice only when none was supplied. Pricing the sale off
      // currentPrice regardless would book a gain against the last close rather
      // than the fill, and a back-dated sell — where currentPrice is today's
      // quote and the trade happened weeks ago — would realise a number that
      // never occurred.
      const soldQuantity = Math.abs(quantity);
      const proceeds = amountInvested ?? soldQuantity * currentPrice;
      realizedPnL += proceeds - existing.averageCost * soldQuantity;
    }

    // Closing the position out entirely resets the basis rather than leaving a stale one.
    if (newQuantity === 0) newAverageCost = 0;

    // The native cost follows the same average-cost rule, but only while every
    // lot in it is known in one currency. Otherwise it is unknown, and says so.
    const nativeCost: { tradeCurrency?: string; averageCostNative?: number | null } = {};
    if (newQuantity === 0) {
      if (existing.averageCostNative != null) nativeCost.averageCostNative = null;
    } else if (quantity > 0 && (native || existing.averageCostNative != null)) {
      const heldNative =
        existing.quantity <= CLOSED_POSITION_EPSILON
          ? 0
          : existing.averageCostNative != null && existing.tradeCurrency === native?.columns.tradeCurrency
            ? existing.averageCostNative * existing.quantity
            : null;
      nativeCost.averageCostNative =
        native && heldNative !== null ? (heldNative + native.columns.amountNative) / newQuantity : null;
      if (native) nativeCost.tradeCurrency = native.columns.tradeCurrency;
    }

    const updated = await db.holding.update({
      where: { id: existing.id },
      data: {
        ...classified,
        quantity: newQuantity,
        averageCost: newAverageCost,
        currentPrice,
        realizedPnL,
        ...derive(newQuantity, newAverageCost, currentPrice),
        ...nativeCost,
      },
    });

    return this.withLedgerRow(updated, existing, {
      clientId,
      ticker,
      quantity,
      averageCost,
      currentPrice,
      tradeDate,
      amountInvested,
      reference,
      native: native?.columns,
    }, db);
  }

  /**
   * Writes the ledger row for a position change that has already been applied.
   *
   * Without a transaction from the caller, an unwritable ledger row undoes the
   * position change by hand rather than leaving the blotter and the book
   * disagreeing. Inside one, the failure aborts both writes, and a write by
   * hand on the aborted transaction would only hide the real error. `before` is
   * the pre-change holding, or null when the position was newly created.
   */
  private async withLedgerRow<T extends { id: string }>(
    holding: T,
    before: Record<string, unknown> | null,
    trade: {
      clientId: string;
      ticker: string;
      quantity: number;
      averageCost: number;
      currentPrice: number;
      tradeDate?: string;
      amountInvested?: number;
      reference?: string;
      native?: NativeColumns;
    },
    db: Prisma.TransactionClient,
  ): Promise<T> {
    const isSell = trade.quantity < 0;
    const absQuantity = Math.abs(trade.quantity);

    // The cash the trade moved. On a sell this is the proceeds, and it is what
    // XIRR reads as money coming out of the portfolio — so it has to be the
    // amount actually transacted, not a quantity x last-close estimate.
    const amount =
      trade.amountInvested ??
      absQuantity * (isSell ? trade.currentPrice : trade.averageCost);

    // Booked at the per-share price the cash implies, so price x quantity and
    // amount can never disagree on the blotter.
    const price = absQuantity > 0 ? amount / absQuantity : 0;

    try {
      await db.transaction.create({
        data: {
          clientId: trade.clientId,
          ticker: trade.ticker,
          type: isSell ? 'SELL' : 'BUY',
          quantity: absQuantity,
          price,
          amount,
          date: trade.tradeDate ? new Date(trade.tradeDate) : new Date(),
          description: `${isSell ? 'Sell' : 'Buy'} ${absQuantity} ${trade.ticker}`,
          reference: trade.reference,
          ...(trade.native ?? {}),
        },
      });
    } catch (error) {
      if (db !== this.prisma) throw error;
      if (before) {
        // Prisma rejects the immutable keys in an update payload, so restore
        // only the mutable snapshot of the position.
        const { id: _id, clientId: _c, createdAt: _ca, updatedAt: _ua, ...restorable } = before;
        await this.prisma.holding.update({ where: { id: holding.id }, data: restorable });
      } else {
        await this.prisma.holding.delete({ where: { id: holding.id } });
      }
      throw new BadRequestException(
        `Trade not recorded — could not write the transaction: ${(error as Error).message}`,
      );
    }

    return holding;
  }

  /**
   * Every open position, optionally narrowed to one book of business.
   *
   * Scoped through the client relation rather than the ticker, because market is
   * a property of the mandate — see the note on Client.market in schema.prisma.
   */
  async findAll(market?: Market, actor?: Actor) {
    // Ownership and market are both properties of the MANDATE, so both are
    // expressed on the same `client` relation rather than on the holding.
    const clientFilter = {
      ...(market ? { market } : {}),
      ...(actor ? clientWhere(actor) : {}),
    };
    const holdings = await this.prisma.holding.findMany({
      where: Object.keys(clientFilter).length ? { client: clientFilter } : {},
      include: {
        client: true,
      },
    });
    return this.withLivePrices(openOnly(holdings));
  }

  async findByClient(clientId: string, actor: Actor) {
    const holdings = await this.prisma.holding.findMany({
      where: { clientId, ...relatedClientWhere(actor) },
    });
    return this.withLivePrices(openOnly(holdings), await this.bookOf(clientId));
  }

  /** The currency a client's costs and valuations are kept in. Callers scope ownership themselves. */
  private async bookOf(clientId: string): Promise<string> {
    return bookCurrencyOf(await this.prisma.client.findUnique({ where: { id: clientId }, select: { market: true } }));
  }

  findOne(id: string, actor: Actor) {
    // findFirst, not findUnique: only findFirst accepts the relation filter that
    // carries the ownership check.
    return this.prisma.holding.findFirst({
      where: { id, ...relatedClientWhere(actor) },
    });
  }

  /** Recomputes marketValue and unrealizedPnL whenever an input to them changes. */
  async update(id: string, updateHoldingDto: UpdateHoldingDto, actor: Actor) {
    const existing = await this.prisma.holding.findFirst({
      where: { id, ...relatedClientWhere(actor) },
    });
    // Absent or someone else's — indistinguishable to the caller by design.
    if (!existing) throw new NotFoundException(`No holding with id ${id}`);

    const { marketValue: _ignored, ...data } = updateHoldingDto as UpdateHoldingDto & {
      marketValue?: number;
    };

    const quantity = data.quantity ?? existing.quantity;
    const averageCost = data.averageCost ?? existing.averageCost;
    const currentPrice = data.currentPrice ?? existing.currentPrice;

    return this.prisma.holding.update({
      where: { id },
      data: { ...data, ...derive(quantity, averageCost, currentPrice) },
    });
  }

  /**
   * Deletes a position. Transactions recorded against the ticker are left
   * alone — they are the record of what actually happened, and the schema
   * hangs both off the client rather than off each other.
   */
  async remove(id: string, actor: Actor) {
    const existing = await this.prisma.holding.findFirst({
      where: { id, ...relatedClientWhere(actor) },
    });
    // Two people deleting the same row shouldn't surface a raw Prisma error;
    // nor should a manager learn that another manager's holding id exists.
    if (!existing) throw new NotFoundException(`No holding with id ${id}`);

    const deleted = await this.prisma.holding.delete({
      where: { id },
    });
    await this.audit?.record({
      actor,
      action: 'HOLDING_DELETE',
      entityType: 'Holding',
      entityId: id,
      entityLabel: existing.ticker,
      clientId: existing.clientId,
      before: existing,
      summary: `Removed position ${existing.ticker} (${existing.quantity} units)`,
    });
    return deleted;
  }

  /**
   * Corrects one fill and rebuilds the position from the corrected ledger.
   *
   * A holding in this system is a summary of its BUY/SELL rows, not an
   * independent record: XIRR, the Performance view and the as-of-date
   * reconstruction all replay the ledger. Patching quantity or averageCost on
   * the Holding row alone would therefore fix what the holdings table shows
   * while leaving every return figure computed off the uncorrected flows — the
   * two would disagree silently, which is worse than not offering the edit.
   *
   * So the write goes to the transaction, and the position is recomputed from
   * what the ledger now says. The date is editable here for the same reason it
   * exists on the create path: a back-dated fill booked as "today" misprices
   * the return, and this is the only place that mistake can be corrected.
   */
  async updateLot(holdingId: string, lotId: string, dto: UpdateLotDto, actor: Actor) {
    const holding = await this.prisma.holding.findFirst({
      where: { id: holdingId, ...relatedClientWhere(actor) },
    });
    if (!holding) throw new NotFoundException(`No holding with id ${holdingId}`);

    // Matched on the position as well as the id, so a lot id that belongs to a
    // different ticker (or a different client's book) cannot be steered into
    // this position's recompute.
    const lot = await this.prisma.transaction.findFirst({
      where: {
        id: lotId,
        clientId: holding.clientId,
        ticker: holding.ticker,
        type: { in: ['BUY', 'SELL'] },
      },
    });
    if (!lot) throw new NotFoundException(`No lot with id ${lotId} on this position`);

    await assertLedgerWritesAllowed(this.prisma, [
      lot,
      {
        ticker: lot.ticker,
        type: dto.side ?? lot.type,
        date: dto.date ? new Date(dto.date) : lot.date,
        corporateActionId: lot.corporateActionId,
      },
    ]);

    const side = dto.side ?? (lot.type as 'BUY' | 'SELL');
    const quantity = dto.quantity ?? Math.abs(lot.quantity ?? 0);
    const native = editNativeTrade(lot, { ...dto, quantity });
    const amount = native?.amount ?? dto.amount ?? Math.abs(lot.amount ?? 0);

    if (quantity <= 0) {
      throw new BadRequestException('Quantity must be greater than zero');
    }

    // Derived, never taken from the caller — the same rule the create path
    // applies, so price x quantity and amount agree on every row of the blotter.
    const price = amount / quantity;

    const updatedLot = await this.prisma.transaction.update({
      where: { id: lotId },
      data: {
        type: side,
        quantity,
        price,
        amount,
        ...(native ?? {}),
        date: dto.date ? new Date(dto.date) : lot.date,
        description: `${side === 'SELL' ? 'Sell' : 'Buy'} ${quantity} ${holding.ticker}`,
      },
    });
    // A lot IS a transaction: edited from the Edit Position modal rather than
    // the Transactions page, but the same ledger row and the same audit event.
    await this.audit?.record({
      actor,
      action: 'TRANSACTION_UPDATE',
      entityType: 'Transaction',
      entityId: lotId,
      entityLabel: holding.ticker,
      clientId: holding.clientId,
      before: lot,
      after: updatedLot,
      summary: `Edited ${side.toLowerCase()} lot ${holding.ticker} from Edit Position`,
    });

    return this.recomputeFromLedger(holding.id, holding.clientId, holding.ticker);
  }

  /**
   * Removes one fill and rebuilds the position from what is left.
   *
   * Deleting the last remaining lot leaves a position with no ledger behind it,
   * which the recompute resolves to a zero quantity — a closed position, which
   * is the honest answer. The holding row is kept rather than deleted so the
   * row's classification and realised history survive; removing the position
   * outright is what the trash button beside the pencil is for.
   */
  async removeLot(holdingId: string, lotId: string, actor: Actor) {
    const holding = await this.prisma.holding.findFirst({
      where: { id: holdingId, ...relatedClientWhere(actor) },
    });
    if (!holding) throw new NotFoundException(`No holding with id ${holdingId}`);

    const lot = await this.prisma.transaction.findFirst({
      where: { id: lotId, clientId: holding.clientId, ticker: holding.ticker },
    });
    if (lot) await assertLedgerWritesAllowed(this.prisma, [lot]);

    const { count } = await this.prisma.transaction.deleteMany({
      where: {
        id: lotId,
        clientId: holding.clientId,
        ticker: holding.ticker,
        type: { in: ['BUY', 'SELL'] },
      },
    });
    if (count === 0) throw new NotFoundException(`No lot with id ${lotId} on this position`);
    await this.audit?.record({
      actor,
      action: 'TRANSACTION_DELETE',
      entityType: 'Transaction',
      entityId: lotId,
      entityLabel: holding.ticker,
      clientId: holding.clientId,
      before: lot,
      summary: `Deleted ${String(lot?.type ?? 'lot').toLowerCase()} lot ${holding.ticker}${lot?.quantity != null ? ` ${lot.quantity}` : ''} from Edit Position`,
    });

    return this.recomputeFromLedger(holding.id, holding.clientId, holding.ticker);
  }

  /**
   * Adds a fill to an existing position and rebuilds it.
   *
   * The create path already does this for a trade being booked now; this exists
   * so a lot that was never recorded can be added from inside the correction
   * modal, where the user has the position's whole history in front of them.
   */
  async addLot(holdingId: string, dto: UpdateLotDto, actor: Actor) {
    const holding = await this.prisma.holding.findFirst({
      where: { id: holdingId, ...relatedClientWhere(actor) },
    });
    if (!holding) throw new NotFoundException(`No holding with id ${holdingId}`);

    const side = dto.side ?? 'BUY';
    const quantity = dto.quantity ?? 0;
    if (quantity <= 0) {
      throw new BadRequestException('Quantity must be greater than zero');
    }
    const native = nativeTrade(dto, quantity, await this.bookOf(holding.clientId));
    const amount = native?.amount ?? dto.amount ?? 0;

    await assertLedgerWritesAllowed(this.prisma, [
      { ticker: holding.ticker, type: side, date: dto.date ? new Date(dto.date) : new Date() },
    ]);

    await this.prisma.transaction.create({
      data: {
        clientId: holding.clientId,
        ticker: holding.ticker,
        type: side,
        quantity,
        price: amount / quantity,
        amount,
        ...(native?.columns ?? {}),
        date: dto.date ? new Date(dto.date) : new Date(),
        description: `${side === 'SELL' ? 'Sell' : 'Buy'} ${quantity} ${holding.ticker}`,
      },
    });

    return this.recomputeFromLedger(holding.id, holding.clientId, holding.ticker);
  }

  /**
   * Rebuilds a position's quantity, average cost and realised P&L by replaying
   * its BUY/SELL rows in date order.
   *
   * This is the same average-cost rule PortfolioReconstructionService replays
   * with, with no date ceiling — which is the point: after a correction the
   * live position and any back-dated reconstruction are derived from one ledger
   * by one rule, so they cannot drift. Sells are costed against the running average at the time of
   * the sale rather than against today's, so re-running the replay over an
   * unchanged ledger reproduces the same realised figure every time.
   *
   * `currentPrice` is left alone: it is a quote, not a fact about the trade,
   * and the read path overlays a live one anyway.
   *
   * Share-count corporate-action rows (SPLIT, BONUS, ...) replay too, exactly
   * as PortfolioReconstructionService applies them: the signed delta moves the
   * quantity and the cost basis is untouched. Reading BUY/SELL alone meant the
   * first lot edit after a split rebuilt the position at its PRE-split size —
   * the engine had written the split straight onto the Holding, and this
   * rebuild could not see where those shares came from.
   */
  private async recomputeFromLedger(holdingId: string, clientId: string, ticker: string) {
    const lots = await this.prisma.transaction.findMany({
      where: { clientId, ticker, type: { in: POSITION_MOVING_TYPES } },
      orderBy: { date: 'asc' },
    });

    const { quantity, costBasis, realizedPnL, costBasisNative } = replayLots(lots);

    const averageCost = quantity > 0 ? costBasis / quantity : 0;
    const current = await this.prisma.holding.findUnique({ where: { id: holdingId } });
    const currentPrice = current?.currentPrice ?? 0;

    return this.prisma.holding.update({
      where: { id: holdingId },
      data: {
        quantity,
        averageCost,
        realizedPnL,
        ...derive(quantity, averageCost, currentPrice),
        ...(costBasisNative !== undefined
          ? {
              averageCostNative: costBasisNative / quantity,
              tradeCurrency: lots.find((l) => l.tradeCurrency)?.tradeCurrency,
            }
          : current?.averageCostNative != null
            ? { averageCostNative: null }
            : {}),
      },
    });
  }

  /**
   * Who holds this ticker. Scoped, because unscoped it answers "which of the
   * firm's clients hold RELIANCE" — a cross-manager position disclosure even
   * though the caller never names another manager's client.
   */
  async getByTicker(ticker: string, actor: Actor) {
    const holdings = await this.prisma.holding.findMany({
      where: { ticker, ...relatedClientWhere(actor) },
      include: {
        client: true,
      },
    });
    return this.withLivePrices(openOnly(holdings));
  }

  async getSectorExposure(clientId: string, actor: Actor) {
    const stored = await this.prisma.holding.findMany({
      where: { clientId, ...relatedClientWhere(actor) },
    });
    const holdings = await this.withLivePrices(openOnly(stored), await this.bookOf(clientId));

    const sectors = holdings.reduce((acc: Record<string, { value: number; holdings: number }>, h: any) => {
      if (!acc[h.sector]) {
        acc[h.sector] = { value: 0, holdings: 0 };
      }
      acc[h.sector].value += h.marketValue;
      acc[h.sector].holdings += 1;
      return acc;
    }, {} as Record<string, { value: number; holdings: number }>);

    return sectors;
  }

  /**
   * A client's holdings statement as it stood at the close of `asOfDate`.
   *
   * Delegates the replay to PortfolioReconstructionService rather than running
   * one of its own. The replay this method used to carry read BUY/SELL rows
   * only, so a split or bonus never changed its share count while the price it
   * was multiplied by did; it also valued the statement against today's cash
   * and today's portfolio total. The reconstruction is the one Performance
   * already trusts: baseline, corporate actions, cash, and each price's session
   * date and provenance.
   */
  async getPortfolioAsOfDate(clientId: string, asOfDate: Date, actor: Actor): Promise<HoldingsAsOf> {
    // Validate the client exists AND belongs to the caller — a historical
    // reconstruction is as disclosive as a live one.
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { id: true, ownerId: true, name: true, market: true },
    });
    assertCanAccessClient(actor, client);

    const [portfolio, holdings] = await Promise.all([
      this.reconstruction.reconstruct(clientId, asOfDate),
      this.prisma.holding.findMany({ where: { clientId }, select: { ticker: true, company: true } }),
    ]);

    return buildHoldingsAsOf(asOfDate, currencyForMarket((client!.market as Market) ?? DEFAULT_MARKET), [
      {
        clientId,
        clientName: client!.name,
        portfolio,
        companies: new Map(holdings.map((h) => [h.ticker, h.company])),
      },
    ]);
  }

  /**
   * Builds the sample `.xlsx` a user downloads before a bulk import.
   *
   * The sheet carries the exact header row the parser expects plus two
   * illustrative trades, so the file a user gets back is guaranteed to
   * round-trip through `bulkImport`. Dates are written as text rather than as
   * Excel date cells so the file reads the same way it looks (DD-MM-YYYY)
   * regardless of the opener's locale.
   *
   * A second sheet documents what each column means and, more importantly,
   * what the importer fills in on the user's behalf. Returned as a Buffer for
   * the controller to stream.
   */
  buildImportTemplate(): Buffer {
    const headers = IMPORT_COLUMNS.map((c) => c.header);
    const examples = [
      {
        Action: 'Buy',
        Date: '20-07-2026',
        'Client Name': 'Mrugesh Patel',
        Symbol: 'HWM',
        Quantity: 28.38,
        'Amount Invested': 2352.47,
      },
      {
        Action: 'Buy',
        Date: '20-07-2026',
        'Client Name': 'Mrugesh Patel',
        Symbol: 'WDC',
        Quantity: 15.7,
        'Amount Invested': 923.24,
      },
    ];

    const sheet = XLSX.utils.json_to_sheet(examples, { header: headers });
    sheet['!cols'] = IMPORT_COLUMNS.map((c) => ({ wch: c.width }));

    const notes = [
      ['Column', 'Required', 'What to enter'],
      ['Action', 'Yes', 'Buy or Sell'],
      ['Date', 'Yes', 'Date the trade happened, DD-MM-YYYY (e.g. 20-07-2026)'],
      ['Client Name', 'Yes', 'Must match a client already on the Clients page, exactly'],
      ['Symbol', 'Yes', 'Ticker as listed, e.g. HWM, WDC, AAPL'],
      ['Quantity', 'Yes', 'Number of shares. Always positive — a Sell is set by the Action column'],
      ['Amount Invested', 'Yes', 'Total consideration for the trade. Sells: the proceeds received'],
      [],
      ['Filled in for you', '', 'Resolved from the Symbol — do not add these columns'],
      ['Company', '', 'Company name'],
      ['Sector / Industry', '', 'Classification'],
      ['Country / Exchange', '', 'Listing details'],
      ['Theme', '', 'Where the instrument maps to one'],
      ['Average Cost', '', 'Amount Invested ÷ Quantity'],
      ['Current Price', '', 'Live market price'],
      [],
      ['Notes', '', ''],
      ['', '', 'Repeat buys in the same symbol fold into the existing position at weighted-average cost.'],
      ['', '', 'Each row also records a dated Buy/Sell transaction, so performance and XIRR pick it up.'],
      ['', '', 'A bad row never stops the file — every row is reported back with its result.'],
      ['', '', 'A trade already on the ledger (same day, side, symbol and quantity) is skipped, so re-uploading a file never doubles it.'],
    ];
    const notesSheet = XLSX.utils.aoa_to_sheet(notes);
    notesSheet['!cols'] = [{ wch: 20 }, { wch: 10 }, { wch: 78 }];

    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, sheet, 'Transactions');
    XLSX.utils.book_append_sheet(wb, notesSheet, 'Instructions');
    return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  }

  /**
   * Parses an uploaded trade blotter (`.xlsx`/`.csv`) and applies each row the
   * way the manual flow does, from six business columns: what was done, when,
   * for whom, in what symbol and size, for how much money.
   *
   * Everything else is filled in on the user's behalf — the client is resolved
   * by name, and company/sector/industry/country/exchange/theme plus the live
   * price all come from the same market lookup the Add Position screen uses.
   * Average cost is derived as Amount Invested ÷ Quantity, mirroring the
   * read-only Avg. Cost field on that form.
   *
   * Each row does two things, in this order:
   *   1. Updates the position through `create()` — so a repeat buy folds into
   *      the existing lot at weighted-average cost and a sell draws it down.
   *   2. Records a dated BUY/SELL Transaction, so the trade reaches the
   *      performance and XIRR engines, which read the ledger by date.
   *
   * If the ledger write fails the position update is rolled back, so the two
   * can never disagree about what was imported.
   *
   * One bad row never fails the whole file: every row is reported back with its
   * spreadsheet line number and either an 'imported' or 'failed' status, so the
   * UI can show the user precisely what did and didn't land.
   */
  async bulkImport(fileBuffer: Buffer, actor: Actor): Promise<BulkImportSummary> {
    let rows: Record<string, unknown>[];
    try {
      const wb = XLSX.read(fileBuffer, { type: 'buffer' });
      const sheetName = wb.SheetNames[0];
      if (!sheetName) throw new Error('The workbook has no sheets');
      rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[sheetName], {
        defval: null,
      });
    } catch (error) {
      throw new BadRequestException(
        `Could not read the uploaded file: ${(error as Error).message}`,
      );
    }

    if (rows.length === 0) {
      throw new BadRequestException('The file has no data rows below the header');
    }

    // Resolved once for the whole file rather than per row: a blotter is mostly
    // the same few names repeated, and this is the only DB read the row loop
    // would otherwise make before doing any work.
    const clientsByName = await this.clientNameIndex(actor);

    // Each client's trades as they stood BEFORE this file, read on first use.
    // Rows this run books are deliberately not added, so a file listing two
    // identical fills still books both; only an earlier upload's copy blocks.
    const ledgers = new Map<string, LedgerTrade[]>();

    const results: BulkImportRowResult[] = [];

    for (let i = 0; i < rows.length; i++) {
      // +2: row 1 is the header, and spreadsheet rows are 1-based.
      const rowNumber = i + 2;
      const raw = canonicalise(rows[i]);
      const ticker = toText(raw.symbol)?.toUpperCase() ?? null;

      try {
        const skipped = await this.importRow(raw, clientsByName, ledgers, actor);
        results.push(
          skipped
            ? { row: rowNumber, ticker, status: 'skipped', error: skipped }
            : { row: rowNumber, ticker, status: 'imported' },
        );
      } catch (error) {
        results.push({
          row: rowNumber,
          ticker,
          status: 'failed',
          error: (error as Error).message,
        });
      }
    }

    const count = (s: BulkImportRowResult['status']) => results.filter((r) => r.status === s).length;
    return {
      total: results.length,
      imported: count('imported'),
      failed: count('failed'),
      skipped: count('skipped'),
      results,
    };
  }

  /**
   * Client ids (and their book) keyed by lowercased name. A name owned by more
   * than one client maps to null, which the row loop reports as an ambiguity
   * rather than guessing which account a trade belongs to.
   *
   * The market travels with the id because a blotter written for an Indian
   * mandate says "RELIANCE", not "RELIANCE.NS" — the row needs the client's book
   * to qualify that symbol before it can be priced.
   */
  private async clientNameIndex(
    actor: Actor,
  ): Promise<Map<string, { id: string; market: Market } | null>> {
    // Scoped, and this one matters more than it looks: bulk import resolves the
    // destination mandate by NAME from the spreadsheet, so an unscoped index
    // would let a manager write trades into another manager's client just by
    // typing their client's name into a cell. Narrowing the index means an
    // unowned name never resolves, and the row fails with the same "no client
    // found" message an unknown name gets.
    const clients = await this.prisma.client.findMany({
      where: clientWhere(actor),
      select: { id: true, name: true, market: true },
    });

    const index = new Map<string, { id: string; market: Market } | null>();
    for (const c of clients) {
      const key = c.name.trim().toLowerCase();
      index.set(key, index.has(key) ? null : { id: c.id, market: c.market as Market });
    }
    return index;
  }

  /**
   * Validates one blotter row, applies it to the position, and records the
   * matching dated transaction. Throws with a message aimed at the person who
   * wrote the spreadsheet — it is shown against their row in the UI.
   *
   * Returns the reason when the row is skipped as a trade already on the
   * ledger, or null once it is booked. Uploading the same file twice used to
   * book every trade twice — the position doubled, and deleting the extra
   * ledger rows afterwards left the doubled position behind.
   */
  private async importRow(
    raw: Record<string, unknown>,
    clientsByName: Map<string, { id: string; market: Market } | null>,
    ledgers: Map<string, LedgerTrade[]>,
    actor: Actor,
  ): Promise<string | null> {
    const side = toSide(raw.action);
    const date = toDate(raw.date);
    const clientName = toText(raw.clientName);
    const rawTicker = toText(raw.symbol)?.toUpperCase();
    const quantity = toNumber(raw.quantity);
    const amountInvested = toNumber(raw.amountInvested);

    if (!clientName) throw new Error('Client Name is required');
    if (!rawTicker) throw new Error('Symbol is required');
    if (quantity === null) throw new Error('Quantity is required and must be a number');
    if (quantity <= 0) {
      throw new Error('Quantity must be greater than zero — use the Action column for a sell');
    }
    if (amountInvested === null) {
      throw new Error('Amount Invested is required and must be a number');
    }
    if (amountInvested <= 0) throw new Error('Amount Invested must be greater than zero');

    const matched = clientsByName.get(clientName.toLowerCase());
    if (matched === undefined) {
      throw new Error(`No client named "${clientName}"`);
    }
    if (matched === null) {
      throw new Error(`More than one client is named "${clientName}"`);
    }
    const { id: clientId, market } = matched;

    // Matched on day, side, symbol and size — not amount, the same rule the
    // contract-note import uses. A re-upload with a corrected amount is still
    // the same trade, and booking it again would double the position.
    let ledger = ledgers.get(clientId);
    if (!ledger) {
      ledger = await this.prisma.transaction.findMany({
        where: { clientId, type: { in: ['BUY', 'SELL'] } },
        select: { ticker: true, type: true, quantity: true, date: true },
      });
      ledgers.set(clientId, ledger);
    }
    const ticker = normalizeSymbol(rawTicker, market);
    const day = istDay(date);
    const twin = ledger.findIndex(
      (t) =>
        t.type === side &&
        t.ticker?.toUpperCase() === ticker &&
        Math.abs(Math.abs(t.quantity ?? 0) - quantity) < 1e-9 &&
        istDay(t.date) === day,
    );
    if (twin >= 0) {
      // Consumed, so a file with two identical fills against one existing
      // trade still books the second.
      ledger.splice(twin, 1);
      return `Already on the ledger (${day}) — skipped. Edit that trade to change its amount.`;
    }

    // The name index this row resolved through was already scoped to the actor,
    // so ownership is settled by construction; recordTrade() passes the actor
    // on to create() anyway, so its own check stays meaningful rather than
    // relying on that invariant holding forever.
    await this.recordTrade(
      { clientId, market, symbol: rawTicker, side, quantity, amount: amountInvested, date },
      actor,
    );
    return null;
  }

  /**
   * Applies one dated trade to a client's position and writes its ledger row —
   * the step every importer shares once it has worked out who, what, when and
   * for how much.
   *
   * `amount` is the total consideration; the per-share price is derived from
   * it, never the other way round, so the ledger books what was actually paid.
   */
  async recordTrade(
    trade: {
      clientId: string;
      market: Market;
      symbol: string;
      side: 'BUY' | 'SELL';
      quantity: number;
      amount: number;
      date: Date;
      reference?: string;
    },
    actor: Actor,
  ) {
    return this.create(await this.prepareTrade(trade), actor);
  }

  /**
   * recordTrade() up to the point of writing. It looks the security up over the
   * network, so a caller that books inside a database transaction runs this
   * first and passes the result to create().
   */
  async prepareTrade(trade: Parameters<HoldingsService['recordTrade']>[0]): Promise<CreateHoldingDto> {
    const { clientId, market, side, quantity, date } = trade;
    const amountInvested = trade.amount;

    // Qualify the symbol against the owning client's book, so an Indian
    // blotter's "RELIANCE" becomes "RELIANCE.NS" and prices correctly. A symbol
    // that already carries a suffix is left exactly as typed.
    const ticker = normalizeSymbol(trade.symbol.toUpperCase(), market);

    // The price the trade actually happened at. For a sell this is what
    // realises the P&L in create(), which is why the file's proceeds are used
    // rather than today's quote — a back-dated sale did not happen at today's
    // price.
    const tradePrice = amountInvested / quantity;

    // Classification comes from the ticker, as it does on the Add Position
    // screen. A failed lookup is non-fatal: the trade is still real, so we
    // fall back to the trade price and let create() default the blanks.
    let looked: Partial<{
      company: string;
      sector: string;
      industry: string;
      country: string;
      exchange: string;
      theme: string;
      currentPrice: number;
    }> = {};
    let markPrice: number | undefined;
    try {
      looked = await this.market.lookup(ticker, market);
      // The file's amount is what left the account, so it is in the book's
      // currency; the quote may not be, and has to be converted to match.
      markPrice = await livePriceInBook(this.market, ticker, currencyForMarket(market), market);
    } catch (error) {
      this.logger.warn(`Import lookup failed for ${ticker}: ${(error as Error).message}`);
    }

    return {
      clientId,
      ticker,
      // create() reads a negative quantity as a sell.
      quantity: side === 'SELL' ? -quantity : quantity,
      averageCost: tradePrice,
      // A sell realises against the price it was sold at; a buy marks to market.
      currentPrice: side === 'SELL' ? tradePrice : markPrice ?? tradePrice,
      company: looked.company ?? ticker,
      sector: looked.sector,
      industry: looked.industry,
      country: looked.country,
      exchange: looked.exchange,
      theme: looked.theme,
      // create() writes the matching ledger row itself, dated to the row's own
      // trade date and booked at the file's consideration rather than a
      // recomputed one.
      date: date.toISOString(),
      amountInvested,
      reference: trade.reference,
    };
  }
}
