/**
 * The two panels at the top of the review pack, as the reader adds them up.
 * Both are rounded here, once, so the printed figures sum exactly.
 */

export interface ValueBridge {
  opening: number;
  /** Money the client put in (positive) or took out (negative) over the period. */
  netFlows: number;
  gain: number;
  closing: number;
}

/**
 * Opening + net flows + gain = closing, in whole units of the currency.
 *
 * The gain is what remains once the printed opening, flows and closing are
 * rounded, so it can differ from the unrounded gain by a unit. A bridge that
 * is out by $1 reads as a mistake; a gain that is out by $1 does not.
 */
export function valueBridge(input: { opening: number; netFlows: number; closing: number }): ValueBridge {
  const opening = Math.round(input.opening);
  const netFlows = Math.round(input.netFlows);
  const closing = Math.round(input.closing);
  return { opening, netFlows, gain: closing - opening - netFlows, closing };
}

export interface AllocationRow {
  label: string;
  /** Hundredths of a percent, so 10000 is the whole portfolio. */
  basisPoints: number;
}

/**
 * The allocation panel: the largest sectors, the rest as one line, and cash.
 * The rows always total 100.00%, by giving the hundredths lost to rounding to
 * the rows that lost the most.
 */
export function allocationRows(
  sectors: ReadonlyArray<{ sector: string; weight: number }>,
  cashWeight: number,
  limit = 5,
): AllocationRow[] {
  const held = sectors.filter((s) => s.weight > 0).sort((a, b) => b.weight - a.weight);
  // One leftover sector is named: "Other Sectors (1)" says less in the same space.
  const named = held.length <= limit + 1 ? held : held.slice(0, limit);
  const rest = held.slice(named.length);

  const rows = named.map((s) => ({ label: s.sector, weight: s.weight }));
  if (rest.length) {
    rows.push({ label: `Other Sectors (${rest.length})`, weight: rest.reduce((sum, s) => sum + s.weight, 0) });
  }
  if (cashWeight > 0) rows.push({ label: 'Cash', weight: cashWeight });

  const total = rows.reduce((sum, r) => sum + r.weight, 0);
  if (total <= 0) return [];

  const exact = rows.map((r) => (r.weight / total) * 10_000);
  const points = exact.map(Math.floor);
  const short = 10_000 - points.reduce((a, b) => a + b, 0);
  exact
    .map((value, i) => ({ i, lost: value - points[i] }))
    .sort((a, b) => b.lost - a.lost)
    .slice(0, short)
    .forEach(({ i }) => (points[i] += 1));

  return rows.map((r, i) => ({ label: r.label, basisPoints: points[i] }));
}
