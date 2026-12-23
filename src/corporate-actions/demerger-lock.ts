/**
 * The ledger edits a booked demerger cannot survive, refused at the door.
 *
 * A demerger's rows are derived from the parent's lots as they stood on the
 * eve of the record date. Anything that changes those lots afterwards — a
 * corrected price, a deleted buy, a back-dated purchase — leaves the booked
 * rows describing a book that no longer exists: the cost apportioned to the
 * resulting company is wrong, or a client is missing shares they are owed.
 * Editing or deleting one of the demerger's own rows is worse, because the
 * Transactions page then moves the Holding by the difference and the scheme
 * is half-undone.
 *
 * The correct path for every one of these is the Event Center: amend the
 * demerger (which rolls it back, lets the correction land on the original
 * ledger, and re-books from the record date) or roll it back outright. So the
 * write paths ask here first and refuse with that instruction.
 *
 * Rules, for each PROCESSED demerger:
 *   1. Its own rows (lot transfers, a fractional sale) are not editable.
 *   2. A position-moving row in the PARENT dated on or before the record date
 *      would change the lots the scheme was booked on.
 *   3. After a rename, a position-moving row in the OLD symbol dated after the
 *      record date belongs to the renamed one.
 *   4. A row in the renamed or resulting symbol dated before the record date
 *      describes shares that did not exist yet.
 */
import { BadRequestException } from '@nestjs/common';
import type { CorporateAction, Market } from '@prisma/client';
import { LOT_TRANSFER_TYPES } from '../analytics/calculators/flows';
import { tradeDay } from './dividend-entitlement';
import { demergerTermsOf, parentSymbolAfter } from './demerger';

/** Row types whose change moves a position's quantity or lots. */
const POSITION_TYPES = new Set([
  'BUY',
  'SELL',
  'SPLIT',
  'BONUS',
  'REVERSE_SPLIT',
  'SPINOFF',
  'MERGER',
  'ACQUISITION',
  'DELISTING_SETTLEMENT',
  'RIGHTS_SUBSCRIPTION',
  'TRANSFER',
]);

/** A ledger row as it is, or as a write would leave it. */
export interface LedgerTouch {
  ticker: string | null;
  type: string;
  date: Date;
  corporateActionId?: string | null;
}

type Demerger = Pick<
  CorporateAction,
  'id' | 'symbol' | 'newSymbol' | 'newCompany' | 'recordDate' | 'exDate' | 'effectiveDate' | 'details' | 'market'
>;

/** The reason a touch is refused, or null. Pure, for the unit tests. */
export function demergerLockReason(touch: LedgerTouch, demergers: readonly Demerger[]): string | null {
  for (const a of demergers) {
    const t = demergerTermsOf(a);
    const parentAfter = parentSymbolAfter(t);
    const scheme = `the ${display(t.parentSymbol)} demerger of ${t.recordDate.toISOString().slice(0, 10)}`;
    const fix = 'Amend or roll back the demerger in the Event Center instead.';

    if (touch.corporateActionId === a.id) {
      return `This row was written by ${scheme} and can only change with it. ${fix}`;
    }
    if (!touch.ticker || !POSITION_TYPES.has(touch.type)) continue;

    const market = a.market as Market;
    const day = tradeDay(touch.date, market);
    const recordDay = tradeDay(t.recordDate, market);

    if (touch.ticker === t.parentSymbol && day <= recordDay) {
      return (
        `${display(touch.ticker)} on ${day} is on or before the record date of ${scheme}, so it would change ` +
        `the lots the scheme was booked on. Amend the demerger: it rolls back, takes the correction, and re-books.`
      );
    }
    if (touch.ticker === t.parentSymbol && parentAfter !== t.parentSymbol && day > recordDay) {
      return `${display(t.parentSymbol)} trades as ${display(parentAfter)} since ${recordDay}; book this under ${display(parentAfter)}.`;
    }
    if ((touch.ticker === parentAfter || touch.ticker === t.resultingSymbol) && touch.ticker !== t.parentSymbol && day < recordDay) {
      return `${display(touch.ticker)} did not exist before ${recordDay} (${scheme}); a trade before then belongs to ${display(t.parentSymbol)}.`;
    }
  }

  // A demerger, rename or merger row is engine data whichever action wrote it.
  if (LOT_TRANSFER_TYPES.has(touch.type)) {
    return 'Demerger, rename and merger lot rows are written by the corporate-action engine and cannot be edited here. Undo the action in the Corporate Actions Hub instead.';
  }
  return null;
}

/**
 * Throws a 400 explaining the right path when any touch is refused. One read
 * of the (few) booked demergers per call, skipped entirely for writes that do
 * not move a position.
 */
export async function assertLedgerWritesAllowed(
  db: { corporateAction: { findMany(args: unknown): Promise<Demerger[]> } },
  touches: readonly LedgerTouch[],
): Promise<void> {
  const relevant = touches.filter(
    (t) => t.corporateActionId || LOT_TRANSFER_TYPES.has(t.type) || (t.ticker && POSITION_TYPES.has(t.type)),
  );
  if (relevant.length === 0) return;

  const demergers = await db.corporateAction.findMany({
    where: { actionType: 'DEMERGER', status: 'PROCESSED' },
    select: {
      id: true,
      symbol: true,
      newSymbol: true,
      newCompany: true,
      recordDate: true,
      exDate: true,
      effectiveDate: true,
      details: true,
      market: true,
    },
  });

  for (const touch of relevant) {
    const reason = demergerLockReason(touch, demergers);
    if (reason) throw new BadRequestException(reason);
  }
}

function display(symbol: string): string {
  return symbol.replace(/\.(NS|BO)$/, '');
}
