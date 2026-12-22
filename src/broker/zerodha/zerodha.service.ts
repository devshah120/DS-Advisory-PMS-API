import { createHmac, timingSafeEqual } from 'crypto';
import { BadRequestException, ConflictException, HttpException, Injectable, Logger } from '@nestjs/common';
import { BrokerConnection, Prisma, Role } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { decryptSecret, encryptSecret } from '../../common/crypto.util';
import { Actor, assertCanAccessClient, clientWhere } from '../../common/ownership-scope';
import { normalizeSymbol } from '../../common/market-scope';
import { JUN30_REBASE_DATE } from '../../analytics/calculators/flows';
import { istDay } from '../../holdings/ledger-replay';
import { IsinResolverService } from '../../holdings/contract-note/isin-resolver.service';
import { ReconciliationService, replayProblem } from '../../reconciliation/reconciliation.service';
import { KiteClient, KiteError } from './kite.client';
import { SaveConnectionDto } from './zerodha.dto';
import {
  BrokerHolding,
  BrokerTrade,
  FillInput,
  ReconcileReport,
  Side,
  StoredFill,
  TradebookError,
  addDays,
  bareSymbol,
  bookingOrder,
  buildTrades,
  fillId,
  fromKiteTrades,
  parseTradebook,
  reconcileHoldings,
  sessionDay,
  stripSeries,
  toBrokerHoldings,
  tokenExpiry,
} from './zerodha.logic';

/** Longer than any sync. A crashed one frees its client after this. */
const LOCK_MS = 10 * 60 * 1000;
const OPENING_DAY = JUN30_REBASE_DATE.toISOString().slice(0, 10);

/** The scheduled sync has no signed-in user, and books for every manager's clients. */
const SYNC_ACTOR: Actor = { id: 'zerodha-sync', role: Role.SUPER_ADMIN };

const asJson = (v: unknown) => v as Prisma.InputJsonValue;

/** A login problem worded for the client, who sees it in their browser. */
export class LoginError extends Error {}

export interface BookResult {
  booked: number;
  failed: Array<{ key: string; symbol: string; error: string }>;
  skipped: number;
}

/**
 * Keeps an Indian mandate in step with its Zerodha account.
 *
 * Reading: each login gives the holdings as the day opened and the day's
 * trades. A tradebook file fills in the days nobody logged in. Writing: a trade
 * goes to the ledger through ReconciliationService.recordTrade, the same path
 * as a fix made by hand on the Reconcile page.
 */
@Injectable()
export class ZerodhaService {
  private readonly logger = new Logger(ZerodhaService.name);

  constructor(
    private prisma: PrismaService,
    private kite: KiteClient,
    private isins: IsinResolverService,
    private reconciliation: ReconciliationService,
  ) {}

  /* ── Pages ─────────────────────────────────────────────────────────────── */

  /** Every Indian client the caller runs, with the state of its Zerodha link. */
  async overview(actor: Actor) {
    const clients = await this.prisma.client.findMany({
      where: { ...clientWhere(actor), market: 'INDIA' },
      select: { id: true, name: true, broker: true },
      orderBy: { name: 'asc' },
    });
    const rows = await this.prisma.brokerConnection.findMany({ where: { clientId: { in: clients.map((c) => c.id) } } });
    const byClient = new Map(rows.map((r) => [r.clientId, r]));
    return clients.map((c) => {
      const row = byClient.get(c.id);
      const report = row?.lastReport as unknown as ReconcileReport | null | undefined;
      return {
        clientId: c.id,
        clientName: c.name,
        usesZerodha: !!row || /zerodha|kite/i.test(c.broker),
        connection: this.describe(row ?? null),
        check: report
          ? { asOf: report.asOf, matched: report.matched, mismatched: report.mismatched, unexplained: report.unexplained }
          : null,
      };
    });
  }

