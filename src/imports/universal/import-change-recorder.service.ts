import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { OPEN_STATUSES, RowJson, changeTypeOf } from './import-rollback';

const json = (row: unknown) => JSON.parse(JSON.stringify(row)) as Prisma.InputJsonObject;

/** Mongo aborts one of two transactions that write the same row. The loser simply runs again. */
export async function retryOnConflict<T>(run: () => Promise<T>, attempts = 4): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await run();
    } catch (error) {
      if (i >= attempts || (error as { code?: string }).code !== 'P2034') throw error;
      await new Promise((r) => setTimeout(r, 50 * i));
    }
  }
}

/**
 * Books one file row and notes what it changed, in one database transaction:
 * the holding, its ledger rows and their import_batch_changes entries are all
 * saved, or none are.
 */
@Injectable()
export class ImportChangeRecorder {
  constructor(private prisma: PrismaService) {}

  async record(
    scope: { batchId: string; clientId: string; ticker: string | null; references: string[] },
    write: (db: Prisma.TransactionClient) => Promise<unknown>,
  ): Promise<void> {
    await retryOnConflict(() =>
      this.prisma.$transaction(
        async (db) => {
          // Writing the batch row is what makes an undo and a running import
          // take turns: whichever commits second sees the other's work.
          const { count } = await db.importBatch.updateMany({
            where: { id: scope.batchId, status: { in: OPEN_STATUSES } },
            data: { updatedAt: new Date() },
          });
          if (count === 0) throw new Error('This import was undone while it was still running');

          const before = await this.read(db, scope);
          await write(db);
          const after = await this.read(db, scope);

          const known = new Set(before.ledger.map((t) => t.id));
          const booked = after.ledger.filter((t) => !known.has(t.id));
          if (booked.length === 0) throw new Error('The booked row could not be read back, so nothing was saved');
          for (const row of booked) {
            await db.importBatchChange.create({
              data: { batchId: scope.batchId, clientId: scope.clientId, entityType: 'transaction', entityId: row.id, changeType: 'inserted', afterJson: json(row) },
            });
          }
          if (after.holding && after.holding.updatedAt.getTime() !== before.holding?.updatedAt.getTime()) {
            await this.noteHolding(db, scope, before.holding, after.holding);
          }
        },
        { timeout: 30_000, maxWait: 10_000 },
      ),
    );
  }

  private async read(db: Prisma.TransactionClient, { clientId, ticker, references }: { clientId: string; ticker: string | null; references: string[] }) {
    return {
      holding: ticker ? await db.holding.findUnique({ where: { clientId_ticker: { clientId, ticker } } }) : null,
      ledger: await db.transaction.findMany({ where: { clientId, reference: { in: references } } }),
    };
  }

  /** One entry per holding per batch: the first "before" stands, the "after" moves on. */
  private async noteHolding(
    db: Prisma.TransactionClient,
    { batchId, clientId }: { batchId: string; clientId: string },
    before: ({ id: string } & RowJson) | null,
    after: { id: string } & RowJson,
  ) {
    const noted = await db.importBatchChange.findFirst({ where: { batchId, entityType: 'holding', entityId: after.id } });
    if (noted) {
      await db.importBatchChange.update({
        where: { id: noted.id },
        data: { changeType: changeTypeOf(noted.beforeJson as RowJson | null, after), afterJson: json(after) },
      });
      return;
    }
    await db.importBatchChange.create({
      data: {
        batchId,
        clientId,
        entityType: 'holding',
        entityId: after.id,
        changeType: changeTypeOf(before, after),
        ...(before ? { beforeJson: json(before) } : {}),
        afterJson: json(after),
      },
    });
  }
}
