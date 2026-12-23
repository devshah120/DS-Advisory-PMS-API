import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { isImportArtifact, isHouseBaselineDate } from '../../analytics/calculators/flows';
import { AuditService } from '../../audit/audit.service';
import { displaySymbol, Market } from '../../common/market-scope';
import { Actor, clientWhere } from '../../common/ownership-scope';
import { PrismaService } from '../../common/prisma/prisma.service';
import { LOT_TRANSFER_TYPES } from '../../analytics/calculators/flows';
import { CORPORATE_ACTION_BATCH } from '../../corporate-actions/applied-batch';
import { assertLedgerWritesAllowed } from '../../corporate-actions/demerger-lock';
import { POSITION_MOVING_TYPES, istDay, replayLots } from '../../holdings/ledger-replay';
import { retryOnConflict } from './import-change-recorder.service';
import {
  Change,
  ChangeCounts,
  NO_CHANGES,
  RowJson,
  UNDOABLE_STATUSES,
  batchStatus,
  countChanges,
  positionMoved,
  restoredHolding,
  shortId,
  transactionEdited,
} from './import-rollback';

type Db = Prisma.TransactionClient;

const PAGE_SIZE = 25;
/** Everything but the row outcomes, which run to megabytes on a large file. */
const LIGHT = {
  id: true, fileName: true, mode: true, clientIds: true, status: true, imported: true, skipped: true, failed: true, createdAt: true, rolledBackAt: true,
} satisfies Prisma.ImportBatchSelect;
type Batch = Prisma.ImportBatchGetPayload<{ select: typeof LIGHT }>;

const POSITION_TYPES = new Set<string>(POSITION_MOVING_TYPES);
const key = (r: { clientId: string; ticker?: string | null }) => `${r.clientId}|${r.ticker}`;
const listed = (xs: string[]) => {
  const names = [...new Set(xs)];
  return names.length > 6 ? `${names.slice(0, 6).join(', ')} and ${names.length - 6} more` : names.join(', ');
};

/** What stands between a batch and its undo. */
export interface UndoCheck {
  counts: ChangeCounts;
  /** Any one of these blocks the undo. */
  conflicts: string[];
  /** Worth knowing, but not a reason to stop. */
  warnings: string[];
}

/** Upload History: what every file import did, and taking one back. */
@Injectable()
export class ImportHistoryService {
  constructor(
    private prisma: PrismaService,
    private audit: AuditService,
  ) {}

  /* ── Reading ───────────────────────────────────────────────────────────── */

  /** Newest first. A batch is listed only for someone who may see every client in it. */
  async list(query: { market: Market; clientIds?: string[]; status?: string; page?: number }, actor: Actor) {
    const mine = await this.prisma.client.findMany({
      where: { AND: [clientWhere(actor), { market: query.market }] },
      select: { id: true, name: true, broker: true, accountNumber: true },
    });
    const byId = new Map(mine.map((c) => [c.id, c]));
    const wanted = query.clientIds?.length ? query.clientIds.filter((id) => byId.has(id)) : [...byId.keys()];
    const found = await this.prisma.importBatch.findMany({
      // A corporate action's batches are listed and undone in its own hub.
      where: { clientIds: { hasSome: wanted }, mode: { not: CORPORATE_ACTION_BATCH } },
      select: LIGHT,
      orderBy: { createdAt: 'desc' },
    });

    const others = [...new Set(found.flatMap((b) => b.clientIds))].filter((id) => !byId.has(id));
    const outOfReach = new Set(
      others.length ? (await this.prisma.client.findMany({ where: { id: { in: others } }, select: { id: true } })).map((c) => c.id) : [],
    );
    const visible = found.filter((b) => !b.clientIds.some((id) => outOfReach.has(id)) && (!query.status || batchStatus(b.status) === query.status));

    const page = Math.max(1, query.page ?? 1);
    const shown = visible.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    const grouped = await this.prisma.importBatchChange.groupBy({
      by: ['batchId', 'entityType', 'changeType'],
      where: { batchId: { in: shown.map((b) => b.id) } },
      _count: { _all: true },
    });
    return {
      total: visible.length,
      page,
      pageSize: PAGE_SIZE,
      items: shown.map((b) => {
        const rows = grouped.filter((g) => g.batchId === b.id).map((g) => ({ ...g, n: g._count._all }));
        // Imported before changes were recorded: the row count is all there is.
        const counts = rows.length ? countChanges(rows) : { ...NO_CHANGES, added: b.imported };
        const status = batchStatus(b.status);
        return {
          id: b.id,
          shortId: shortId(b.id),
          uploadedAt: b.createdAt,
          fileName: b.fileName,
          mode: b.mode,
          clients: b.clientIds.map((id) => byId.get(id) ?? { id, name: 'Deleted client', broker: '', accountNumber: '' }),
          ...counts,
          skipped: b.skipped,
          failed: b.failed,
          status,
          rolledBackAt: b.rolledBackAt,
          canUndo: status !== 'rolled_back' && counts.added + counts.opened + counts.updated + counts.closed > 0,
        };
      }),
    };
  }

