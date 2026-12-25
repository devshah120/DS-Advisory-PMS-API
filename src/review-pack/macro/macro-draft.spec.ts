import { draftHighlights } from './macro-draft';
import { IndicatorCode, MacroMove, MacroSnapshot } from './macro.types';

const move = (code: IndicatorCode, start: number, end: number, label = code as string): MacroMove => ({
  code,
  label,
  start,
  end,
  startDate: '2026-09-30',
  endDate: '2026-12-24',
  unit: code === 'US10Y' || code === 'FED_FUNDS' ? 'percent' : 'level',
  source: 'test',
});

const snapshot = (...moves: MacroMove[]): MacroSnapshot => ({ from: '2026-09-30', to: '2026-12-24', moves, missing: [] });

const ALL = [
  move('BENCHMARK', 7_000, 7_070, 'S&P 500'),
  move('US10Y', 5.29, 5.03),
  move('WTI', 92.87, 80.93),
  move('GOLD', 4_202, 3_647),
  move('USDINR', 95.93, 92.85),
];

describe('draftHighlights', () => {
  it('writes three points for the US book', () => {
    expect(draftHighlights(snapshot(...ALL), 'US')).toEqual([
      {
        title: 'Rates & Monetary Policy',
        body: 'The US 10-year Treasury yield fell from 5.29% to 5.03%, a move of 26 basis points. Lower yields support bond prices and equity valuations.',
        sentiment: 'positive',
      },
      {
        title: 'Commodities & Energy',
        body: 'WTI crude oil fell 12.9% to $80.93 a barrel, while gold fell 13.2% to $3,647 an ounce. Cheaper energy eases input costs and inflation pressure.',
        sentiment: 'positive',
      },
      {
        title: 'Equity Markets',
        body: 'The S&P 500 index gained 1.0% over the period, moving from 7,000 to 7,070.',
        sentiment: 'positive',
      },
    ]);
  });

  it('writes four for the Indian book, with the rupee', () => {
    const drafted = draftHighlights(snapshot(...ALL), 'INDIA');
    expect(drafted.map((h) => h.title)).toEqual(['Global Rates', 'Commodities & Energy', 'Equity Markets', 'Currency']);
    expect(drafted[3].body).toBe(
      'The rupee strengthened against the US dollar, as USD/INR moved from 95.93 to 92.85, a 3.2% fall.',
    );
  });

  it('leaves out what was not measured, and drafts nothing from nothing', () => {
    expect(draftHighlights(snapshot(move('GOLD', 4_000, 4_400)), 'US')).toEqual([
      { title: 'Commodities & Energy', body: 'Gold rose 10.0% to $4,400 an ounce.', sentiment: 'neutral' },
    ]);
    expect(draftHighlights(snapshot(), 'US')).toEqual([]);
  });

  it('includes the policy rate only when it was read', () => {
    const [rates] = draftHighlights(snapshot(...ALL, move('FED_FUNDS', 4.33, 4.08)), 'US');
    expect(rates.body).toMatch(/^The effective federal funds rate fell from 4\.33% to 4\.08%, a move of 25 basis points\./);
    expect(draftHighlights(snapshot(...ALL), 'US')[0].body).not.toMatch(/federal funds/i);
  });

  it('does not call a small move a trend', () => {
    const drafted = draftHighlights(
      snapshot(move('BENCHMARK', 7_000, 7_030, 'S&P 500'), move('US10Y', 5.0, 5.04), move('WTI', 80, 80.4)),
      'US',
    );
    for (const h of drafted) {
      expect(h.body).toContain('little changed');
      expect(h.sentiment).toBe('neutral');
    }
  });

  // The rule the section stands on: every number printed was measured.
  it('prints no figure that is not in the snapshot or worked out from it', () => {
    const measured = ALL.flatMap((m) => [
      m.start,
      m.end,
      Math.abs(m.end / m.start - 1) * 100,
      Math.abs(m.end - m.start) * 100,
    ]);
    for (const market of ['US', 'INDIA'] as const) {
      for (const { body } of draftHighlights(snapshot(...ALL), market)) {
        const printed = body.replace(/S&P 500|10-year/g, '').match(/\d[\d,]*(?:\.\d+)?/g) ?? [];
        for (const n of printed.map((p) => Number(p.replace(/,/g, '')))) {
          expect(measured.some((m) => Math.abs(m - n) <= 0.051 || Math.round(m) === n)).toBe(true);
        }
      }
    }
  });
});