  async detail(clientId: string, actor: Actor) {
    const client = await this.client(clientId, actor);
    const [row, trades, snapshot] = await Promise.all([
      this.prisma.brokerConnection.findUnique({ where: { clientId } }),
      this.trades(clientId),
      this.latestSnapshot(clientId),
    ]);
    return {
      clientId,
      clientName: client.name,
      connection: this.describe(row),
      loginUrl: row?.apiKey && row.apiSecretEnc ? this.kite.loginUrl(row.apiKey, this.signState(clientId)) : null,
      trades,
      report: (row?.lastReport as unknown as ReconcileReport) ?? null,
      snapshot: snapshot && {
        asOf: addDays(snapshot.day, -1),
        takenAt: snapshot.takenAt,
        cash: snapshot.cash,
        holdings: snapshot.holdings as unknown as BrokerHolding[],
      },
    };
  }

  /* ── Connection ────────────────────────────────────────────────────────── */

  async save(clientId: string, dto: SaveConnectionDto, actor: Actor) {
    await this.client(clientId, actor);
    const zerodhaUserId = dto.zerodhaUserId.trim().toUpperCase();
    const apiKey = dto.apiKey.trim();
    const secret = dto.apiSecret?.trim();

    const [current, twin] = await Promise.all([
      this.prisma.brokerConnection.findUnique({ where: { clientId } }),
      this.prisma.brokerConnection.findFirst({ where: { zerodhaUserId, clientId: { not: clientId } } }),
    ]);
    if (twin) throw new ConflictException(`Zerodha ID ${zerodhaUserId} is already linked to another client`);
    if (!secret && (!current?.apiSecretEnc || current.apiKey !== apiKey)) {
      throw new BadRequestException('Enter the API secret that belongs to this API key');
    }

    const changed = current?.apiKey !== apiKey || current?.zerodhaUserId !== zerodhaUserId || !!secret;
    const data = {
      zerodhaUserId,
      apiKey,
      ...(secret ? { apiSecretEnc: encryptSecret(secret) } : {}),
      // A session belongs to the key it was opened with.
      ...(changed ? { accessTokenEnc: null, tokenExpiresAt: null, lastError: null } : {}),
    };
    await this.prisma.brokerConnection.upsert({ where: { clientId }, create: { clientId, ...data }, update: data });
    return this.detail(clientId, actor);
  }

  async setAutoBook(clientId: string, autoBook: boolean, actor: Actor) {
    await this.client(clientId, actor);
    const row = await this.prisma.brokerConnection.findUnique({ where: { clientId } });
    if (!row?.apiKey) throw new BadRequestException('Connect the Zerodha account first');
    await this.prisma.brokerConnection.update({ where: { clientId }, data: { autoBook } });
    return this.detail(clientId, actor);
  }

  /** Forgets the credentials. Trades already read stay, or a reconnect could not tell what it booked. */
  async disconnect(clientId: string, actor: Actor) {
    await this.client(clientId, actor);
    const row = await this.prisma.brokerConnection.findUnique({ where: { clientId } });
    if (!row) return this.detail(clientId, actor);
    const token = decryptSecret(row.accessTokenEnc);
    if (row.apiKey && token) await this.kite.endSession(row.apiKey, token).catch((): void => undefined);
    await this.prisma.brokerConnection.update({
      where: { clientId },
      data: {
        zerodhaUserId: null,
        apiKey: null,
        apiSecretEnc: null,
        accessTokenEnc: null,
        tokenExpiresAt: null,
        autoBook: false,
        lastError: null,
      },
    });
    return this.detail(clientId, actor);
  }

  /* ── Login ─────────────────────────────────────────────────────────────── */

  /**
   * The state in a login link: which client it is for, signed. It does not
   * expire, so the client can keep the link and use it every morning. It grants
   * nothing alone: Zerodha must still return a token for this client's own app,
   * and the account that logged in must be the one on record.
   */
  private signState(clientId: string): string {
    const key = process.env.JWT_SECRET;
    if (!key) throw new Error('JWT_SECRET is not set');
    return `${clientId}.${createHmac('sha256', key).update(`zerodha-login:${clientId}`).digest('hex').slice(0, 40)}`;
  }