  /** The exact rows a batch changed. Still readable after the undo. */
  async changes(id: string, actor: Actor) {
    const batch = await this.batchFor(id, actor);
    const rows = await this.prisma.importBatchChange.findMany({ where: { batchId: batch.id }, orderBy: { createdAt: 'asc' } });
    // A row that touched no holding (a dividend) carries no name, so the book supplies it.
    const names = new Map(
      (await this.prisma.holding.findMany({ where: { clientId: { in: batch.clientIds } }, select: { clientId: true, ticker: true, company: true } })).map((h) => [key(h), h.company]),
    );
    const named = <T extends { clientId: string; ticker: string | null }>(t: T) => ({ ...t, company: names.get(key(t)) ?? null });
    if (rows.length === 0 && batch.imported > 0) return { recorded: false, holdings: [] as never[], transactions: (await this.bookedRows(batch.id)).map(named) };

    const holdings = rows.filter((r) => r.entityType === 'holding');
    // The names as imported outlive an undo, which may have removed the holding.
    for (const r of holdings) names.set(key({ clientId: r.clientId, ticker: (r.afterJson as RowJson).ticker }), (r.afterJson as RowJson).company);
    const position = (r: RowJson | null) => (r ? { quantity: r.quantity, averageCost: r.averageCost } : null);
    return {
      recorded: true,
      holdings: holdings.map((r) => {
        const after = r.afterJson as RowJson;
        return { id: r.id, clientId: r.clientId, changeType: r.changeType, ticker: after.ticker, company: after.company, before: position(r.beforeJson as RowJson | null), after: position(after) };
      }),
      transactions: rows
        .filter((r) => r.entityType === 'transaction')
        .map((r) => {
          const t = r.afterJson as RowJson;
          return named({ id: r.id, clientId: r.clientId, type: String(t.type).toLowerCase(), ticker: (t.ticker ?? null) as string | null, date: istDay(new Date(t.date)), quantity: t.quantity ?? null, price: t.price ?? null, amount: t.amount });
        }),
    };
  }

  /** What an undo would do, and why it cannot, without doing it. */
  async check(id: string, actor: Actor): Promise<UndoCheck> {
    const batch = await this.batchFor(id, actor);
    if (batchStatus(batch.status) === 'rolled_back') throw new ConflictException('This import is already rolled back');
    return (await this.assess(batch, this.prisma)).check;
  }

  /* ── Undo ──────────────────────────────────────────────────────────────── */

  /**
   * Deletes what the batch inserted and restores what it changed, in one
   * database transaction. Every check runs again inside it, so a trade booked
   * after the confirmation opened still blocks the undo.
   */
  async rollback(id: string, actor: Actor) {
    const batch = await this.batchFor(id, actor);
    const done = await retryOnConflict(() =>
      this.prisma.$transaction(
        (db) => this.rollbackIn(db, batch),
        // Mongo itself ends a transaction at 60 seconds.
        { timeout: 55_000, maxWait: 10_000 },
      ),
    );
    await this.audit.record({
      actor,
      action: 'IMPORT_ROLLBACK',
      entityType: 'Import',
      entityId: batch.id,
      entityLabel: batch.fileName,
      clientId: batch.clientIds.length === 1 ? batch.clientIds[0] : null,
      after: done,
      summary: `Undid import #${shortId(batch.id)} ${batch.fileName}: ${done.removed} transactions removed, ${done.restored} holdings restored, ${done.reopened} reopened`,
    });
    return { id: batch.id, ...done };
  }

