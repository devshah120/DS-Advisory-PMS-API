import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { Actor, clientWhere } from '../../common/ownership-scope';
import { Market, currencyForMarket, normalizeSymbol } from '../../common/market-scope';
import { isMutualFundSymbol } from '../../common/asset-class';
import { AuditService } from '../../audit/audit.service';
import { FxSpotService } from '../../fx/fx-spot.service';
import { HoldingsService } from '../../holdings/holdings.service';
import { CLOSED_POSITION_EPSILON } from '../../holdings/ledger-replay';
import { replayProblem } from '../../reconciliation/reconciliation.service';
import { TransactionsService } from '../../transactions/transactions.service';
import { CommitImportDto, CommitRowDto, ImportRowDto, PreviewImportDto } from './dto/universal-import.dto';
import {
  AccountClient,
  BOOKABLE_ACTIONS,
  CandidateRow,
  LedgerRow,
  NOT_BOOKED_REASON,
  bareTicker,
  findDuplicates,
  importReference,
  matchAccount,
  oversold,
  sequence,
} from './import-rules';
import { ImportChangeRecorder } from './import-change-recorder.service';
import { OPEN_STATUSES } from './import-rollback';
import { SecurityMatcherService, SecurityStatus, securityKey } from './security-matcher.service';

/** The first day a trade can count as made after the house's 30-June-2026 opening. */
const FIRST_LEDGER_DAY = '2026-07-01';

export type PreviewStatus =
  | 'NEW'
  | 'DUPLICATE'
  /** Dated before the opening position that already contains it. */
  | 'OPENING'
  /** Bookable once the user has looked at it. */
  | 'CHECK'
  | 'NOT_BOOKED'
  | 'NO_CLIENT';

export interface PreviewRow {
  key: string;
  clientId: string | null;
  securityKey: string | null;
  symbol: string | null;
  isin: string | null;
  company: string | null;
  security: SecurityStatus | null;
  status: PreviewStatus;
  reason: string | null;
  /** Ticked when the preview opens. */
  include: boolean;
  /** False when no tick can book it. */
  bookable: boolean;
  reference: string | null;
  fxRateToUsd: number | null;
}

export interface PreviewClient {
  id: string;
  name: string;
  broker: string;
  accountNumber: string;
  /** Holds nothing and has no ledger, so an opening position can be dated 30 June 2026. */
  emptyBook: boolean;
}

export interface ImportPreview {
  previewedAt: string;
  currency: string;
  accounts: Array<{ identifier: string; clientId: string | null; rows: number }>;
  clients: PreviewClient[];
  securities: Array<{ key: string; symbol: string | null; name: string | null; status: SecurityStatus; note: string | null; alternatives: Array<{ symbol: string; name: string }>; rows: number }>;
  rows: PreviewRow[];
}

export interface CommitOutcome {
  key: string;
  line: number;
  status: 'imported' | 'skipped' | 'failed';
  error: string | null;
}

/**
 * Previews and books the rows of any broker file.
 *
 * The browser reads and maps the file; the file never arrives here. `preview`
 * writes nothing: it says which client each row belongs to, which security it
 * is, and whether the book already has it. `commit` books only the rows the
 * user ticked, each through the path a hand-typed entry takes, so the ledger
 * and the Holding move together, and notes what each one changed so that
 * ImportHistoryService can undo it.
 */
@Injectable()
export class UniversalImportService {
  private readonly logger = new Logger(UniversalImportService.name);

  constructor(
    private prisma: PrismaService,
    private holdings: HoldingsService,
    private transactions: TransactionsService,
    private securities: SecurityMatcherService,
    private fx: FxSpotService,
    private audit: AuditService,
    private recorder: ImportChangeRecorder,
  ) {}

  /* ── Preview ───────────────────────────────────────────────────────────── */