  private readState(state: string): string | null {
    const clientId = state.split('.')[0];
    if (!clientId) return null;
    const a = Buffer.from(state);
    const b = Buffer.from(this.signState(clientId));
    return a.length === b.length && timingSafeEqual(a, b) ? clientId : null;
  }

  /** Zerodha's redirect after a login. */
  async completeLogin(state: string, requestToken: string): Promise<void> {
    const clientId = this.readState(state);
    const row = clientId ? await this.prisma.brokerConnection.findUnique({ where: { clientId } }) : null;
    const secret = decryptSecret(row?.apiSecretEnc);
    if (!row?.apiKey || !secret) {
      throw new LoginError('This login link is no longer valid. Please ask your adviser for a new one.');
    }

    let session: { userId: string; accessToken: string };
    try {
      session = await this.kite.createSession(row.apiKey, secret, requestToken);
    } catch (error) {
      const message = (error as Error).message;
      this.logger.warn(`Zerodha login for client ${row.clientId} failed: ${message}`);
      await this.prisma.brokerConnection.update({
        where: { clientId: row.clientId },
        data: { lastError: `The last login failed. ${message}` },
      });
      throw new LoginError('Zerodha did not accept the login. Please open the link again.');
    }
    if (session.userId !== row.zerodhaUserId) {
      await this.kite.endSession(row.apiKey, session.accessToken).catch((): void => undefined);
      throw new LoginError(
        'You logged in with a different Zerodha account. Log out of Kite in this browser and open the link again.',
      );
    }

    const now = new Date();
    await this.prisma.brokerConnection.update({
      where: { clientId: row.clientId },
      data: {
        accessTokenEnc: encryptSecret(session.accessToken),
        tokenExpiresAt: tokenExpiry(now),
        lastLoginAt: now,
        lastError: null,
      },
    });
    // The client is looking at a browser tab, so the reading runs behind it.
    void this.syncClient(row.clientId).catch((error) =>
      this.logger.warn(`Sync after login failed for client ${row.clientId}: ${(error as Error).message}`),
    );
  }

  /* ── Sync ──────────────────────────────────────────────────────────────── */

  async sync(clientId: string, actor: Actor) {
    await this.client(clientId, actor);
    const row = await this.prisma.brokerConnection.findUnique({ where: { clientId } });
    if (!this.hasSession(row)) {
      throw new BadRequestException('The Zerodha session has ended. Open the login link first.');
    }
    await this.syncClient(clientId);
    return this.detail(clientId, actor);
  }

  /** Every account that is logged in today. One failure does not stop the rest. */
  async syncAll(): Promise<void> {
    const rows = await this.prisma.brokerConnection.findMany({ where: { tokenExpiresAt: { gt: new Date() } } });
    for (const row of rows) {
      try {
        await this.syncClient(row.clientId);
      } catch (error) {
        this.logger.warn(`Scheduled Zerodha sync failed for client ${row.clientId}: ${(error as Error).message}`);
      }
    }
  }

  private async syncClient(clientId: string): Promise<void> {
    await this.locked(clientId, async () => {
      const row = await this.prisma.brokerConnection.findUnique({ where: { clientId } });
      const token = decryptSecret(row?.accessTokenEnc);
      if (!row?.apiKey || !token || !this.hasSession(row)) {
        // An unreadable token can mean another machine's encryption key, so
        // nothing is written: the server that opened the session still has it.
        throw new BadRequestException('This server cannot read the Zerodha session. Open the login link again.');
      }
      try {
        await this.read(row, row.apiKey, token);
      } catch (error) {
        const ended = error instanceof KiteError && error.sessionEnded;
        const message = this.messageOf(error);
        await this.prisma.brokerConnection.update({
          where: { clientId },
          data: { lastError: ended ? null : message, ...(ended ? { accessTokenEnc: null, tokenExpiresAt: null } : {}) },
        });
        throw new BadRequestException(ended ? 'The Zerodha session has ended. Open the login link again.' : message);
      }
    });
  }

