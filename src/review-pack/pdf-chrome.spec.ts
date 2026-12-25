import { moneyFormatter, pct, signedPct } from './pdf-chrome';

describe('review pack figures', () => {
  it('never print a negative zero', () => {
    expect(pct(-0.000001)).toBe('0.00%');
    expect(signedPct(-0.000001)).toBe('0.00%');
    expect(signedPct(0.000001)).toBe('0.00%');
    expect(moneyFormatter('USD')(-0.3)).toBe('$0');
  });

  it('keep the sign of a figure that does print', () => {
    expect(signedPct(0.0123)).toBe('+1.23%');
    expect(signedPct(-0.0123)).toBe('-1.23%');
    expect(moneyFormatter('INR')(-1245)).toBe('(INR 1,245)');
  });
});
