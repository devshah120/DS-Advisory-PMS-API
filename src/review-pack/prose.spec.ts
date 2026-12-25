import { joinList, joinNames, prosePct, roundTo } from './prose';

describe('prose', () => {
  it('joins with an Oxford comma', () => {
    expect(joinList([])).toBe('');
    expect(joinList(['A'])).toBe('A');
    expect(joinList(['A', 'B'])).toBe('A and B');
    expect(joinList(['A', 'B', 'C'])).toBe('A, B, and C');
  });

  it('counts the names it leaves out, and never leaves out just one', () => {
    expect(joinNames(['A', 'B', 'C', 'D'], 3)).toBe('A, B, C, and D');
    expect(joinNames(['A', 'B', 'C', 'D', 'E'], 3)).toBe('A, B, C, and 2 other holdings');
    expect(joinNames(['A', 'A', 'B'])).toBe('A and B');
  });

  it('never prints a negative zero', () => {
    expect(prosePct(-0.0001)).toBe('0.0%');
    expect(Object.is(roundTo(-0.001, 2), 0)).toBe(true);
    expect(roundTo(-1.25, 1)).toBe(-1.3);
  });
});