  private async read(row: BrokerConnection, apiKey: string, token: string): Promise<void> {
    const { clientId } = row;
    const now = new Date();
    const day = sessionDay(now);

    const stocks = await this.kite.holdings(apiKey, token);
    const kiteTrades = await this.kite.trades(apiKey, token);
    // Secondary: an account without funds, or with the request refused, still syncs.
    const optional = async <T>(call: Promise<T>): Promise<T | null> => {
      try {
        return await call;
      } catch (error) {
        if (error instanceof KiteError && error.sessionEnded) throw error;
        return null;
      }
    };
    const funds = await optional(this.kite.fundHoldings(apiKey, token));
    const cash = await optional(this.kite.cash(apiKey, token));

    const holdings = toBrokerHoldings(stocks ?? [], funds ?? []);
    const snapshot = { clientId, day, holdings: asJson(holdings), cash, takenAt: now };
    const id = `${clientId}:${day}`;
    await this.prisma.brokerSnapshot.upsert({ where: { id }, create: { id, ...snapshot }, update: snapshot });

    await this.stage(clientId, fromKiteTrades(kiteTrades ?? [], day).fills, 'API', holdings);
    await this.resolveTickers(clientId, holdings);

    if (row.autoBook) {
      // Only what the live feed saw. A tradebook's history is always reviewed.
      const ready = (await this.trades(clientId)).filter((t) => t.status === 'READY' && t.source === 'API' && !t.lastError);
      await this.bookTrades(clientId, ready, SYNC_ACTOR);
    }
    await this.prisma.brokerConnection.update({ where: { clientId }, data: { lastSyncAt: now, lastError: null } });
    await this.compare(clientId);
  }

  /* ── Tradebook ─────────────────────────────────────────────────────────── */

  async importTradebook(clientId: string, file: Buffer, fileName: string, actor: Actor) {
    await this.client(clientId, actor);
    let book: ReturnType<typeof parseTradebook>;
    try {
      book = parseTradebook(file, fileName);
    } catch (error) {
      if (error instanceof TradebookError) throw new BadRequestException(error.message);
      throw error;
    }

    const row = await this.prisma.brokerConnection.findUnique({ where: { clientId } });
    if (book.userId && row?.zerodhaUserId && book.userId !== row.zerodhaUserId) {
      throw new BadRequestException(
        `This tradebook belongs to Zerodha ID ${book.userId}, and this client is ${row.zerodhaUserId}. Nothing was read.`,
      );
    }
    // Rows up to 30 June are inside the opening position; booking them would count them twice.
    const fills = book.fills.filter((f) => f.day > OPENING_DAY);
    const added = await this.locked(clientId, async () => {
      const count = await this.stage(clientId, fills, 'TRADEBOOK', []);
      const snapshot = await this.latestSnapshot(clientId);
      await this.resolveTickers(clientId, (snapshot?.holdings as unknown as BrokerHolding[]) ?? []);
      await this.compare(clientId);
      return count;
    });
    return {
      read: book.fills.length,
      added,
      alreadyRead: fills.length - added,
      beforeOpening: book.fills.length - fills.length,
      otherSegments: book.otherSegments,
      unreadable: book.unreadable,
      detail: await this.detail(clientId, actor),
    };
  }

  /* ── Trades ────────────────────────────────────────────────────────────── */

  async book(clientId: string, keys: string[], actor: Actor) {
    await this.client(clientId, actor);
    const wanted = new Set(keys);
    const result: BookResult = await this.locked(clientId, async () => {
      const picked = (await this.trades(clientId)).filter((t) => wanted.has(t.key));
      // A possible duplicate or an intraday pair is booked when a person says so.
      const bookable = picked.filter((t) => ['READY', 'POSSIBLE_DUPLICATE', 'INTRADAY'].includes(t.status));
      const out = await this.bookTrades(clientId, bookable, actor);
      await this.compare(clientId);
      return { ...out, skipped: wanted.size - bookable.length };
    });
    return { ...result, detail: await this.detail(clientId, actor) };
  }

