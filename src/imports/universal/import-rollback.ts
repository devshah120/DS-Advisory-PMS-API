import { CLOSED_POSITION_EPSILON, derive } from '../../holdings/ledger-replay';

/**
 * The rules of undoing an import, with no database in them.
 *
 * Undo puts back what a row said before the import. That is only safe while
 * the row still says what the import left it saying, so every restore is
 * checked against `after` first.
 */

/** Batch statuses. The first release of the importer wrote OPEN and DONE. */
export const OPEN_STATUSES = ['open', 'OPEN'];
export const UNDOABLE_STATUSES = [...OPEN_STATUSES, 'completed', 'DONE'];

export type BatchStatus = 'open' | 'completed' | 'rolled_back';
export function batchStatus(stored: string): BatchStatus {
  if (stored === 'rolled_back') return 'rolled_back';
  return OPEN_STATUSES.includes(stored) ? 'open' : 'completed';
}

export type ChangeType = 'inserted' | 'updated' | 'closed';
/** A row as stored, or as it comes back out of a JSON column. */
export type RowJson = Record<string, any>;

export interface Change {
  entityType: 'holding' | 'transaction';
  entityId: string;
  clientId: string;
  changeType: ChangeType;
  before: RowJson | null;
  after: RowJson;
}

/** How people read a batch id: short enough to say, long enough to find. */
export const shortId = (id: string) => id.slice(-6).toUpperCase();

/** 'closed' is a position sold down to zero. The row itself always stays. */
export function changeTypeOf(before: RowJson | null, after: RowJson): ChangeType {
  if (!before) return 'inserted';
  return before.quantity > CLOSED_POSITION_EPSILON && after.quantity <= CLOSED_POSITION_EPSILON ? 'closed' : 'updated';
}

const near = (a: number, b: number) => Math.abs((a ?? 0) - (b ?? 0)) <= 1e-7 * Math.max(1, Math.abs(a ?? 0), Math.abs(b ?? 0));

/** Has the position moved since the import? Prices move on their own and do not count. */
export function positionMoved(after: RowJson, now: RowJson): boolean {
  return !near(after.quantity, now.quantity) || !near(after.averageCost, now.averageCost) || !near(after.realizedPnL, now.realizedPnL);
}

/** Has someone edited a ledger row the import wrote? */
export function transactionEdited(after: RowJson, now: RowJson): boolean {
  return (
    after.type !== now.type ||
    after.ticker !== now.ticker ||
    !near(after.quantity, now.quantity) ||
    !near(after.amount, now.amount) ||
    new Date(after.date).getTime() !== new Date(now.date).getTime()
  );
}

/** What an import writes onto an existing holding besides its position. */
const DETAILS = ['company', 'sector', 'industry', 'country', 'exchange', 'theme', 'currentPrice'] as const;

/**
 * The update that puts a holding back. Quantity, cost and realised gain are
 * exact. A name, sector or price is put back only if it is still the one the
 * import wrote, so a later Edit Security is kept.
 */
export function restoredHolding(before: RowJson, after: RowJson, now: RowJson) {
  const details = Object.fromEntries(
    DETAILS.filter((f) => (now[f] ?? null) === (after[f] ?? null)).map((f) => [f, before[f] ?? null]),
  );
  const samePrice = 'currentPrice' in details;
  const value = samePrice
    ? { marketValue: before.marketValue, unrealizedPnL: before.unrealizedPnL }
    : derive(before.quantity, before.averageCost, now.currentPrice);
  return {
    ...details,
    // Only a rename changes the symbol.
    ...(before.ticker !== after.ticker ? { ticker: before.ticker as string } : {}),
    quantity: before.quantity as number,
    averageCost: before.averageCost as number,
    realizedPnL: before.realizedPnL as number,
    // Written only where a native cost exists on either side of the import.
    ...(before.averageCostNative != null || now.averageCostNative != null
      ? {
          averageCostNative: (before.averageCostNative ?? null) as number | null,
          tradeCurrency: (before.tradeCurrency ?? null) as string | null,
        }
      : {}),
    ...value,
  };
}

export interface ChangeCounts {
  /** Ledger rows written. */
  added: number;
  /** Holdings that did not exist before. */
  opened: number;
  updated: number;
  closed: number;
}

export const NO_CHANGES: ChangeCounts = { added: 0, opened: 0, updated: 0, closed: 0 };

export function countChanges(rows: Array<{ entityType: string; changeType: string; n?: number }>): ChangeCounts {
  const counts = { ...NO_CHANGES };
  for (const { entityType, changeType, n = 1 } of rows) {
    if (entityType === 'transaction') counts.added += n;
    else if (changeType === 'inserted') counts.opened += n;
    else if (changeType === 'closed') counts.closed += n;
    else counts.updated += n;
  }
  return counts;
}
