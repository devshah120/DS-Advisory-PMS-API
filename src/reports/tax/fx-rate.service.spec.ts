import { parseSbiCsv, quoteOn } from './fx-rate.service';

const CSV = [
  'DATE,PDF FILE,TT BUY,TT SELL,BILL BUY,BILL SELL,FOREX TRAVEL CARD BUY,FOREX TRAVEL CARD SELL,CN BUY,CN SELL',
  '2020-01-04 09:00,x.pdf,0.00,0.00,71.29,72.34,70.70,72.55,70.40,72.70',
  '2025-12-19 15:53,x.pdf,89.35,90.2,0,0,0,0,0,0',
  '2025-12-19 12:53,x.pdf,89.8,90.65,0,0,0,0,0,0',
  '2025-12-22 09:10,x.pdf,89.5,90.35,0,0,0,0,0,0',
  '',
].join('\n');

describe('parseSbiCsv', () => {
  const cards = parseSbiCsv(CSV);

  it('skips cards with no TT buying rate', () => {
    expect(cards.has('2020-01-04')).toBe(false);
  });

  it("keeps the day's FIRST card when SBI re-issued one", () => {
    expect(cards.get('2025-12-19')).toBe(89.8);
  });

  it('rejects a file without the columns it needs', () => {
    expect(() => parseSbiCsv('DATE,RATE\n2025-01-01,80')).toThrow();
  });
});

describe('quoteOn', () => {
  const days = ['2025-12-19', '2025-12-22'];
  const rates = [89.8, 89.5];

  it('answers a card day from its own card', () => {
    expect(quoteOn(days, rates, '2025-12-22')).toEqual({ rate: 89.5, rateDate: '2025-12-22' });
  });

  it('falls back to the last card before a weekend', () => {
    expect(quoteOn(days, rates, '2025-12-21')).toEqual({ rate: 89.8, rateDate: '2025-12-19' });
  });

  it('has no answer before the first card', () => {
    expect(quoteOn(days, rates, '2025-12-01')).toBeNull();
  });
});