  async ignore(clientId: string, keys: string[], ignored: boolean, actor: Actor) {
    await this.client(clientId, actor);
    await this.locked(clientId, async () => {
      await this.prisma.brokerFill.updateMany({
        where: { id: { in: await this.fillIds(clientId, keys) }, state: ignored ? 'NEW' : 'IGNORED' },
        data: { state: ignored ? 'IGNORED' : 'NEW' },
      });
      await this.compare(clientId);
    });
    return this.detail(clientId, actor);
  }

  async setSymbol(clientId: string, key: string, symbol: string, actor: Actor) {
    await this.client(clientId, actor);
    await this.locked(clientId, async () => {
      await this.prisma.brokerFill.updateMany({
        where: { id: { in: await this.fillIds(clientId, [key]) }, state: 'NEW' },
        data: { ticker: normalizeSymbol(symbol.trim().toUpperCase(), 'INDIA'), lastError: null },
      });
      await this.compare(clientId);
    });
    return this.detail(clientId, actor);
  }

  /** Compares again with the last reading, after the ledger was corrected elsewhere. */
  async recheck(clientId: string, actor: Actor) {
    await this.client(clientId, actor);
    await this.locked(clientId, () => this.compare(clientId));
    return this.detail(clientId, actor);
  }

  private async fillIds(clientId: string, keys: string[]): Promise<string[]> {
    const wanted = new Set(keys);
    const fills = await this.prisma.brokerFill.findMany({
      where: { clientId },
      select: { id: true, day: true, ticker: true, tradingSymbol: true, side: true },
    });
    return fills.filter((f) => wanted.has(`${f.day}|${f.ticker ?? bareSymbol(f.tradingSymbol)}|${f.side}`)).map((f) => f.id);
  }

  private async trades(clientId: string): Promise<BrokerTrade[]> {
    const fills = await this.prisma.brokerFill.findMany({ where: { clientId } });
    if (fills.length === 0) return [];
    const [ledger, baseline] = await Promise.all([
      this.prisma.transaction.findMany({
        where: { clientId, type: { in: ['BUY', 'SELL'] }, date: { gte: JUN30_REBASE_DATE } },
        select: { ticker: true, type: true, quantity: true, date: true },
      }),
      this.prisma.portfolioBaseline.findUnique({ where: { clientId }, select: { baselineDate: true } }),
    ]);
    return buildTrades(
      fills as StoredFill[],
      ledger.map((t) => ({ ticker: t.ticker, type: t.type, quantity: t.quantity, day: istDay(t.date) })),
      new Date(),
      (day: string, side: Side) => replayProblem(new Date(`${day}T00:00:00.000Z`), side, baseline?.baselineDate),
    );
  }

  private async bookTrades(clientId: string, trades: BrokerTrade[], actor: Actor): Promise<Omit<BookResult, 'skipped'>> {
    const out: Omit<BookResult, 'skipped'> = { booked: 0, failed: [] };
    for (const t of [...trades].sort(bookingOrder)) {
      const reference = `Zerodha ${t.day} ${t.ticker} ${t.side}${t.batches ? ` #${t.batches + 1}` : ''}`;
      const where = { id: { in: t.open.ids } };
      try {
        await this.reconciliation.recordTrade(
          clientId,
          { side: t.side, symbol: t.ticker!, quantity: t.open.quantity, amount: t.open.amount, date: t.day, reference },
          actor,
        );
      } catch (error) {
        const message = this.messageOf(error);
        out.failed.push({ key: t.key, symbol: t.symbol, error: message });
        await this.prisma.brokerFill.updateMany({ where, data: { lastError: message } });
        continue;
      }
      out.booked += 1;
      await this.prisma.brokerFill.updateMany({ where, data: { state: 'BOOKED', reference, lastError: null } });
    }
    return out;
  }

  /* ── Reading into the store ────────────────────────────────────────────── */

