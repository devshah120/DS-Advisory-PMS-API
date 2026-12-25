import { matrixWindows, monthsBefore } from './performance-matrix';

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const iso = (d: Date | undefined | null) => (d ? d.toISOString().slice(0, 10) : null);

describe('monthsBefore', () => {
  it('keeps the calendar day, or the month end when it does not exist', () => {
    expect(iso(monthsBefore(day('2026-12-03'), 1))).toBe('2026-11-03');
    expect(iso(monthsBefore(day('2026-05-31'), 3))).toBe('2026-02-28');
    expect(iso(monthsBefore(day('2026-12-03'), 36))).toBe('2023-12-03');
  });
});

describe('matrixWindows', () => {
  it('returns every horizon in order, and blanks trailing ones that predate inception', () => {
    const w = matrixWindows(day('2026-12-03'), 'INDIA');
    expect(w.map((x) => x.key)).toEqual(['1M', '3M', '6M', 'FYTD', '1Y', '3Y', 'SI']);
    expect(w.map((x) => x.label)).toEqual(['1M', '3M', '6M', 'FYTD', '1Y', '3Y', 'Since Inception']);

    const byKey = Object.fromEntries(w.map((x) => [x.key, x]));
    expect(iso(byKey['1M'].resolved?.from)).toBe('2026-11-03');
    expect(iso(byKey['3M'].resolved?.from)).toBe('2026-09-03');
    // 6M would open on 3-Jun-2026, before the 30-Jun baseline: not clamped, blanked.
    expect(byKey['6M'].resolved).toBeNull();
    expect(byKey['1Y'].resolved).toBeNull();
    expect(byKey['3Y'].resolved).toBeNull();
    expect(byKey['3Y'].reason).toMatch(/Inception/);
  });

  it('resolves FYTD on the market calendar, clamped to inception and flagged', () => {
    const india = matrixWindows(day('2026-12-03'), 'INDIA').find((x) => x.key === 'FYTD')!;
    expect(iso(india.resolved?.from)).toBe('2026-06-30');
    expect(india.resolved?.clampedToInception).toBe(true);
    expect(iso(india.resolved?.nominalFrom)).toBe('2026-03-31');

    const us = matrixWindows(day('2026-12-03'), 'US').find((x) => x.key === 'FYTD')!;
    expect(us.label).toBe('YTD');
    expect(iso(us.resolved?.nominalFrom)).toBe('2025-12-31');
  });

  it('opens a full year once the mandate is old enough, at exactly 365 days', () => {
    const w = matrixWindows(day('2027-07-15'), 'INDIA');
    const oneYear = w.find((x) => x.key === '1Y')!;
    expect(iso(oneYear.resolved?.from)).toBe('2026-07-15');
    expect(oneYear.resolved && (oneYear.resolved.to.getTime() - oneYear.resolved.from.getTime()) / 86_400_000).toBe(365);
    // FY28 opened 31-Mar-2027, after inception: whole, not clamped.
    const fytd = w.find((x) => x.key === 'FYTD')!;
    expect(iso(fytd.resolved?.from)).toBe('2027-03-31');
    expect(fytd.resolved?.clampedToInception).toBe(false);
  });

  it('measures every horizon to the as-of date, so a closed quarter gets a matrix as of its end', () => {
    const w = matrixWindows(day('2026-09-30'), 'INDIA');
    expect(w.every((x) => !x.resolved || iso(x.resolved.to) === '2026-09-30')).toBe(true);
    expect(iso(w.find((x) => x.key === '1M')!.resolved?.from)).toBe('2026-08-30');
  });

  it("floors at a later client's own inception", () => {
    const w = matrixWindows(day('2026-12-03'), 'INDIA', day('2026-10-10'));
    expect(w.find((x) => x.key === '3M')!.resolved).toBeNull();
    expect(iso(w.find((x) => x.key === 'SI')!.resolved?.from)).toBe('2026-10-10');
  });

  it('blanks every horizon an account was not funded for, year to date included', () => {
    // Money arrived 17-Dec; its history opens on the 16-Dec close.
    const w = matrixWindows(day('2026-12-25'), 'US', day('2026-12-16'), day('2026-12-17'));
    const byKey = Object.fromEntries(w.map((x) => [x.key, x]));
    for (const key of ['1M', '3M', '6M', 'FYTD', '1Y', '3Y']) {
      expect(byKey[key].resolved).toBeNull();
      expect(byKey[key].reason).toMatch(/^Not funded at the start of this period: .* funded 17 Dec 2026\.$/);
    }
    expect(iso(byKey.SI.resolved?.from)).toBe('2026-12-16');
  });

  it('keeps the disclosed year to date for an account open since the 30-June baseline', () => {
    const w = matrixWindows(day('2026-12-25'), 'US', day('2026-06-30'), day('2026-06-30'));
    const ytd = w.find((x) => x.key === 'FYTD')!;
    expect(ytd.resolved?.clampedToInception).toBe(true);
    expect(iso(ytd.resolved?.from)).toBe('2026-06-30');
  });
});