  /** What undoing one batch would do. For the corporate action hub, whose batches are not reachable by id here. */
  async checkIn(db: Db, id: string): Promise<UndoCheck> {
    return (await this.assess(await this.light(db, id), db)).check;
  }

  /** Undoes one batch inside the caller's transaction. */
  async rollbackIn(db: Db, target: Batch | string) {
    const batch = typeof target === 'string' ? await this.light(db, target) : target;
    // First, so that two undos, or an undo and an import still running,
    // cannot both go ahead.
    const { count } = await db.importBatch.updateMany({
      where: { id: batch.id, status: { in: UNDOABLE_STATUSES } },
      data: { status: 'rolled_back', rolledBackAt: new Date() },
    });
    if (count === 0) throw new ConflictException('This import is already rolled back');

    const { check, changes, live } = await this.assess(batch, db);
    if (check.conflicts.length) throw new ConflictException(check.conflicts);
    if (changes.length === 0) throw new ConflictException('This import changed nothing, so there is nothing to undo');

    const inserted = (type: Change['entityType']) => changes.filter((c) => c.entityType === type && c.changeType === 'inserted').map((c) => c.entityId);
    const { count: removed } = await db.transaction.deleteMany({ where: { id: { in: inserted('transaction') } } });
    await db.holding.deleteMany({ where: { id: { in: inserted('holding') } } });
    for (const c of changes) {
      if (c.changeType === 'inserted') continue;
      await db.holding.update({ where: { id: c.entityId }, data: restoredHolding(c.before!, c.after, live.get(c.entityId)!) });
    }
    return { removed, holdingsRemoved: check.counts.opened, restored: check.counts.updated, reopened: check.counts.closed };
  }

  private light(db: Db, id: string): Promise<Batch> {
    return db.importBatch.findUniqueOrThrow({ where: { id }, select: LIGHT });
  }