  async preview(dto: PreviewImportDto, actor: Actor): Promise<ImportPreview> {
    const previewedAt = new Date().toISOString();
    const market = dto.market as Market;
    const currency = currencyForMarket(market);

    const all = await this.prisma.client.findMany({
      where: { ...clientWhere(actor), market },
      select: { id: true, name: true, broker: true, accountNumber: true },
    });
    const byId = new Map(all.map((c) => [c.id, c]));
    const { clientOf, accounts } = await this.assignAccounts(dto, all, byId);

    const clientIds = [...new Set(dto.rows.map(clientOf).filter((id): id is string => !!id))];
    const [holdings, ledger, baselines] = await Promise.all([
      this.prisma.holding.findMany({
        where: { clientId: { in: clientIds }, quantity: { gt: CLOSED_POSITION_EPSILON } },
        select: { clientId: true, ticker: true, company: true, quantity: true },
      }),
      this.prisma.transaction.findMany({
        where: { clientId: { in: clientIds } },
        select: { clientId: true, ticker: true, type: true, quantity: true, amount: true, date: true, reference: true },
      }),
      this.prisma.portfolioBaseline.findMany({ where: { clientId: { in: clientIds } }, select: { clientId: true, baselineDate: true } }),
    ]);
    const baselineOf = new Map(baselines.map((b) => [b.clientId, b.baselineDate]));
    // Interest and account fees carry a description, not a security. Asking the
    // user for its symbol would be asking about a row that needs none.
    const named = dto.rows.filter((r) => r.currency === currency && BOOKABLE_ACTIONS.has(r.action) && (r.action !== 'FEE' || r.isin || r.symbol));
    const matched = await this.securities.match(named, market, dto.symbolOverrides, holdings);
    const fxRate = await this.fxRates(dto.rows, market);

    /* Which client holds what, by the client's own spelling of the symbol */
    const heldBy = new Map<string, Map<string, { ticker: string; quantity: number; company: string }>>();
    for (const h of holdings) {
      const m = heldBy.get(h.clientId) ?? new Map();
      m.set(bareTicker(h.ticker), h);
      heldBy.set(h.clientId, m);
    }
    const ledgerBy = new Map<string, LedgerRow[]>();
    for (const t of ledger) ledgerBy.set(t.clientId, [...(ledgerBy.get(t.clientId) ?? []), t]);

    const rows: PreviewRow[] = dto.rows.map((r) => {
      const clientId = clientOf(r);
      const key = r.isin || r.symbol || r.amfiCode || r.name ? securityKey(r) : null;
      const m = key ? matched.get(key) : undefined;
      const own = clientId && m?.symbol ? heldBy.get(clientId)?.get(bareTicker(m.symbol)) : undefined;
      return {
        key: r.key,
        clientId,
        securityKey: key,
        // A share held on BSE stays on BSE, even when its ISIN resolves to NSE.
        symbol: own?.ticker ?? m?.symbol ?? null,
        isin: m?.isin ?? r.isin ?? null,
        company: own?.company ?? m?.name ?? r.name ?? null,
        security: own ? 'HELD' : m?.status ?? null,
        ...this.firstLook(r, m?.foreignCurrency ?? null, currency, market, clientId, own?.ticker ?? m?.symbol ?? null, own ? 'HELD' : m?.status ?? null, m?.note ?? null),
        reference: null as string | null,
        fxRateToUsd: fxRate(r),
      };
    });

    if (dto.mode === 'transactions') {
      for (const clientId of clientIds) {
        const mine = rows.flatMap((p, i) => (p.clientId === clientId ? [{ p, r: dto.rows[i] }] : []));
        this.compareWithBook(mine, heldBy.get(clientId) ?? new Map(), ledgerBy.get(clientId) ?? [], baselineOf.get(clientId) ?? null);
      }
    }

    const used = new Map<string, number>();
    for (const p of rows) if (p.securityKey) used.set(p.securityKey, (used.get(p.securityKey) ?? 0) + 1);

    return {
      previewedAt,
      currency,
      accounts,
      clients: clientIds.map((id) => ({
        ...byId.get(id)!,
        emptyBook: !heldBy.has(id) && !ledgerBy.has(id) && !baselineOf.has(id),
      })),
      securities: [...matched.values()].map((m) => ({
        key: m.key, symbol: m.symbol, name: m.name, status: m.status, note: m.note, alternatives: m.alternatives, rows: used.get(m.key) ?? 0,
      })),
      rows,
    };
  }

