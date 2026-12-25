import { allocationRows, valueBridge } from './pack-figures';

describe('valueBridge', () => {
  // The reader adds the panel up. It has to come out to the dollar.
  it.each([
    [105_617.42, 49_345.31, 157_915.55],
    [100.5, 0.5, 101.5],
    [1_000_000.49, -250_000.5, 780_123.51],
    [0, 12_345.67, 12_000.4],
    [0.4, 0.4, 0.4],
  ])('opening %s + net %s + gain = closing %s', (opening, netFlows, closing) => {
    const b = valueBridge({ opening, netFlows, closing });
    expect(b.opening + b.netFlows + b.gain).toBe(b.closing);
    for (const n of Object.values(b)) expect(Number.isInteger(n)).toBe(true);
    // And the gain is the real one, give or take the rounding.
    expect(Math.abs(b.gain - (closing - opening - netFlows))).toBeLessThanOrEqual(1.5);
  });

  it('does not count money the client added as a gain', () => {
    expect(valueBridge({ opening: 105_617, netFlows: 49_345, closing: 157_915 }).gain).toBe(2_953);
  });
});

describe('allocationRows', () => {
  const total = (rows: Array<{ basisPoints: number }>) => rows.reduce((s, r) => s + r.basisPoints, 0);

  it('lists the largest sectors, the rest as one line, then cash, totalling 100.00%', () => {
    const sectors = Array.from({ length: 10 }, (_, i) => ({ sector: `S${i}`, weight: (0.9 * (10 - i)) / 55 }));
    const rows = allocationRows(sectors, 0.1);
    expect(rows.map((r) => r.label)).toEqual(['S0', 'S1', 'S2', 'S3', 'S4', 'Other Sectors (5)', 'Cash']);
    expect(total(rows)).toBe(10_000);
    expect(rows[6].basisPoints).toBe(1_000);
  });

  it('names a single leftover sector, and leaves cash out when there is none', () => {
    const rows = allocationRows(Array.from({ length: 6 }, (_, i) => ({ sector: `S${i}`, weight: 1 / 6 })), 0);
    expect(rows).toHaveLength(6);
    expect(rows.map((r) => r.label)).not.toContain('Cash');
    expect(total(rows)).toBe(10_000);
  });

  it('is empty for an empty portfolio', () => {
    expect(allocationRows([], 0)).toEqual([]);
  });
});
