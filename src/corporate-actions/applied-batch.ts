/**
 * The undo log of one corporate action on one client.
 *
 * Applying an action writes the same record a file import does: an
 * ImportBatch, and one ImportBatchChange per row with the row before and
 * after. Undoing either is then one piece of code, with one set of checks (see
 * imports/universal/import-history.service.ts).
 */
import { Prisma } from '@prisma/client';
import type { CorporateAction } from '@prisma/client';
import { changeTypeOf } from '../imports/universal/import-rollback';
import { displaySymbol } from '../common/market-scope';
import type { TxClient } from './processors/processor.interface';
import { ADDITIVE_RATIO_TYPES, formatRatioLabel } from './ratio';

export const CORPORATE_ACTION_BATCH = 'corporate_action';

type Row = { id: string; [field: string]: unknown };
const json = (row: unknown) => JSON.parse(JSON.stringify(row)) as Prisma.InputJsonObject;

const NAMES: Partial<Record<CorporateAction['actionType'], string>> = {
  STOCK_SPLIT: 'split', REVERSE_SPLIT: 'reverse split', BONUS_ISSUE: 'bonus', STOCK_DIVIDEND: 'stock dividend',
  DIVIDEND: 'dividend', SPECIAL_DIVIDEND: 'special dividend', TICKER_CHANGE: 'ticker change', RIGHTS_ISSUE: 'rights issue',
};

/** 'APH split 2:1 (3 Sep 2026)', for lists and messages. */
export function actionLabel(a: Pick<CorporateAction, 'symbol' | 'actionType' | 'oldRatio' | 'newRatio' | 'exDate' | 'effectiveDate'>): string {
  const name = NAMES[a.actionType] ?? a.actionType.toLowerCase().replace(/_/g, ' ');
  const on = (a.exDate ?? a.effectiveDate).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' });
  // A bonus is spoken new:held and a split new:old, which is the same order.
  const ratio = a.oldRatio && a.newRatio && (ADDITIVE_RATIO_TYPES.has(a.actionType) || a.actionType.endsWith('SPLIT')) ? ` ${formatRatioLabel(a.oldRatio, a.newRatio)}` : '';
  return `${displaySymbol(a.symbol)} ${name}${ratio} (${on})`;
}

/** Saves what one client's change did. Runs inside the transaction that made it. */
export async function recordAppliedBatch(
  tx: TxClient,
  input: { action: CorporateAction; clientId: string; userId: string; before: readonly Row[]; after: readonly Row[]; transactionIds: readonly string[] },
): Promise<string> {
  const { action, clientId } = input;
  const batch = await tx.importBatch.create({
    data: {
      userId: input.userId,
      fileName: actionLabel(action),
      mode: CORPORATE_ACTION_BATCH,
      source: CORPORATE_ACTION_BATCH,
      corporateActionId: action.id,
      clientIds: [clientId],
      status: 'completed',
      imported: input.transactionIds.length,
      heldAtStart: {},
    },
    select: { id: true },
  });
  const was = new Map(input.before.map((h) => [h.id, h]));
  const written = await tx.transaction.findMany({ where: { id: { in: [...input.transactionIds] } } });
  await tx.importBatchChange.createMany({
    data: [
      ...written.map((t) => ({ batchId: batch.id, clientId, entityType: 'transaction', entityId: t.id, changeType: 'inserted', afterJson: json(t) })),
      ...input.after.map((h) => {
        const before = was.get(h.id) ?? null;
        return {
          batchId: batch.id, clientId, entityType: 'holding', entityId: h.id, changeType: changeTypeOf(before, h),
          ...(before ? { beforeJson: json(before) } : {}),
          afterJson: json(h),
        };
      }),
    ],
  });
  return batch.id;
}