  private async assess(batch: Batch, db: Db): Promise<{ check: UndoCheck; changes: Change[]; live: Map<string, RowJson> }> {
    const conflicts: string[] = [];
    const warnings: string[] = [];

    const recorded = await db.importBatchChange.findMany({ where: { batchId: batch.id } });
    let changes: Change[];
    if (recorded.length === 0 && batch.imported > 0) {
      const legacy = await this.legacyChanges(batch, db);
      changes = legacy.changes;
      if (legacy.unknown.length) {
        conflicts.push(
          `This import was made before change history was kept, and it changed holdings the client already had (${listed(legacy.unknown)}). Their earlier quantity and cost were not saved, so it cannot be undone automatically. Correct them on the Transactions page.`,
        );
      }
    } else {
      changes = recorded.map((r) => ({
        entityType: r.entityType as Change['entityType'],
        entityId: r.entityId,
        clientId: r.clientId,
        changeType: r.changeType as Change['changeType'],
        before: r.beforeJson as RowJson | null,
        after: r.afterJson as RowJson,
      }));
    }

    // A client deleted since took these rows with it.
    const alive = new Set((await db.client.findMany({ where: { id: { in: batch.clientIds } }, select: { id: true } })).map((c) => c.id));
    changes = changes.filter((c) => alive.has(c.clientId));

    const holdings = changes.filter((c) => c.entityType === 'holding');
    const booked = changes.filter((c) => c.entityType === 'transaction');
    const ownIds = new Set(booked.map((c) => c.entityId));
    const live = new Map<string, RowJson>();
    for (const h of await db.holding.findMany({ where: { id: { in: holdings.map((c) => c.entityId) } } })) live.set(h.id, h);
    const ledger = await db.transaction.findMany({ where: { id: { in: [...ownIds] } } });
    for (const t of ledger) live.set(t.id, t);

    /* 1. A later import wrote to the same rows */
    const overlapping = await db.importBatchChange.findMany({
      where: { entityId: { in: changes.map((c) => c.entityId) }, batchId: { not: batch.id } },
      select: { batchId: true, entityId: true },
    });
    const newer = await db.importBatch.findMany({
      where: { id: { in: [...new Set(overlapping.map((o) => o.batchId))] }, status: { in: UNDOABLE_STATUSES }, createdAt: { gt: batch.createdAt } },
      select: { id: true, fileName: true, mode: true },
      orderBy: { createdAt: 'desc' },
    });
    for (const b of newer) {
      if (b.mode === CORPORATE_ACTION_BATCH) conflicts.push(`${b.fileName} was applied to these holdings afterwards. Undo it first, in the Corporate Actions Hub.`);
      else conflicts.push(`A newer import (#${shortId(b.id)} / ${b.fileName}) modified these rows. Undo that newer import first to keep balances accurate.`);
    }
    const newerIds = new Set(newer.map((b) => b.id));
    const explained = new Set(overlapping.filter((o) => newerIds.has(o.batchId)).map((o) => o.entityId));

    /* 2. Anything else changed them: a trade, a split, an edit, a deletion */
    const moved = holdings.filter((c) => {
      const now = live.get(c.entityId);
      return !explained.has(c.entityId) && (!now || positionMoved(c.after, now));
    });
    const since = holdings.length
      ? (
          await db.transaction.findMany({
            where: {
              clientId: { in: [...new Set(holdings.map((c) => c.clientId))] },
              ticker: { in: [...new Set(holdings.map((c) => c.after.ticker as string))] },
              OR: [{ createdAt: { gt: batch.createdAt } }, { updatedAt: { gt: batch.createdAt } }],
            },
            select: { id: true, clientId: true, ticker: true, type: true, date: true },
          })
        ).filter((t) => !ownIds.has(t.id))
      : [];
    for (const c of moved) {
      const name = displaySymbol(c.after.ticker);
      const causes = since.filter((t) => key(t) === key({ clientId: c.clientId, ticker: c.after.ticker }) && POSITION_TYPES.has(t.type));
      if (!live.has(c.entityId)) conflicts.push(`${name} was removed from Holdings after this import, so its earlier position cannot be restored.`);
      else if (causes.length) {
        conflicts.push(`${name} has later activity: ${listed(causes.map((t) => `${t.type.toLowerCase().replace(/_/g, ' ')} on ${istDay(t.date)}`))}. Undoing this import would overwrite it. Reverse that first.`);
      } else conflicts.push(`${name} was edited after this import. Undoing it would overwrite that change.`);
    }

    const edited = booked.filter((c) => live.has(c.entityId) && transactionEdited(c.after, live.get(c.entityId)!));
    if (edited.length) conflicts.push(`${edited.length} imported transaction${edited.length === 1 ? ' was' : 's were'} edited after this import (${listed(edited.map((c) => displaySymbol(c.after.ticker ?? 'Fee')))}). Undoing it would lose those edits.`);
    const gone = booked.filter((c) => !live.has(c.entityId)).length;
    if (gone) warnings.push(`${gone} imported transaction${gone === 1 ? ' was' : 's were'} already deleted by hand.`);

    // A rename is undone by giving the holding its old symbol back.
    for (const c of holdings) {
      if (!c.before || c.before.ticker === c.after.ticker) continue;
      if (await db.holding.count({ where: { clientId: c.clientId, ticker: c.before.ticker } })) {
        conflicts.push(`${displaySymbol(c.before.ticker)} has been bought again since, so ${displaySymbol(c.after.ticker)} cannot take that symbol back. Move those trades first.`);
      }
    }

    /* 3. A demerger was booked on these lots */
    try {
      // The lot rows a corporate action wrote are locked to everything but its own undo.
      const ownLots = batch.mode === CORPORATE_ACTION_BATCH;
      await assertLedgerWritesAllowed(db as never, ledger.filter((t) => !ownLots || !LOT_TRANSFER_TYPES.has(t.type)));
    } catch (error) {
      conflicts.push((error as Error).message);
    }

    /* 4. The opening balance was struck from these rows */
    const baselines = await db.portfolioBaseline.findMany({
      where: { clientId: { in: [...alive] }, createdAt: { gt: batch.createdAt } },
      select: { clientId: true, baselineDate: true },
    });
    for (const b of baselines) {
      const inside = ledger.filter(
        (t) => t.clientId === b.clientId && POSITION_TYPES.has(t.type) && (t.date <= b.baselineDate || isImportArtifact(t, isHouseBaselineDate(b.baselineDate))),
      );
      if (inside.length) {
        conflicts.push(`The client's opening balance of ${istDay(b.baselineDate)} was created from this import (${listed(inside.map((t) => displaySymbol(t.ticker ?? '')))}). It would keep counting these holdings after an undo, so the opening balance has to be corrected first.`);
      }
    }

    /* Income booked on these positions since stays where it is */
    const touched = new Set(holdings.map((c) => key({ clientId: c.clientId, ticker: c.after.ticker })));
    const income = since.filter((t) => t.type === 'DIVIDEND' && touched.has(key(t)));
    if (income.length) {
      warnings.push(`${income.length} dividend${income.length === 1 ? '' : 's'} booked after this import (${listed(income.map((t) => displaySymbol(t.ticker ?? '')))}) will stay in the ledger. Check ${income.length === 1 ? 'it' : 'them'} afterwards.`);
    }

    return { check: { counts: countChanges(changes), conflicts, warnings }, changes, live };
  }

