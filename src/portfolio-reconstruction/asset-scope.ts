import { AssetScope, inAssetScope } from '../common/asset-class';
import { ReconstructedPortfolio } from './types';

/**
 * Restricting a performance computation to one sleeve of the book (Equities
 * Only / Mutual Funds Only) without a second engine.
 *
 * A sleeve's return is the same money-weighted calculation as the book's, run
 * on the sleeve's own numbers: its securities' value at each end of the window,
 * and the flows of its own securities in between. Because the book is measured
 * transactionally (a BUY is capital in, a SELL capital out), every flow belongs
 * to the security it bought or sold, so partitioning the ledger by symbol
 * partitions the flows exactly — the attribution engine already relies on the
 * same identity. Rows with no symbol (advisory fees) belong to the whole book
 * only; see inAssetScope.
 *
 * 'ALL' passes everything through untouched, so the cumulative view is the
 * existing computation, bit for bit.
 */

export function scopePortfolio(p: ReconstructedPortfolio, scope: AssetScope): ReconstructedPortfolio {
  if (scope === 'ALL') return p;
  const positions = p.positions.filter((x) => inAssetScope(x.ticker, scope));
  const holdingsValue = positions.reduce((s, x) => s + x.marketValue, 0);
  const totalCost = positions.reduce((s, x) => s + x.costBasisTotal, 0);
  return {
    ...p,
    positions: positions.map((x) => ({ ...x, weight: holdingsValue > 0 ? x.marketValue / holdingsValue : 0 })),
    holdingsValue,
    // A sleeve has no cash of its own.
    cash: 0,
    cashShortfall: 0,
    portfolioValue: holdingsValue,
    totalCost,
    unrealizedGain: holdingsValue - totalCost,
  };
}

export function scopeLedger<T extends { ticker?: string | null }>(rows: T[], scope: AssetScope): T[] {
  if (scope === 'ALL') return rows;
  return rows.filter((r) => inAssetScope(r.ticker ?? null, scope));
}
