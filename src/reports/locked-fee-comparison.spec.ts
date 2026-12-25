import { compareLockedFee } from './locked-fee-comparison';
import type { ClientFeeRow } from './reports.service';

const segment = (kind: 'opening' | 'flow', from: string, fee: number) => ({ kind, from, fee, amount: 0, days: 0 });

const row = (over: Partial<ClientFeeRow>): ClientFeeRow =>
  ({
    clientId: 'c1',
    clientName: 'A',
    currency: 'INR',
    quarterStart: '2026-07-01',
    daysBilled: 92,
    openingValue: 1_000_000,
    valuationSource: 'snapshot',
    feeAmount: 0,
    segments: [],
    ...over,
  }) as ClientFeeRow;

describe('compareLockedFee', () => {
  const billed = row({
    feeAmount: 5_100,
    segments: [segment('opening', '2026-07-01', 5_000), segment('flow', '2026-08-10', 100)],
  });

  it('reports a fee that still agrees as no difference', () => {
    const out = compareLockedFee(billed, { ...billed, feeAmount: 5_100.004 });
    expect(out).toMatchObject({ billed: 5_100, difference: 0, causes: null, notes: [] });
  });

  it('splits a difference into causes that add up to it', () => {
    const out = compareLockedFee(
      billed,
      row({
        feeAmount: 7_340,
        segments: [
          segment('opening', '2026-07-01', 5_400),
          segment('flow', '2026-07-01', 1_900),
          segment('flow', '2026-08-10', 40),
        ],
      }),
    );

    expect(out.difference).toBeCloseTo(2_240, 6);
    expect(out.causes).toEqual({ opening: 400, firstDay: 1_900, laterTrades: -60 });
    expect(out.notes).toEqual([]);
  });

  it('says so when the mandate start date has moved since', () => {
    const out = compareLockedFee(
      billed,
      row({ feeAmount: 3_315, daysBilled: 61, segments: [segment('opening', '2026-08-01', 3_315)] }),
    );
    expect(out.notes).toEqual(['Billed for 92 days; the mandate start date now gives 61.']);
  });

  it('does not split a fee locked before breakdowns existed', () => {
    const out = compareLockedFee(row({ feeAmount: 6_000, openingValue: null }), billed);
    expect(out).toMatchObject({ corrected: 5_100, difference: -900, causes: null });
    expect(out.notes[0]).toMatch(/older single-value method/);
  });

  it('gives no corrected amount when the opening portfolio has no value', () => {
    const out = compareLockedFee(billed, row({ valuationSource: 'unavailable' }));
    expect(out).toMatchObject({ billed: 5_100, corrected: null, difference: null, causes: null });
    expect(out.notes).toHaveLength(1);
  });

  it('flags a fee held at zero, where the causes cannot add up', () => {
    const out = compareLockedFee(
      billed,
      row({
        feeAmount: 0,
        segments: [segment('opening', '2026-07-01', 5_000), segment('flow', '2026-07-05', -9_000)],
      }),
    );
    expect(out.difference).toBe(-5_100);
    expect(out.notes[0]).toMatch(/held at zero/);
  });
});
