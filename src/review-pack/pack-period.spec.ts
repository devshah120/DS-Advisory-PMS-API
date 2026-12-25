import { packPeriodCode, resolvePackPeriod, storedPackPeriod } from './pack-period';
import { resolvePeriod } from '../portfolio-reconstruction/periods';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

describe('review pack period codes', () => {
  it('leaves a closed quarter as its own name', () => {
    expect(packPeriodCode(resolvePeriod('Q3-CY26', { market: 'US', asOf: d('2026-12-25') }))).toBe('Q3-CY26');
  });

  it('dates every window that is still moving', () => {
    const at = (code: string) => packPeriodCode(resolvePeriod(code, { market: 'US', asOf: d('2026-12-25') }));
    for (const code of ['MTD', 'QTD', 'YTD', 'INCEPTION']) expect(at(code)).toBe(`${code}@2026-12-25`);
    // A named quarter that has not closed is moving too.
    expect(at('Q4-CY26')).toBe('Q4-CY26@2026-12-25');
  });

  it('gives December and January month-to-date packs different codes', () => {
    const dec = packPeriodCode(resolvePeriod('MTD', { market: 'US', asOf: d('2026-12-25') }));
    const jan = packPeriodCode(resolvePeriod('MTD', { market: 'US', asOf: d('2027-01-08') }));
    expect(dec).not.toBe(jan);
  });

  it('resolves a stored code back to the same window', () => {
    for (const resolved of [
      resolvePeriod('MTD', { market: 'INDIA', asOf: d('2026-12-10') }),
      resolvePeriod('Q3-FY27', { market: 'INDIA', asOf: d('2026-12-10') }),
      resolvePeriod('CUSTOM', { market: 'INDIA', from: d('2026-07-01'), to: d('2026-09-15'), asOf: d('2026-12-10') }),
    ]) {
      const back = resolvePackPeriod(packPeriodCode(resolved), { market: 'INDIA' });
      expect([back.from, back.to]).toEqual([resolved.from, resolved.to]);
    }
  });

  it('prints an approved pack over the window it was written about', () => {
    // Stored before running codes were dated: "QTD" alone, resolved in November.
    const stored = storedPackPeriod({
      periodCode: 'QTD',
      periodStart: d('2026-09-30'),
      periodEnd: d('2026-11-20'),
      market: 'US',
    });
    expect([stored.from, stored.to]).toEqual([d('2026-09-30'), d('2026-11-20')]);
    expect(stored.label).toBe('Q4 CY26 to date');
  });
});
