/**
 * Undoes an applied corporate action, for every client or for some.
 *
 * Each client's application was saved as an import batch, so this is Upload
 * History's undo run over those batches, with its checks for anything booked
 * on top since. A demerger also moves symbols between holdings and keeps its
 * own exact inverse (CorporateActionService.rollback).
 */
import { restateNativeCost } from '../../holdings/native-trade';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import type { CorporateAction, CorporateActionLedger, Prisma } from '@prisma/client';
import { Actor } from '../../common/ownership-scope';
import { PrismaService } from '../../common/prisma/prisma.service';
import { ImportHistoryService } from '../../imports/universal/import-history.service';
import { retryOnConflict } from '../../imports/universal/import-change-recorder.service';
import { actionLabel } from '../applied-batch';
import { CorporateActionAuditService, RequestContext } from '../audit.service';
import { CorporateActionService } from '../corporate-action.service';
import { CASH_TYPES, RATIO_FAMILY } from '../corporate-action.dedupe';
import { normalize } from '../ratio';

type Db = Prisma.TransactionClient;
type Line = CorporateActionLedger & { client: { name: string } };

export interface UndoPlan {
  clients: Array<{ clientId: string; clientName: string; rows: number }>;
  conflicts: string[];
  warnings: string[];
}

/** Lines applied before the Hub recorded batches can be undone when the holding is still what the action left. */
const LEGACY_TYPES = new Set<string>([...RATIO_FAMILY, ...CASH_TYPES]);
const same = (a: number, b: number) => Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 1e-9);

@Injectable()
export class CorporateActionUndoService {
  constructor(
    private prisma: PrismaService,
    private engine: CorporateActionService,
    private batches: ImportHistoryService,
    private audit: CorporateActionAuditService,
  ) {}

  async check(id: string, clientIds?: string[]): Promise<UndoPlan> {
    const action = await this.engine.findOrThrow(id);
    const lines = await this.lines(this.prisma, action, clientIds);
    const plan: UndoPlan = {
      clients: lines.map((l) => ({ clientId: l.clientId, clientName: l.client.name, rows: l.transactionIds.length })),
      conflicts: [],
      warnings: [],
    };
    if (action.actionType === 'DEMERGER') return plan;
    for (const line of lines) {
      const found = line.importBatchId ? await this.batches.checkIn(this.prisma, line.importBatchId) : { conflicts: await this.legacyConflicts(this.prisma, action, line), warnings: [] as string[] };
      plan.conflicts.push(...found.conflicts.map((c) => `${line.client.name}: ${c}`));
      plan.warnings.push(...found.warnings.map((w) => `${line.client.name}: ${w}`));
    }
    return plan;
  }

  async undo(id: string, clientIds: string[] | undefined, actor: Actor, request?: RequestContext): Promise<{ clients: number; rows: number }> {
    const action = await this.engine.findOrThrow(id);
    if (action.actionType === 'DEMERGER') {
      await this.lines(this.prisma, action, clientIds);
      const done = await this.engine.rollback(id, actor, { reason: 'Undone in the Corporate Actions Hub', request });
      return { clients: done.clientsReversed, rows: done.transactionsDeleted };
    }
    if (action.status !== 'PROCESSED') throw new BadRequestException(`${actionLabel(action)} is not applied, so there is nothing to undo.`);

    const result = await retryOnConflict(() =>
      this.prisma.$transaction(
        async (db) => {
          // Every check runs again in here, on what the books say now.
          const lines = await this.lines(db, action, clientIds);
          const conflicts: string[] = [];
          let rows = 0;
          for (const line of lines) {
            try {
              rows += line.importBatchId ? (await this.batches.rollbackIn(db, line.importBatchId)).removed : await this.undoLegacy(db, action, line);
            } catch (error) {
              if (!(error instanceof ConflictException)) throw error;
              const body = error.getResponse() as { message?: string | string[] };
              conflicts.push(...[body.message ?? error.message].flat().map((m) => `${line.client.name}: ${m}`));
            }
          }
          // Throwing abandons the whole undo: it is for all of them or none.
          if (conflicts.length) throw new ConflictException(conflicts);
          await db.corporateActionLedger.updateMany({
            where: { id: { in: lines.map((l) => l.id) } },
            data: { status: 'REVERSED', errorMessage: 'Undone', transactionIds: [], importBatchId: null },
          });
          const left = await db.corporateActionLedger.count({ where: { corporateActionId: id, status: 'APPLIED' } });
          if (left === 0) await db.corporateAction.update({ where: { id }, data: { status: 'CANCELLED', processingDate: null, notes: 'Undone' } });
          return { clients: lines.length, rows, left };
        },
        { timeout: 55_000, maxWait: 10_000 },
      ),
    );
    await this.audit.record({
      corporateActionId: id,
      action: 'ROLLED_BACK',
      actor,
      before: { status: action.status },
      after: { status: result.left === 0 ? 'CANCELLED' : 'PROCESSED', clients: result.clients, transactionsDeleted: result.rows },
      reason: 'Undone in the Corporate Actions Hub',
      request,
    });
    return { clients: result.clients, rows: result.rows };
  }

  private async lines(db: Db, action: CorporateAction, clientIds?: string[]): Promise<Line[]> {
    if (clientIds && action.actionType === 'DEMERGER') throw new BadRequestException('A demerger is undone for every client together.');
    const lines = await db.corporateActionLedger.findMany({
      where: { corporateActionId: action.id, status: 'APPLIED', ...(clientIds ? { clientId: { in: clientIds } } : {}) },
      include: { client: { select: { name: true } } },
      orderBy: { createdAt: 'asc' },
    });
    if (lines.length === 0) throw new BadRequestException(`${actionLabel(action)} is not applied to ${clientIds ? 'these clients' : 'any client'}.`);
    return lines as Line[];
  }

  /* ── Applied before batches were recorded ──────────────────────────────── */

  private movedPosition = (l: Line) => !same(l.quantityBefore, l.quantityAfter) || !same(l.averageCostBefore, l.averageCostAfter);

  private async legacyConflicts(db: Db, action: CorporateAction, line: Line): Promise<string[]> {
    if (line.transactionIds.length === 0 && !this.movedPosition(line)) return [];
    if (!LEGACY_TYPES.has(action.actionType)) return ['It was applied before undo was available for this kind of action.'];
    if (!this.movedPosition(line)) return [];
    const holding = await db.holding.findFirst({ where: { clientId: line.clientId, ticker: line.symbol } });
    if (!holding || !same(holding.quantity, line.quantityAfter) || !same(holding.averageCost, line.averageCostAfter)) {
      return ['The holding has changed since. Reverse those later trades or edits first.'];
    }
    return [];
  }

  private async undoLegacy(db: Db, action: CorporateAction, line: Line): Promise<number> {
    const conflicts = await this.legacyConflicts(db, action, line);
    if (conflicts.length) throw new ConflictException(conflicts);
    if (this.movedPosition(line)) {
      const holding = await db.holding.findFirstOrThrow({ where: { clientId: line.clientId, ticker: line.symbol } });
      const marketValue = normalize(line.quantityBefore * holding.currentPrice);
      await db.holding.update({
        where: { id: holding.id },
        data: { quantity: line.quantityBefore, averageCost: line.averageCostBefore, ...restateNativeCost(holding, line.averageCostBefore), marketValue, unrealizedPnL: normalize(marketValue - line.quantityBefore * line.averageCostBefore) },
      });
    }
    return (await db.transaction.deleteMany({ where: { id: { in: line.transactionIds } } })).count;
  }
}
