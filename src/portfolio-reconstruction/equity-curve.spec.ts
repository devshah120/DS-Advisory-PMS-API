import { CashFlow, periodMwrr, xirr } from '../analytics/calculators/xirr';
import { buildEquityCurve, curveDates, growthFactor } from './equity-curve';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe('growthFactor', () => {
  it('is closing ÷ opening when nothing traded, even over one day', () => {
    const flows: CashFlow[] = [{ date: d('2026-10-01'), amount: -1000 }];
    expect(growthFactor(flows, 1030, d('2026-10-02'))).toBeCloseTo(1.03, 10);
    expect(growthFactor(flows, 700, d('2026-10-02'))).toBeCloseTo(0.7, 10);
  });

  it('is the same root as XIRR, de-annualized', () => {
    const flows: CashFlow[] = [
      { date: d('2026-07-01'), amount: -100_000 },
      { date: d('2026-08-15'), amount: -50_000 },
      { date: d('2026-09-20'), amount: 30_000 },
    ];
    const to = d('2026-11-30');
    const solved = xirr([...flows, { date: to, amount: 131_000 }]);
    if (solved.status !== 'ok') throw new Error('unsolved');
    expect(growthFactor(flows, 131_000, to)! - 1).toBeCloseTo(periodMwrr(solved.rate, flows[0].date, to), 7);
  });

  it('is gain ÷ capital for money that arrived on the valuation date itself', () => {
    expect(growthFactor([{ date: d('2026-10-01'), amount: -500 }], 510, d('2026-10-01'))).toBeCloseTo(1.02, 10);
  });

  it('is null with no capital or nothing held', () => {
    expect(growthFactor([], 100, d('2026-10-02'))).toBeNull();
    expect(growthFactor([{ date: d('2026-10-01'), amount: -500 }], 0, d('2026-10-02'))).toBeNull();
  });
});

describe('buildEquityCurve', () => {
  const dates = ['2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06'].map(d);
  const index: Record<string, number> = {
    '2026-10-01': 200,
    '2026-10-02': 202,
    '2026-10-05': 198,
    '2026-10-06': 210,
  };
  const indexLevel = (x: Date) => index[x.toISOString().slice(0, 10)] ?? null;

  it('rebases both lines to 100 and ends on the headline figures', () => {
    const points = buildEquityCurve({
      dates,
      values: [1000, 1010, 990, 1040],
      flowsThrough: () => [],
      indexLevel,
      closing: { portfolio: 0.04, benchmark: 0.05 },
    });
    expect(points.map((p) => +p.portfolio.toFixed(6))).toEqual([100, 101, 99, 104]);
    expect(points.map((p) => +p.benchmark!.toFixed(6))).toEqual([100, 101, 99, 105]);
  });

  it('does not read a deposit as growth', () => {
    const points = buildEquityCurve({
      dates,
      values: [1000, 2000, 2000, 2000],
      flowsThrough: (i) => (i >= 1 ? [{ date: dates[1], amount: -1000 }] : []),
      indexLevel: null,
      closing: { portfolio: 0, benchmark: null },
    });
    for (const p of points) {
      expect(p.portfolio).toBeCloseTo(100, 8);
      expect(p.benchmark).toBeNull();
    }
  });

  it('starts a book funded mid-window at 100 on the day its money arrived', () => {
    const points = buildEquityCurve({
      dates,
      values: [0, 0, 500, 520],
      flowsThrough: (i) => (i >= 2 ? [{ date: dates[2], amount: -500 }] : []),
      indexLevel,
      closing: { portfolio: 0.04, benchmark: 0.0606 },
      fundedOn: dates[2],
    });
    expect(points.map((p) => p.date)).toEqual(['2026-10-05', '2026-10-06']);
    expect(points[0]).toEqual({ date: '2026-10-05', portfolio: 100, benchmark: 100 });
    expect(points[1].portfolio).toBeCloseTo(104, 8);
  });

  it('does not charge a large deposit with the loss of the day it landed on', () => {
    // 100 in the book, 3,183 arrives on day two and the book slips 40.
    const points = buildEquityCurve({
      dates,
      values: [100, 3243, 3240, 3230],
      flowsThrough: (i) => (i >= 1 ? [{ date: dates[1], amount: -3183 }] : []),
      indexLevel,
      closing: { portfolio: -0.016, benchmark: 0.05 },
    });
    // 40 on 3,283 is a 1.2% loss. Read as money with no time at work, it was 40%.
    expect(points[1].portfolio).toBeGreaterThan(98);
    expect(points[1].portfolio).toBeLessThan(100);
    expect(Math.abs(points[2].portfolio - points[1].portfolio)).toBeLessThan(0.5);
  });

  it('holds level while the book is fully sold out', () => {
    const points = buildEquityCurve({
      dates,
      values: [1000, 1100, 0, 0],
      flowsThrough: (i) => (i >= 2 ? [{ date: dates[2], amount: 1100 }] : []),
      indexLevel,
      closing: { portfolio: 0.1, benchmark: 0.05 },
    });
    expect(points[2].portfolio).toBeCloseTo(110, 8);
  });
});

describe('curveDates', () => {
  it('values the open, each session between, and the close once', () => {
    const iso = (xs: Date[]) => xs.map((x) => x.toISOString().slice(0, 10));
    expect(iso(curveDates(d('2026-10-02'), d('2026-10-06'), ['2026-10-01', '2026-10-02', '2026-10-05', '2026-10-06']))).toEqual([
      '2026-10-02',
      '2026-10-05',
      '2026-10-06',
    ]);
    // No index: weekdays stand in.
    expect(iso(curveDates(d('2026-10-02'), d('2026-10-06'), null))).toEqual(['2026-10-02', '2026-10-05', '2026-10-06']);
    expect(curveDates(d('2026-10-02'), d('2026-10-02'), null)).toHaveLength(1);
  });
});
