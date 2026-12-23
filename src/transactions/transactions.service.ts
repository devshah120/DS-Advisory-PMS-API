import { editNativeTrade } from '../holdings/native-trade';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { assertLedgerWritesAllowed } from '../corporate-actions/demerger-lock';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../common/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { CreateTransactionDto } from './dto/create-transaction.dto';
import { CreateCashFlowDto } from './dto/create-cash-flow.dto';
import { CreateDividendDto } from './dto/create-dividend.dto';
import { UpdateTransactionDto } from './dto/update-transaction.dto';
import {
  Actor,
  assertCanAccessClient,
  relatedClientWhere,
} from '../common/ownership-scope';
import {
  CLOSED_POSITION_EPSILON,
  POSITION_MOVING_TYPES,
  ReplayedPosition,
  derive,
  replayLots,
} from '../holdings/ledger-replay';

type PositionKey = { clientId: string; ticker: string | null };

/** The plain client, or a transaction the caller has open and wants a write to commit with. */
type Db = Prisma.TransactionClient;

/**
 * Prisma stores SCREAMING_CASE enums; the HTTP contract is lowercase — the same
 * convention ClientsService.serialize() already follows.
 *
 * Without this the API hands back "CASH_DEPOSIT" while the frontend's
 * TransactionType union is 'cash_deposit', so every type comparison silently
 * fails: the tab filters match nothing and the badges render the raw enum.
 */
const serialize = <T extends { type: string }>(tx: T) => ({
  ...tx,
  type: tx.type.toLowerCase(),
});

