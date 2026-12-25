import type { ClientFeeRow } from './reports.service';

/** One locked fee beside the amount the same quarter comes to now. */
export interface LockedFeeComparison {
  clientId: string;
  clientName: string;
  currency: string;
  billed: number;
  /** Null when the opening portfolio could not be valued. */
  corrected: number | null;
  /** corrected - billed. Positive: the client was billed too little. */
  difference: number | null;
  /** The difference by cause. Null when there is none, or it cannot be split. */
  causes: FeeCauses | null;
  notes: string[];
}

export interface FeeCauses {
  /** A different opening portfolio, or a different number of days billed on it. */
  opening: number;
  /** Trades on the quarter's first day: the real 1-July purchases in Q3. */
  firstDay: number;
  /** Every later trade in the quarter. */
  laterTrades: number;
}

/** Fees are billed to the cent; anything smaller is arithmetic noise. */
const SMALLEST_DIFFERENCE = 0.01;

/**
 * Splits the difference by comparing the two breakdowns part by part, so the
 * causes add up to it. The one exception is a fee held at zero, which is noted.
 */
export function compareLockedFee(
  billed: ClientFeeRow,
  recalculated: ClientFeeRow,
): LockedFeeComparison {
  const row = {
    clientId: billed.clientId,
    clientName: billed.clientName,
    currency: billed.currency,
    billed: billed.feeAmount,
  };

  if (recalculated.valuationSource === 'unavailable') {
    return {
      ...row,
      corrected: null,
      difference: null,
      causes: null,
      notes: ['The opening portfolio could not be valued, so there is nothing to compare.'],
    };
  }

  const difference = recalculated.feeAmount - billed.feeAmount;
  const result = { ...row, corrected: recalculated.feeAmount, difference };
  if (Math.abs(difference) < SMALLEST_DIFFERENCE) {
    return { ...result, difference: 0, causes: null, notes: [] };
  }

  const notes: string[] = [];
  if (billed.daysBilled !== recalculated.daysBilled) {
    notes.push(
      `Billed for ${billed.daysBilled} days; the mandate start date now gives ${recalculated.daysBilled}.`,
    );
  }

  // Locked before fees were broken down: one total, nothing to compare part by part.
  if (billed.openingValue === null) {
    notes.push('Billed on the older single-value method, so the difference cannot be split.');
    return { ...result, causes: null, notes };
  }

  const was = byCause(billed);
  const now = byCause(recalculated);
  const causes = {
    opening: now.opening - was.opening,
    firstDay: now.firstDay - was.firstDay,
    laterTrades: now.laterTrades - was.laterTrades,
  };

  const explained = causes.opening + causes.firstDay + causes.laterTrades;
  if (Math.abs(explained - difference) >= SMALLEST_DIFFERENCE) {
    notes.push('One of the two came out below zero and is held at zero, so the causes do not add up.');
  }
  return { ...result, causes, notes };
}

function byCause(row: ClientFeeRow): FeeCauses {
  const out: FeeCauses = { opening: 0, firstDay: 0, laterTrades: 0 };
  for (const s of row.segments) {
    if (s.kind === 'opening') out.opening += s.fee;
    else if (s.from === row.quarterStart) out.firstDay += s.fee;
    else out.laterTrades += s.fee;
  }
  return out;
}