  /**
   * A batch from before import_batch_changes: its rows are found again by the
   * ledger references it saved. Only positions it opened itself can be undone.
   * Anything it added to had a prior state nobody wrote down.
   */
  private async legacyChanges(batch: Batch, db: Db): Promise<{ changes: Change[]; unknown: string[] }> {
    const full = await db.importBatch.findUniqueOrThrow({ where: { id: batch.id }, select: { results: true } });
    const references = (full.results as RowJson[]).filter((r) => r.status === 'imported' && r.reference).flatMap((r) => [r.reference, `${r.reference}-D`]);
    const rows = await db.transaction.findMany({
      where: { clientId: { in: batch.clientIds }, reference: { in: references }, createdAt: { gte: batch.createdAt } },
      orderBy: { date: 'asc' },
    });
    const changes = rows.map((t): Change => ({ entityType: 'transaction', entityId: t.id, clientId: t.clientId, changeType: 'inserted', before: null, after: t }));

    const unknown: string[] = [];
    const positions = new Map<string, typeof rows>();
    for (const t of rows) if (t.ticker && POSITION_TYPES.has(t.type)) positions.set(key(t), [...(positions.get(key(t)) ?? []), t]);
    for (const lots of positions.values()) {
      const { clientId, ticker } = lots[0];
      const holding = await db.holding.findUnique({ where: { clientId_ticker: { clientId, ticker: ticker! } } });
      if (!holding || holding.createdAt < batch.createdAt) {
        unknown.push(displaySymbol(ticker!));
        continue;
      }
      const { quantity, costBasis, realizedPnL } = replayLots(lots);
      changes.push({
        entityType: 'holding', entityId: holding.id, clientId, changeType: 'inserted', before: null,
        after: { ticker, quantity, averageCost: quantity > 0 ? costBasis / quantity : 0, realizedPnL },
      });
    }
    return { changes, unknown };
  }

  /** The row outcomes a batch without change history did keep. */
  private async bookedRows(id: string) {
    const { results } = await this.prisma.importBatch.findUniqueOrThrow({ where: { id }, select: { results: true } });
    return (results as RowJson[])
      .filter((r) => r.status === 'imported')
      .map((r, i) => ({ id: `${id}-${i}`, clientId: r.clientId, type: String(r.action).toLowerCase(), ticker: (r.ticker ?? null) as string | null, date: r.date, quantity: r.quantity ?? null, price: r.quantity && r.amount ? r.amount / r.quantity : null, amount: r.amount ?? 0 }));
  }

  /** 404 for a batch that is absent, or that holds any client the caller may not see. */
  private async batchFor(id: string, actor: Actor): Promise<Batch> {
    const batch = await this.prisma.importBatch.findUnique({ where: { id }, select: LIGHT });
    const ids = batch?.clientIds ?? [];
    const [existing, mine] = await Promise.all([
      this.prisma.client.count({ where: { id: { in: ids } } }),
      this.prisma.client.count({ where: { AND: [clientWhere(actor), { id: { in: ids } }] } }),
    ]);
    if (!batch || mine === 0 || mine !== existing) throw new NotFoundException('Import not found');
    if (batch.mode === CORPORATE_ACTION_BATCH) throw new ConflictException('This is a corporate action. Undo it in the Corporate Actions Hub.');
    return batch;
  }
}
