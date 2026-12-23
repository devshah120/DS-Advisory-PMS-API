import { normalize } from '../ratio';
import type { ClientImpact } from '../corporate-action.types';
import type { AffectedHolding, PlannedClientChange } from './processor.interface';

/** A client's line with nothing changed: the starting point for every processor. */
export function unchangedImpact(holding: AffectedHolding, status: string, note: string | null): ClientImpact {
  return {
    clientId: holding.clientId,
    clientName: holding.clientName,
    symbol: holding.ticker,
    quantityBefore: holding.quantity,
    quantityAfter: holding.quantity,
    averageCostBefore: holding.averageCost,
    averageCostAfter: holding.averageCost,
    marketValueBefore: holding.marketValue,
    marketValueAfter: holding.marketValue,
    cashImpact: 0,
    currency: holding.clientCurrency,
    fractionalShares: 0,
    status,
    note,
  };
}

/** A client the action leaves alone, because it cannot be applied or already was. */
export const unchanged = (holding: AffectedHolding, status: 'BLOCKED' | 'SKIPPED', note: string): PlannedClientChange => ({
  impact: unchangedImpact(holding, status, note),
  transactions: [],
  holdingUpdate: null,
  newHolding: null,
});

export function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export const trim = (n: number): string => String(normalize(n));

/** Money for a sentence, in the book's own symbol. */
export const cash = (value: number, currency: string): string =>
  `${currency === 'INR' ? '₹' : currency === 'USD' ? '$' : `${currency} `}${normalize(value)}`;