  private async assignAccounts(dto: PreviewImportDto, all: Array<AccountClient & { broker: string }>, byId: Map<string, unknown>) {
    if (dto.clientId && !byId.has(dto.clientId)) throw new NotFoundException('Client not found');
    const counts = new Map<string, number>();
    for (const r of dto.rows) if (r.account) counts.set(r.account, (counts.get(r.account) ?? 0) + 1);

    // One client chosen: the whole file is theirs, whatever an account column says.
    if (dto.clientId || counts.size === 0) {
      return { clientOf: () => dto.clientId ?? null, accounts: [] as ImportPreview['accounts'] };
    }
    const links = await this.prisma.brokerConnection.findMany({ where: { clientId: { in: all.map((c) => c.id) } }, select: { clientId: true, zerodhaUserId: true } });
    const zerodha = new Map(links.map((l) => [l.clientId, l.zerodhaUserId]));
    const candidates = all.map((c) => ({ ...c, zerodhaUserId: zerodha.get(c.id) ?? null }));

    const chosen = new Map<string, string | null>();
    for (const identifier of counts.keys()) {
      const picked = dto.accountMap[identifier];
      if (picked && !byId.has(picked)) throw new NotFoundException('Client not found');
      chosen.set(identifier, picked || matchAccount(identifier, candidates)?.id || null);
    }
    return {
      clientOf: (r: ImportRowDto) => (r.account ? chosen.get(r.account) ?? null : null),
      accounts: [...counts].map(([identifier, rows]) => ({ identifier, rows, clientId: chosen.get(identifier) ?? null })),
    };
  }

