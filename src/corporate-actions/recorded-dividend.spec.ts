/** A dividend is paid once, whether the broker's file or the engine records it first. */
import { recordedDividend } from './recorded-dividend';

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const row = (date: string, amount: number, over = {}) => ({ type: 'DIVIDEND', amount, date: day(date), ...over });
const find = (rows: ReturnType<typeof row>[], over = {}) =>
  recordedDividend({ rows, market: 'INDIA', exDate: day('2026-08-14'), payDate: day('2026-09-02'), expected: 1000, otherExDates: [], ...over });

describe('recordedDividend', () => {
  it('finds the broker’s own row beside the pay date, before or after tax', () => {
    expect(find([row('2026-09-04', 1000)])).toContain('already in the ledger');
    expect(find([row('2026-09-04', 900)])).toContain('already in the ledger');
  });

  it('adds up one dividend paid across two accounts', () => {
    expect(find([row('2026-09-02', 600), row('2026-09-03', 400)])).toContain('1000.00');
  });

  it('says so when the amount is not what was expected, and still does not pay again', () => {
    expect(find([row('2026-09-02', 250)])).toMatch(/250\.00.*1000\.00 was expected/);
  });

  it('does not mistake another dividend, or one the engine booked, for this one', () => {
    expect(find([row('2026-11-20', 1000)])).toBeNull();
    expect(find([row('2026-09-02', 1000, { corporateActionId: 'ca1' })])).toBeNull();
  });

  it('with no pay date, takes a fitting row that follows, unless a later ex-date claims it', () => {
    expect(find([row('2026-09-10', 1000)], { payDate: null })).toContain('already in the ledger');
    expect(find([row('2026-09-10', 5000)], { payDate: null })).toBeNull();
    expect(find([row('2026-09-10', 1000)], { payDate: null, otherExDates: [day('2026-09-01')] })).toBeNull();
  });
});
