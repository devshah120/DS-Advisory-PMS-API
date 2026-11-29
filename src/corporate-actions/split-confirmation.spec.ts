import { confirmSplitByPrice } from './split-confirmation';

describe('confirmSplitByPrice', () => {
  it('confirms SNDK 8-for-1 on 20-Nov-2026 despite a -16% session (755.16 → 79.24)', () => {
    const r = confirmSplitByPrice({ multiplier: 8, eveClose: 755.16, exClose: 79.24 });
    expect(r.confirmed).toBe(true);
    expect(r.implied).toBeCloseTo(9.53, 2);
  });

  it('tells a 2-for-1 from a 3-for-1 and a 4-for-1', () => {
    // A real 2-for-1 on a flat day.
    expect(confirmSplitByPrice({ multiplier: 2, eveClose: 200, exClose: 100 }).confirmed).toBe(true);
    expect(confirmSplitByPrice({ multiplier: 3, eveClose: 200, exClose: 100 }).confirmed).toBe(false);
    expect(confirmSplitByPrice({ multiplier: 4, eveClose: 200, exClose: 100 }).confirmed).toBe(false);
  });

  it('handles a reverse split (multiplier below 1)', () => {
    expect(confirmSplitByPrice({ multiplier: 0.1, eveClose: 2, exClose: 19.5 }).confirmed).toBe(true);
    expect(confirmSplitByPrice({ multiplier: 0.1, eveClose: 2, exClose: 4 }).confirmed).toBe(false);
  });

  it('refuses when a price is missing or the ratio is unusable', () => {
    expect(confirmSplitByPrice({ multiplier: 8, eveClose: null, exClose: 79 }).confirmed).toBe(false);
    expect(confirmSplitByPrice({ multiplier: NaN, eveClose: 755, exClose: 79 }).confirmed).toBe(false);
  });

  it('does not confirm a split the price never showed (feed error)', () => {
    expect(confirmSplitByPrice({ multiplier: 8, eveClose: 755, exClose: 740 }).confirmed).toBe(false);
  });
});