  /** Saves fills not seen before. Returns how many were new. */
  private async stage(
    clientId: string,
    fills: FillInput[],
    source: 'API' | 'TRADEBOOK',
    holdings: BrokerHolding[],
  ): Promise<number> {
    if (fills.length === 0) return 0;
    const days = [...new Set(fills.map((f) => f.day))];
    const known = await this.prisma.brokerFill.findMany({ where: { clientId, day: { in: days } } });
    const ids = new Set(known.map((f) => f.id));

    // The two sources should agree on trade IDs. If one ever prints them
    // differently, the same total from the other source is the same trade.
    const groupOf = (f: { day: string; exchange: string; tradingSymbol: string; side: string }) =>
      `${f.day}|${f.exchange}|${bareSymbol(f.tradingSymbol)}|${f.side}`;
    const total = (rows: Array<{ day: string; exchange: string; tradingSymbol: string; side: string; quantity: number }>) => {
      const m = new Map<string, number>();
      for (const r of rows) m.set(groupOf(r), (m.get(groupOf(r)) ?? 0) + r.quantity);
      return m;
    };
    const incoming = total(fills);
    const other = total(known.filter((f) => f.source !== source));

    const isinBySymbol = this.isinsOf(holdings);
    let added = 0;
    for (const f of fills) {
      const id = fillId(clientId, f);
      const group = groupOf(f);
      if (ids.has(id) || Math.abs((other.get(group) ?? -1) - incoming.get(group)!) < 1e-4) continue;
      ids.add(id);
      const { tradeId: _tradeId, ...data } = f;
      await this.prisma.brokerFill.create({
        data: {
          id,
          clientId,
          ...data,
          isin: f.isin ?? isinBySymbol.get(bareSymbol(f.tradingSymbol)) ?? null,
          // Written out: on MongoDB a `ticker: null` filter does not match a field that is absent.
          ticker: null,
          source,
        },
      });
      added += 1;
    }
    return added;
  }

  private isinsOf(holdings: BrokerHolding[]): Map<string, string> {
    return new Map(holdings.filter((h) => !h.isFund && h.isin).map((h) => [bareSymbol(h.symbol), h.isin!]));
  }

  /**
   * Finds the Orbit360 symbol for each fill that has none: by ISIN, preferring the
   * listing the client's ledger already uses, then by exchange symbol. A name
   * that cannot be confirmed stays open for a person rather than being guessed.
   */
  private async resolveTickers(clientId: string, holdings: BrokerHolding[]): Promise<void> {
    const open = await this.prisma.brokerFill.findMany({ where: { clientId, ticker: null } });
    if (open.length === 0) return;

    const isinBySymbol = this.isinsOf(holdings);
    const used = await this.prisma.transaction.findMany({
      where: { clientId, ticker: { not: null } },
      select: { ticker: true },
      distinct: ['ticker'],
    });
    const own = used.map((t) => t.ticker!.toUpperCase());
    const ownSet = new Set(own);
    const ownByIsin = new Map([...(await this.isins.describe(own))].map(([ticker, s]) => [s.isin.toUpperCase(), ticker]));

    const groups = new Map<string, typeof open>();
    for (const f of open) {
      const key = `${f.exchange}|${f.tradingSymbol}`;
      groups.set(key, [...(groups.get(key) ?? []), f]);
    }
    for (const fills of groups.values()) {
      const { exchange, tradingSymbol } = fills[0];
      const isin = fills.find((f) => f.isin)?.isin ?? isinBySymbol.get(bareSymbol(tradingSymbol)) ?? null;
      let ticker: string | null = null;
      if (isin) ticker = ownByIsin.get(isin) ?? (await this.isins.resolve([isin])).get(isin) ?? null;
      if (!ticker) {
        const nse = `${stripSeries(tradingSymbol)}.NS`;
        const bse = `${bareSymbol(tradingSymbol)}.BO`;
        const listed = (await this.isins.describe([nse])).get(nse);
        // A known ISIN outranks the name: BSE and NSE can use one symbol for two companies.
        if (listed && (!isin || listed.isin === isin)) ticker = ownByIsin.get(listed.isin.toUpperCase()) ?? nse;
        else if (exchange === 'BSE' && ownSet.has(bse)) ticker = bse;
        else if (exchange === 'NSE' && ownSet.has(nse)) ticker = nse;
      }
      if (!ticker && !isin) continue;
      await this.prisma.brokerFill.updateMany({
        where: { id: { in: fills.map((f) => f.id) } },
        data: { ...(ticker ? { ticker } : {}), ...(isin ? { isin } : {}) },
      });
    }
  }