  /** What a row's own contents decide, before the client's book is looked at. */
  private firstLook(
    r: ImportRowDto,
    foreign: string | null,
    currency: string,
    market: Market,
    clientId: string | null,
    symbol: string | null,
    security: SecurityStatus | null,
    note: string | null,
  ): Pick<PreviewRow, 'status' | 'reason' | 'include' | 'bookable'> {
    const no = (status: PreviewStatus, reason: string) => ({ status, reason, include: false, bookable: false });
    const look = (reason: string) => ({ status: 'CHECK' as const, reason, include: false, bookable: true });
    if (!clientId) return no('NO_CLIENT', r.account ? `Choose the client for account ${r.account}` : 'No account on this row');
    if (!BOOKABLE_ACTIONS.has(r.action)) return no('NOT_BOOKED', NOT_BOOKED_REASON[r.action] ?? 'Not booked');
    if (r.currency !== currency) {
      return no('NOT_BOOKED', r.currency === 'USD' || r.currency === 'INR'
        ? `In ${r.currency}. This is the ${currency} book: import it to the client's ${r.currency === 'INR' ? 'India' : 'US'} account.`
        : `In ${r.currency}. Orbit360 keeps books in USD and INR only.`);
    }
    if (market === 'US' && r.isin?.startsWith('IN')) return no('NOT_BOOKED', 'An Indian security. Import it to an India client.');
    if (foreign) return no('NOT_BOOKED', `${symbol} trades in ${foreign}, so a ${currency} book would misvalue it.`);
    if (r.action !== 'FEE' && (!symbol || security === 'UNRESOLVED')) return no('CHECK', note ?? 'Enter the symbol for this security');
    if (r.date && r.date > new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10)) return no('CHECK', 'Dated in the future');
    if (security === 'NEEDS_LOOKUP') return look(note ?? 'New security. Check the symbol.');
    if (r.needsCheck) return look('A figure on this row does not add up. Check it against the file.');
    return { status: 'NEW', reason: security === 'UNCHECKED' ? 'The price source did not answer, so the symbol is unchecked.' : note, include: true, bookable: true };
  }

  /** Duplicates, trades the opening position already contains, and sales of shares not held. */
  private compareWithBook(
    mine: Array<{ p: PreviewRow; r: ImportRowDto }>,
    held: Map<string, { ticker: string; quantity: number }>,
    ledger: LedgerRow[],
    baselineDate: Date | null,
  ) {
    const rows = mine.filter(({ p, r }) => p.bookable && r.date);
    const seq = sequence(rows, ({ p, r }) => [p.symbol, r.action, r.date, r.quantity, r.tradeId || r.amount].join('|'));
    const candidates: CandidateRow[] = rows.map(({ p, r }, i) => {
      const c = { symbol: p.symbol ?? '', action: r.action, date: r.date!, quantity: r.quantity ?? null, amount: r.amount ?? null, tradeId: r.tradeId ?? null };
      p.reference = importReference({ ...c, seq: seq[i] });
      return { ...c, key: p.key, reference: p.reference };
    });
    const duplicates = findDuplicates(candidates, ledger);
    const started = held.size > 0 || ledger.length > 0 || !!baselineDate;

    for (const { p, r } of rows) {
      const dup = duplicates.get(p.key);
      const untick = (status: PreviewStatus, reason: string, bookable = true) => Object.assign(p, { status, reason, include: false, bookable });
      if (dup) {
        untick('DUPLICATE', dup.reason, !dup.exact);
        continue;
      }
      if (p.status !== 'NEW') continue;
      if (r.action === 'BONUS') {
        const problem = replayProblem(new Date(`${r.date}T00:00:00.000Z`), 'BONUS', baselineDate);
        if (problem) untick('OPENING', problem, false);
        else untick('CHECK', 'Bonus issues are booked automatically from corporate actions. Tick this only if it is missing.');
        continue;
      }
      const opening = this.openingConflict(r, p.symbol, held.has(bareTicker(p.symbol)), started, baselineDate);
      if (opening) untick('OPENING', opening);
    }

    const ticked = new Set(rows.filter(({ p }) => p.include).map(({ p }) => p.key));
    const short = oversold(candidates.filter((c) => ticked.has(c.key)), new Map([...held.values()].map((h) => [h.ticker, h.quantity])));
    for (const { p } of rows) {
      const have = short.get(p.key);
      if (have === undefined) continue;
      Object.assign(p, {
        status: 'CHECK',
        include: false,
        reason: have > 0 ? `Sells more than the ${Number(have.toFixed(4))} held at that point. An earlier purchase may be missing.` : 'Sells shares the book does not hold. An earlier purchase may be missing.',
      });
    }
  }

  /**
   * Why a row belongs to the history the 30-June-2026 opening replaced, or
   * null. Booking a purchase the opening position already contains would count
   * the shares twice.
   */
  private openingConflict(r: { action: string; date?: string | null }, symbol: string | null, isHeld: boolean, started: boolean, baselineDate: Date | null): string | null {
    const early = r.date! < FIRST_LEDGER_DAY;
    if (r.action === 'FEE' || r.action === 'DIVIDEND') {
      return early && started ? 'Before the 30 June 2026 opening, so it would not count in performance.' : null;
    }
    if (early && isHeld) return `The client already holds ${symbol}. A trade before 1 July 2026 is part of that position, so booking it would count the shares twice.`;
    if (baselineDate) return replayProblem(new Date(`${r.date}T00:00:00.000Z`), r.action === 'SELL' ? 'SELL' : 'BUY', baselineDate);
    return null;
  }

  /** USD per unit of the book's currency on each row's date. Null when no rate is available. */
  private async fxRates(rows: ImportRowDto[], market: Market): Promise<(r: ImportRowDto) => number | null> {
    if (market === 'US') return (r) => r.fxRate ?? (r.currency === 'USD' ? 1 : null);
    const days = [...new Set(rows.filter((r) => !r.fxRate && r.date && r.currency === 'INR').map((r) => r.date!))];
    let at: Awaited<ReturnType<FxSpotService['lookup']>> | null = null;
    if (days.length) {
      try {
        at = await this.fx.lookup(days.map((d) => new Date(`${d}T00:00:00.000Z`)));
      } catch (error) {
        this.logger.warn(`Import preview: no USD/INR rates (${(error as Error).message})`);
      }
    }
    return (r) => {
      if (r.fxRate) return r.fxRate;
      if (!at || !r.date || r.currency !== 'INR') return null;
      try {
        const { rate } = at(new Date(`${r.date}T00:00:00.000Z`));
        return rate > 0 ? Number((1 / rate).toFixed(8)) : null;
      } catch {
        return null;
      }
    };
  }

  /* ── Commit ────────────────────────────────────────────────────────────── */

  async commit(dto: CommitImportDto, actor: Actor) {
    const market = dto.market as Market;
    const ids = [...new Set(dto.rows.map((r) => r.clientId))];
    const clients = await this.prisma.client.findMany({ where: { AND: [clientWhere(actor), { id: { in: ids }, market }] }, select: { id: true } });
    if (clients.length !== ids.length) throw new NotFoundException('Client not found');

    const batch = await this.openBatch(dto, actor);
    const heldAtStart = await this.recordHeld(batch, ids);
    const baselines = await this.prisma.portfolioBaseline.findMany({ where: { clientId: { in: ids } }, select: { clientId: true, baselineDate: true } });
    const baselineOf = new Map(baselines.map((b) => [b.clientId, b.baselineDate]));

    const prepared = dto.rows.map((row) => {
      const symbol = row.symbol ? normalizeSymbol(row.symbol, market) : null;
      const day = row.date.slice(0, 10);
      const reference = row.reference ??
        importReference({ symbol: symbol ?? '', action: `SNAPSHOT-${row.action}`, date: day, quantity: row.quantity ?? null, amount: row.amount ?? null, seq: 0 });
      return { row, symbol, day, reference };
    });

    const references = prepared.flatMap((p) => [p.reference, `${p.reference}-D`]);
    const existing = await this.prisma.transaction.findMany({ where: { clientId: { in: ids }, reference: { in: references } }, select: { clientId: true, reference: true } });
    const booked = new Set(existing.map((t) => `${t.clientId}|${t.reference}`));
    // Trades someone booked while this preview was open. The batch's own rows
    // are not among them, or two identical fills would block each other.
    const own = new Set((batch.results as Array<{ reference?: string }>).map((r) => r.reference));
    const since = (
      await this.prisma.transaction.findMany({
        where: { clientId: { in: ids }, createdAt: { gt: new Date(dto.previewedAt) } },
        select: { clientId: true, ticker: true, type: true, quantity: true, amount: true, date: true, reference: true },
      })
    ).filter((t) => !own.has(t.reference ?? undefined));

    const outcomes: CommitOutcome[] = [];
    const results: Prisma.InputJsonValue[] = [];
    for (const { row, symbol, day, reference } of prepared) {
      let status: CommitOutcome['status'] = 'imported';
      let error: string | null = null;
      try {
        const skip = booked.has(`${row.clientId}|${reference}`)
          ? 'Already imported'
          : this.bookedSince(row, symbol, day, reference, since.filter((t) => t.clientId === row.clientId));
        if (skip) {
          status = 'skipped';
          error = skip;
        } else {
          this.assertBookable(dto, row, symbol, day, market, heldAtStart[row.clientId] ?? [], baselineOf.get(row.clientId) ?? null);
          await this.book(batch.id, row, symbol, day, reference, market, booked.has(`${row.clientId}|${reference}-D`), actor);
          booked.add(`${row.clientId}|${reference}`);
        }
      } catch (e) {
        status = 'failed';
        error = (e as Error).message;
      }
      outcomes.push({ key: row.key, line: row.line, status, error });
      results.push({
        line: row.line, clientId: row.clientId, ticker: symbol, isin: row.isin ?? null, action: row.action, quantity: row.quantity ?? null,
        amount: row.amount ?? null, currency: row.currency, fxRateToUsd: row.fxRateToUsd ?? null, date: day, status, reference, error,
      });
    }

    const count = (s: CommitOutcome['status']) => outcomes.filter((o) => o.status === s).length;
    const saved = await this.prisma.importBatch.update({
      where: { id: batch.id },
      data: {
        imported: { increment: count('imported') },
        skipped: { increment: count('skipped') },
        failed: { increment: count('failed') },
        results: { push: results },
      },
    });
    // Only an import still open is completed: one undone meanwhile stays undone.
    if (dto.final) await this.prisma.importBatch.updateMany({ where: { id: batch.id, status: { in: OPEN_STATUSES } }, data: { status: 'completed' } });
    if (dto.final) {
      await this.audit.recordImport(
        actor,
        `File import, ${dto.mode === 'holdings' ? 'holdings snapshot' : 'transaction history'}`,
        { total: saved.imported + saved.skipped + saved.failed, imported: saved.imported, skipped: saved.skipped, failed: saved.failed, results: saved.results },
        { fileName: saved.fileName, clientId: saved.clientIds.length === 1 ? saved.clientIds[0] : null },
      );
    }
    return { batchId: batch.id, imported: saved.imported, skipped: saved.skipped, failed: saved.failed, outcomes };
  }

  private async openBatch(dto: CommitImportDto, actor: Actor) {
    if (dto.batchId) {
      const batch = await this.prisma.importBatch.findFirst({ where: { id: dto.batchId, userId: actor.id } });
      if (!batch) throw new NotFoundException('Import not found');
      if (!OPEN_STATUSES.includes(batch.status)) throw new BadRequestException('This import is already finished');
      return batch;
    }
    if (dto.rows.length === 0) throw new BadRequestException('Tick at least one row to import');
    return this.prisma.importBatch.create({
      data: { userId: actor.id, fileName: dto.fileName, mode: dto.mode, presetName: dto.presetName ?? null, heldAtStart: {}, status: 'open', asOf: dto.asOf ? new Date(`${dto.asOf.slice(0, 10)}T00:00:00.000Z`) : null },
    });
  }

  /** What each client held before this batch touched it, noted once per client, before anything is booked. */
  private async recordHeld(batch: { id: string; heldAtStart: Prisma.JsonValue; clientIds: string[] }, ids: string[]): Promise<Record<string, string[]>> {
    const held = { ...((batch.heldAtStart ?? {}) as Record<string, string[]>) };
    const fresh = ids.filter((id) => !held[id]);
    if (fresh.length === 0) return held;
    const open = await this.prisma.holding.findMany({
      where: { clientId: { in: fresh }, quantity: { gt: CLOSED_POSITION_EPSILON } },
      select: { clientId: true, ticker: true },
    });
    for (const id of fresh) held[id] = open.filter((h) => h.clientId === id).map((h) => bareTicker(h.ticker));
    await this.prisma.importBatch.update({ where: { id: batch.id }, data: { heldAtStart: held, clientIds: [...new Set([...batch.clientIds, ...ids])] } });
    return held;
  }

  private bookedSince(row: CommitRowDto, symbol: string | null, day: string, reference: string, since: LedgerRow[]): string | null {
    if (since.length === 0) return null;
    const c: CandidateRow = { key: row.key, action: row.action, symbol: symbol ?? '', quantity: row.quantity ?? null, amount: row.amount ?? null, date: day, tradeId: null, reference };
    const dup = findDuplicates([c], since).get(row.key);
    return dup ? `${dup.reason}, booked while this preview was open` : null;
  }

  /** The preview's rules again: the browser's word is not enough to write on. */
  private assertBookable(dto: CommitImportDto, row: CommitRowDto, symbol: string | null, day: string, market: Market, held: string[], baselineDate: Date | null) {
    const currency = currencyForMarket(market);
    if (row.currency !== currency) throw new Error(`In ${row.currency}, but this is a ${currency} book`);
    if (!symbol && row.action !== 'FEE') throw new Error('No symbol');
    if (market === 'US' && symbol && (isMutualFundSymbol(symbol) || /\.(NS|BO)$/.test(symbol))) throw new Error('An Indian security cannot be booked to a US client');
    if (row.action !== 'BONUS' && !(row.amount! > 0)) throw new Error('No amount');
    if (['BUY', 'SELL', 'REINVEST', 'BONUS'].includes(row.action) && !(row.quantity! > 0)) throw new Error('No quantity');

    const isHeld = held.includes(bareTicker(symbol));
    if (dto.mode === 'holdings' || row.action === 'BONUS') {
      // The one early date a snapshot may use is the opening of a position the book has never held.
      if (dto.mode === 'holdings' && row.action === 'BUY' && !isHeld && !baselineDate) return;
      const problem = replayProblem(new Date(`${day}T00:00:00.000Z`), row.action === 'BONUS' ? 'BONUS' : row.action === 'SELL' ? 'SELL' : 'BUY', baselineDate);
      if (problem) throw new Error(problem);
      return;
    }
    if (row.confirmed || row.action === 'FEE' || row.action === 'DIVIDEND') return;
    const conflict = this.openingConflict({ action: row.action, date: day }, symbol, isHeld, true, baselineDate);
    if (conflict) throw new Error(conflict);
  }

  /** One file row, booked and recorded in one database transaction. */
  private async book(batchId: string, row: CommitRowDto, symbol: string | null, day: string, reference: string, market: Market, dividendBooked: boolean, actor: Actor) {
    const { clientId } = row;
    const date = new Date(`${day}T00:00:00.000Z`);
    const note = row.note?.trim();
    const sides = { BUY: 'BUY', REINVEST: 'BUY', SELL: 'SELL' } as const;
    const side = sides[row.action as keyof typeof sides];
    // Looks the security up over the network, so it runs before the transaction opens.
    const trade = side
      ? await this.holdings.prepareTrade({ clientId, market, symbol: symbol!, side, quantity: row.quantity!, amount: row.amount!, date, reference })
      : null;
    // A reinvested dividend is income first: booking only the purchase would
    // read the reinvested money as new capital and understate the return.
    const income = row.action === 'DIVIDEND' || (row.action === 'REINVEST' && !dividendBooked);
    const incomeReference = row.action === 'REINVEST' ? `${reference}-D` : reference;

    await this.recorder.record({ batchId, clientId, ticker: trade?.ticker ?? symbol, references: [reference, incomeReference] }, async (db) => {
      if (row.action === 'FEE') {
        await this.transactions.create(
          { clientId, type: 'FEES' as never, ...(symbol ? { ticker: symbol } : {}), amount: row.amount!, date: date.toISOString(), description: note || 'Fee from an imported statement', reference },
          actor,
          db,
        );
      }
      if (row.action === 'BONUS') {
        await this.transactions.createShareAdjustment({ clientId, ticker: symbol!, quantity: row.quantity!, date, description: note || `Bonus +${row.quantity} ${symbol}`, reference }, actor, db);
      }
      if (income) {
        await this.transactions.createDividend(
          {
            clientId,
            ticker: symbol!,
            amount: row.amount!,
            date: date.toISOString(),
            description: note || (row.action === 'REINVEST' ? 'Dividend reinvested' : 'Dividend'),
            reference: incomeReference,
          },
          actor,
          db,
        );
      }
      if (trade) await this.holdings.create(trade, actor, db);
    });
  }
}