@Injectable()
export class TransactionsService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  /** One audit line per deleted row, so each transaction's history stands alone. */
  private async auditDeletes(rows: Array<Record<string, any>>, actor: Actor) {
    await Promise.all(
      rows.map((row) =>
        this.audit.record({
          actor,
          action: 'TRANSACTION_DELETE',
          entityType: 'Transaction',
          entityId: row.id,
          entityLabel: row.ticker ?? row.type,
          clientId: row.clientId,
          before: row,
          summary: `Deleted ${String(row.type).toLowerCase()}${row.ticker ? ` ${row.ticker}` : ''}${
            row.quantity != null ? ` ${row.quantity}` : ''
          } on ${new Date(row.date).toISOString().slice(0, 10)}`,
        }),
      ),
    );
  }

  /**
   * Every write path takes `clientId` straight from the payload, so each one
   * must prove the caller owns that client first — otherwise a manager could
   * post trades into another manager's book by id alone, which corrupts data
   * rather than merely reading it.
   */
  private async assertOwnsClient(clientId: string, actor: Actor) {
    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      select: { id: true, ownerId: true },
    });
    assertCanAccessClient(actor, client);
  }

  async create(createTransactionDto: CreateTransactionDto, actor: Actor, db: Db = this.prisma) {
    await this.assertOwnsClient(createTransactionDto.clientId, actor);
    await assertLedgerWritesAllowed(this.prisma, [
      {
        ticker: createTransactionDto.ticker ?? null,
        type: createTransactionDto.type,
        date: new Date(createTransactionDto.date),
      },
    ]);
    const tx = await db.transaction.create({
      data: {
        ...createTransactionDto,
        date: new Date(createTransactionDto.date),
      },
    });
    return serialize(tx);
  }

  /**
   * Books shares that arrived without a purchase (a bonus issue, an allotment
   * credited to the demat) as a BONUS row: a positive share delta, zero cost,
   * no cash.
   *
   * BONUS is the one non-cash type that every engine reads the same way.
   * Reconstruction and ledger-replay add it as a share delta that leaves the
   * cost basis whole, and FIFO opens a zero-cost lot dated the day it arrived.
   * TRANSFER and CORPORATE_ACTION look like better names, but reconstruction
   * treats both as inert. An "adjustment" written as either would change no
   * figure anywhere, and a reconciliation re-run would still show the gap.
   *
   * The stored Holding moves through syncHoldings() by exactly the delta, as a
   * Transactions-page edit does. A symbol the book has never held gets an
   * empty Holding row first so there is something to move. If the ledger
   * write then fails, that row is removed again.
   */
  async createShareAdjustment(
    input: {
      clientId: string;
      ticker: string;
      quantity: number;
      date: Date;
      description?: string;
      reference?: string;
      /** Classification for a Holding row this creates; ignored when one exists. */
      profile?: {
        company?: string;
        sector?: string;
        industry?: string;
        country?: string;
        exchange?: string;
        currentPrice?: number;
      };
    },
    actor: Actor,
    db: Db = this.prisma,
  ) {
    const { clientId, ticker, quantity, date } = input;
    await this.assertOwnsClient(clientId, actor);
    if (!(quantity > 0)) {
      throw new BadRequestException('A share adjustment must add shares; book a SELL to remove them');
    }
    await assertLedgerWritesAllowed(this.prisma, [{ ticker, type: 'BONUS', date }]);

    const existing = await db.holding.findUnique({
      where: { clientId_ticker: { clientId, ticker } },
      select: { id: true },
    });
    let createdId: string | null = null;
    if (!existing) {
      const p = input.profile ?? {};
      const created = await db.holding.create({
        data: {
          clientId,
          ticker,
          company: p.company?.trim() || ticker,
          sector: p.sector?.trim() || 'Unclassified',
          industry: p.industry?.trim() || 'Unclassified',
          country: p.country?.trim() || 'Unknown',
          exchange: p.exchange?.trim() || 'Unknown',
          quantity: 0,
          averageCost: 0,
          currentPrice: p.currentPrice ?? 0,
          marketValue: 0,
        },
        select: { id: true },
      });
      createdId = created.id;
    }

    try {
      const tx = await this.syncHoldings([{ clientId, ticker }], () =>
        db.transaction.create({
          data: {
            clientId,
            ticker,
            type: 'BONUS',
            quantity,
            price: 0,
            amount: 0,
            date,
            description: input.description ?? `Share adjustment +${quantity} ${ticker}`,
            reference: input.reference,
          },
        }),
        db,
      );
      return serialize(tx);
    } catch (error) {
      // A caller's transaction takes the empty row back with it.
      if (createdId && db === this.prisma) {
        try {
          await this.prisma.holding.delete({ where: { id: createdId } });
        } catch {
          // Leaves an empty row at zero quantity, which the book reads as closed.
        }
      }
      throw error;
    }
  }

  /**
   * Record a dividend received.
   *
   * Cash that arrived and is attributable to a holding. It raises the client's
   * return under BOTH methods — see calculators/flows.ts, where DIVIDEND is a
   * positive flow for the transactional method, and where a cash-flow client's
   * dividend is left to accrue inside the NAV rather than being counted as a
   * client withdrawal (it is the portfolio earning, not the client taking money
   * out).
   */
  async createDividend(dto: CreateDividendDto, actor: Actor, db: Db = this.prisma) {
    await this.assertOwnsClient(dto.clientId, actor);
    const tx = await db.transaction.create({
      data: {
        clientId: dto.clientId,
        ticker: dto.ticker,
        type: 'DIVIDEND',
        amount: Math.abs(dto.amount),
        quantity: dto.quantity,
        date: new Date(dto.date),
        description: dto.description,
        reference: dto.reference,
      },
    });
    return serialize(tx);
  }

  /**
   * Record an external cash flow for a cash-flow-basis client.
   *
   * This is a Transaction row like any other — a separate collection would mean
   * two ledgers to keep in step, and the XIRR engine would have to union them.
   * The direction is stored as the TYPE and the amount is always kept positive,
   * so `buildFlows` can derive the sign from the type rather than trusting
   * whatever sign the operator happened to type in.
   */
  async createCashFlow(dto: CreateCashFlowDto, actor: Actor) {
    await this.assertOwnsClient(dto.clientId, actor);
    const tx = await this.prisma.transaction.create({
      data: {
        clientId: dto.clientId,
        type: dto.direction === 'in' ? 'CASH_DEPOSIT' : 'CASH_WITHDRAWAL',
        amount: Math.abs(dto.amount),
        date: new Date(dto.date),
        description: dto.description,
        reference: dto.reference,
      },
    });
    return serialize(tx);
  }

  /**
   * The caller's clients' activity — what the Transactions page lists.
   *
   * Transactions carry no owner of their own; they inherit it from the client
   * they belong to, so the filter is a relation hop (`client: { ownerId }`)
   * rather than a column match. Same for every read below.
   */
  async findAll(actor: Actor, skip = 0, take = 100) {
    const rows = await this.prisma.transaction.findMany({
      where: relatedClientWhere(actor),
      skip,
      take,
      orderBy: { date: 'desc' },
    });
    return rows.map(serialize);
  }

  async findByClient(clientId: string, actor: Actor, skip = 0, take = 10) {
    // Merging the ownership filter into the same query means an unowned
    // clientId simply returns an empty page — no separate existence check, and
    // no way to tell "no transactions" from "not your client".
    const rows = await this.prisma.transaction.findMany({
      where: { clientId, ...relatedClientWhere(actor) },
      skip,
      take,
      orderBy: { date: 'desc' },
    });
    return rows.map(serialize);
  }

  /**
   * The dated lot history behind ONE position — every buy and sell of a single
   * ticker in a single mandate, oldest first.
   *
   * Read off the ledger rather than the Holding row because the holding stores
   * only running aggregates (quantity, averageCost): it knows the position is
   * 39.89 shares at $162.95 average, but not that it was assembled from two
   * fills. That breakdown only exists here.
   *
   * Ordered ASCENDING, unlike the blotter views above — this is read as the
   * story of how a position was built, and a cost basis reads forwards.
   * Unpaginated: a single name in a single account is a handful of rows, and
   * partial lot history would misstate the cost basis it is used to explain.
   *
   * `relatedClientWhere` means an unowned clientId returns an empty list, so
   * this leaks nothing about another manager's book.
   */
  async findLots(clientId: string, ticker: string, actor: Actor) {
    const rows = await this.prisma.transaction.findMany({
      where: {
        clientId,
        // Ownership merged into the same query, exactly as findByClient does:
        // an unowned clientId then returns an empty list rather than another
        // manager's fills, with no separate existence check to keep in step.
        ...relatedClientWhere(actor),
        // Tickers are upper-cased on every write path (the importer and the
        // Add Position form both normalise), so match on the same casing
        // rather than trusting whatever the querystring carried.
        ticker: ticker.toUpperCase(),
        // Only the trades that MOVE the position. A dividend or a fee against
        // the same ticker is real, but it buys no shares — including it would
        // put rows in a cost-basis table that contribute no cost and no basis.
        type: { in: ['BUY', 'SELL'] },
      },
      orderBy: { date: 'asc' },
    });
    return rows.map(serialize);
  }

  async findOne(id: string, actor: Actor) {
    const tx = await this.prisma.transaction.findFirst({
      where: { id, ...relatedClientWhere(actor) },
    });
    return tx ? serialize(tx) : null;
  }

  /**
   * Correct an existing ledger row.
   *
   * Two things make this different from an ordinary PATCH:
   *
   * 1. Ownership is proved by the UPDATE ITSELF, not by a read beforehand.
   *    `updateMany` takes the same relation filter `remove` uses, so a row in
   *    another manager's book matches nothing and reports count 0 — the same
   *    indistinguishable 404. A findFirst-then-update would leave a window
   *    between the two, and would need the check kept in step by hand.
   *
   * 2. Only the keys actually sent are written. An absent key must not be
   *    confused with a cleared one: `{ ticker: undefined }` would tell Prisma
   *    to leave the ticker alone, which is right, but spreading the whole DTO
   *    would also push `undefined` over fields the form never showed. So the
   *    patch is assembled key by key, and an explicit `null` on a nullable
   *    field is preserved as a genuine "clear this".
   *
   * Return figures replay this ledger on every read, but the Holdings page
   * reads the stored Holding row, so the edit is carried onto it through
   * syncHoldings() — as a delete is.
   */
  async update(id: string, dto: UpdateTransactionDto, actor: Actor) {
    const data: Prisma.TransactionUncheckedUpdateManyInput = {};

    if (dto.type !== undefined) data.type = dto.type;
    if (dto.amount !== undefined) data.amount = dto.amount;
    if (dto.date !== undefined) data.date = new Date(dto.date);
    // The nullable columns: `null` clears, a value sets, absent leaves alone.
    if (dto.ticker !== undefined) data.ticker = dto.ticker;
    if (dto.quantity !== undefined) data.quantity = dto.quantity;
    if (dto.price !== undefined) data.price = dto.price;
    if (dto.description !== undefined) data.description = dto.description;
    if (dto.reference !== undefined) data.reference = dto.reference;

    // An empty patch would otherwise bump `updatedAt` and report success for a
    // save that changed nothing, so it is answered from the read instead.
    if (Object.keys(data).length === 0 && dto.amountNative === undefined && dto.fxRateToBase === undefined) {
      const current = await this.findOne(id, actor);
      if (!current) throw new NotFoundException('Transaction not found');
      return current;
    }

    // The whole row, not just the keys the lock needs: it is the audit line's
    // "before".
    const found = await this.prisma.transaction.findFirst({
      where: { id, ...relatedClientWhere(actor) },
    });
    if (!found) throw new NotFoundException('Transaction not found');

    // A trade in another currency: whichever side was corrected, amount, native
    // amount and rate are written together so they still multiply out.
    if (dto.amount !== undefined || dto.quantity !== undefined || dto.amountNative !== undefined || dto.fxRateToBase !== undefined) {
      const native = editNativeTrade(found, dto);
      if (native) Object.assign(data, native);
    }

    // Both the row as it is and as the edit would leave it: moving a trade
    // INTO a demerger's protected window is as damaging as editing one in it.
    await assertLedgerWritesAllowed(this.prisma, [
      found,
      {
        ticker: data.ticker !== undefined ? (data.ticker as string | null) : found.ticker,
        type: (data.type as string | undefined) ?? found.type,
        date: (data.date as Date | undefined) ?? found.date,
        corporateActionId: found.corporateActionId,
      },
    ]);
    const existing = { clientId: found.clientId, ticker: found.ticker };

    // A changed ticker moves the trade between two positions; both are synced.
    const positions: PositionKey[] = [existing];
    if (typeof dto.ticker === 'string') {
      positions.push({ clientId: existing.clientId, ticker: dto.ticker });
    }

    const { count } = await this.syncHoldings(positions, () =>
      this.prisma.transaction.updateMany({
        where: { id, ...relatedClientWhere(actor) },
        data,
      }),
    );
    if (count === 0) throw new NotFoundException('Transaction not found');

    // Re-read rather than trusting the patch: `updateMany` returns a count, not
    // the row, and the caller needs the whole corrected record to patch its
    // table with.
    const updated = await this.prisma.transaction.findUnique({ where: { id } });
    if (!updated) throw new NotFoundException('Transaction not found');
    const changed = Object.keys(data).filter(
      (k) => JSON.stringify((found as any)[k]) !== JSON.stringify((updated as any)[k]),
    );
    await this.audit.record({
      actor,
      action: 'TRANSACTION_UPDATE',
      entityType: 'Transaction',
      entityId: id,
      entityLabel: updated.ticker ?? updated.type,
      clientId: updated.clientId,
      before: found,
      after: updated,
      summary: changed.length
        ? `Edited ${updated.type.toLowerCase()}${updated.ticker ? ` ${updated.ticker}` : ''}: ${changed.join(', ')}`
        : `Saved ${updated.type.toLowerCase()}${updated.ticker ? ` ${updated.ticker}` : ''} with no change`,
    });
    return serialize(updated);
  }

  /**
   * Deletes only if the row belongs to one of the caller's clients.
   *
   * `deleteMany` rather than `delete` because it accepts a relation filter,
   * which `delete` (unique-key only) does not — and a zero count is then the
   * signal that the row was absent OR someone else's, which is the same
   * indistinguishable 404 the rest of the codebase gives.
   */
  async remove(id: string, actor: Actor) {
    const where = { id, ...relatedClientWhere(actor) };
    const found = await this.prisma.transaction.findFirst({ where });
    if (!found) throw new NotFoundException('Transaction not found');
    await assertLedgerWritesAllowed(this.prisma, [found]);
    const existing = { clientId: found.clientId, ticker: found.ticker };

    const { count } = await this.syncHoldings([existing], () =>
      this.prisma.transaction.deleteMany({ where }),
    );
    if (count === 0) throw new NotFoundException('Transaction not found');
    await this.auditDeletes([found], actor);
    return { success: true, id };
  }

  /**
   * Deletes many rows in one statement, keeping only those the caller owns.
   *
   * Deliberately NOT all-or-nothing: the relation filter silently drops ids that
   * are absent or in another manager's book, and the caller is told how many
   * actually went. Rejecting the whole batch on one stale id would mean a row
   * deleted in another tab makes the rest of the selection undeletable.
   *
   * `deleted` is therefore the count the UI must trust when reconciling its
   * state — not `ids.length`.
   */
  async removeMany(ids: string[], actor: Actor) {
    // Duplicate ids in the payload would inflate nothing (deleteMany counts
    // rows, not ids), but they do bloat the IN list for no gain.
    const unique = [...new Set(ids)];
    const where = { id: { in: unique }, ...relatedClientWhere(actor) };

    const rows = await this.prisma.transaction.findMany({ where });
    // All or nothing here, unlike stale ids: a selection that sweeps up a
    // demerger's rows must not delete the rest and half-undo the scheme.
    await assertLedgerWritesAllowed(this.prisma, rows);
    const positions = rows.map((r) => ({ clientId: r.clientId, ticker: r.ticker }));

    const { count } = await this.syncHoldings(positions, () =>
      this.prisma.transaction.deleteMany({ where }),
    );

    if (count === 0) throw new NotFoundException('No matching transactions found');
    await this.auditDeletes(rows, actor);

    return { success: true, requested: unique.length, deleted: count };
  }

  /**
   * Runs a ledger write, then moves each affected stored Holding by exactly
   * what that write changed.
   *
   * The Holdings page reads the stored Holding row, not a replay. Before this,
   * deleting a duplicate trade here cleaned the ledger but left the position
   * doubled. That is how Prashant Salecha HUF's 2-Sep blotter stayed at
   * 2x on the Holdings page after its duplicate rows were deleted.
   *
   * Only the DIFFERENCE is applied: the position's ledger is replayed before
   * and after the write, and the change goes onto the stored row. A full
   * rebuild (HoldingsService.recomputeFromLedger) would be simpler, but some
   * positions' ledgers do not sum to their Holding yet — e.g. US books
   * opened from a baseline with no matching trades — and a rebuild would
   * overwrite those positions' quantity with the ledger's. A difference
   * leaves that gap as it was and still undoes exactly the trade removed.
   */
  private async syncHoldings<T>(positions: PositionKey[], write: () => Promise<T>, db: Db = this.prisma): Promise<T> {
    const keys = new Map<string, { clientId: string; ticker: string }>();
    for (const p of positions) {
      if (p.ticker) keys.set(`${p.clientId}|${p.ticker}`, { clientId: p.clientId, ticker: p.ticker });
    }

    const targets = [...keys.values()];
    const before = await Promise.all(targets.map((k) => this.replayPosition(k, db)));
    const result = await write();
    for (let i = 0; i < targets.length; i++) {
      await this.applyLedgerChange(targets[i], before[i], await this.replayPosition(targets[i], db), db);
    }
    return result;
  }

  private async replayPosition({ clientId, ticker }: { clientId: string; ticker: string }, db: Db) {
    const lots = await db.transaction.findMany({
      where: { clientId, ticker, type: { in: POSITION_MOVING_TYPES } },
      orderBy: { date: 'asc' },
    });
    return replayLots(lots);
  }

  private async applyLedgerChange(
    { clientId, ticker }: { clientId: string; ticker: string },
    before: ReplayedPosition,
    after: ReplayedPosition,
    db: Db,
  ) {
    const dq = after.quantity - before.quantity;
    const dc = after.costBasis - before.costBasis;
    const dr = after.realizedPnL - before.realizedPnL;
    // A dividend or fee row moves no position; don't bump the row's updatedAt.
    if (Math.abs(dq) < CLOSED_POSITION_EPSILON && Math.abs(dc) < 1e-6 && Math.abs(dr) < 1e-6) {
      return;
    }

    // A position deleted on the Holdings page has nothing left to correct.
    const holding = await db.holding.findFirst({ where: { clientId, ticker } });
    if (!holding) return;

    let quantity = holding.quantity + dq;
    let costBasis = holding.quantity * holding.averageCost + dc;
    // Also catches a stored row smaller than the trade removed from it, which
    // would otherwise go negative.
    if (quantity < CLOSED_POSITION_EPSILON) {
      quantity = 0;
      costBasis = 0;
    }
    const averageCost = quantity > 0 ? costBasis / quantity : 0;

    // The native cost moves by the same difference, while both sides of it are
    // known. An empty side is a known zero, not an unknown.
    const nativeOf = (p: ReplayedPosition) => (p.quantity > 0 ? p.costBasisNative : 0);
    const [nativeBefore, nativeAfter] = [nativeOf(before), nativeOf(after)];
    const heldNative = holding.quantity > 0 ? holding.averageCostNative : 0;
    let nativeCost: { averageCostNative?: number | null } = {};
    if (after.costBasisNative !== undefined || holding.averageCostNative != null) {
      const total =
        nativeBefore !== undefined && nativeAfter !== undefined && heldNative != null
          ? heldNative * holding.quantity + nativeAfter - nativeBefore
          : null;
      nativeCost = { averageCostNative: total !== null && total > 0 && quantity > 0 ? total / quantity : null };
    }

    await db.holding.update({
      where: { id: holding.id },
      data: {
        quantity,
        averageCost,
        realizedPnL: holding.realizedPnL + dr,
        ...derive(quantity, averageCost, holding.currentPrice),
        ...nativeCost,
      },
    });
  }

  async getClientCashFlow(clientId: string, actor: Actor) {
    return this.prisma.transaction.findMany({
      where: {
        clientId,
        ...relatedClientWhere(actor),
        type: { in: ['CASH_DEPOSIT', 'CASH_WITHDRAWAL'] },
      },
      orderBy: { date: 'asc' },
    });
  }

  async getRecentTransactions(clientId: string, actor: Actor, days = 30) {
    const since = new Date();
    since.setDate(since.getDate() - days);

    return this.prisma.transaction.findMany({
      where: {
        clientId,
        ...relatedClientWhere(actor),
        date: { gte: since },
      },
      orderBy: { date: 'desc' },
      take: 10,
    });
  }
}