  /* ── Comparison ────────────────────────────────────────────────────────── */

  /** Compares the last reading with Orbit360's book at the close before it, and keeps the result. */
  private async compare(clientId: string): Promise<void> {
    const snapshot = await this.latestSnapshot(clientId);
    if (!snapshot) return;
    const holdings = snapshot.holdings as unknown as BrokerHolding[];
    const asOf = addDays(snapshot.day, -1);
    try {
      const context = await this.reconciliation.context(
        clientId,
        { date: asOf, isins: holdings.map((h) => h.isin).filter((i): i is string => !!i), symbols: [] },
        SYNC_ACTOR,
      );
      const report = reconcileHoldings(asOf, new Date(), context, holdings, await this.trades(clientId));
      await this.prisma.brokerConnection.update({ where: { clientId }, data: { lastReport: asJson(report) } });
    } catch (error) {
      await this.prisma.brokerConnection.update({
        where: { clientId },
        data: { lastError: `The holdings were read but could not be compared. ${this.messageOf(error)}` },
      });
    }
  }

  /* ── Helpers ───────────────────────────────────────────────────────────── */

  private latestSnapshot(clientId: string) {
    return this.prisma.brokerSnapshot.findFirst({ where: { clientId }, orderBy: { day: 'desc' } });
  }

  private async client(clientId: string, actor: Actor) {
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { id: true, ownerId: true, name: true, market: true },
    });
    assertCanAccessClient(actor, client);
    if (client!.market !== 'INDIA') throw new BadRequestException('Zerodha accounts belong to clients in the India book');
    return client!;
  }

  private hasSession(row: BrokerConnection | null): boolean {
    return !!row?.accessTokenEnc && !!row.tokenExpiresAt && row.tokenExpiresAt.getTime() > Date.now();
  }

  /** What the browser may know. Secrets and tokens never leave the server. */
  private describe(row: BrokerConnection | null) {
    return {
      configured: !!row?.apiKey && !!row.apiSecretEnc,
      zerodhaUserId: row?.zerodhaUserId ?? null,
      apiKey: row?.apiKey ?? null,
      loggedIn: this.hasSession(row),
      autoBook: row?.autoBook ?? false,
      lastLoginAt: row?.lastLoginAt ?? null,
      lastSyncAt: row?.lastSyncAt ?? null,
      lastError: row?.lastError ?? null,
    };
  }

  private messageOf(error: unknown): string {
    if (error instanceof HttpException) {
      const body = error.getResponse() as { message?: string | string[] } | string;
      const message = typeof body === 'string' ? body : body.message;
      return Array.isArray(message) ? message.join(' ') : (message ?? error.message);
    }
    if (error instanceof KiteError) return error.message;
    this.logger.error(error);
    return 'Something went wrong on the server. The details are in its log.';
  }

  /**
   * Runs one writer per client at a time, across processes: the schedule, a
   * click and a local copy of the API can all reach the same database. Written
   * as a raw command because Prisma's updateMany on MongoDB reads first and
   * writes after, which two callers can both pass.
   */
  private async locked<T>(clientId: string, work: () => Promise<T>): Promise<T> {
    await this.prisma.brokerConnection.upsert({ where: { clientId }, create: { clientId }, update: {} });
    const now = new Date();
    const until = new Date(now.getTime() + LOCK_MS);
    const res = (await this.prisma.$runCommandRaw({
      update: 'broker_connections',
      updates: [
        {
          q: { _id: clientId, $or: [{ lockedUntil: null }, { lockedUntil: { $lt: { $date: now.toISOString() } } }] },
          u: { $set: { lockedUntil: { $date: until.toISOString() } } },
        },
      ],
    })) as { n?: number };
    if (!res.n) throw new ConflictException('This account is being synced right now. Try again in a minute.');
    try {
      return await work();
    } finally {
      await this.prisma.brokerConnection.updateMany({ where: { clientId, lockedUntil: until }, data: { lockedUntil: null } });
    }
  }
}
