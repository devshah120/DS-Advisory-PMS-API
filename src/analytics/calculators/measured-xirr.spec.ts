import { growthFactor, growthToClose } from './growth';
import { combineIntegrity, fundedInception, isLedgerIncomplete, ledgerIntegrity, tradeDay } from './ledger-integrity';
import { XIRR_GAP_NOTE, measureXirr } from './measured-xirr';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const TODAY = d('2026-12-25');

describe('measureXirr', () => {
  const held = (from: string, paid: number, worth: number) => [
    { date: d(from), amount: -paid },
    { date: TODAY, amount: worth },
  ];

  it('never annualizes an account funded less than 30 days ago', () => {
    const m = measureXirr(held('2026-12-20', 100_000, 98_140), TODAY);
    expect(m.annualized).toBeNull();
    expect(m.gap).toBe('SHORT_HISTORY');
    expect(m.note).toBe('Requires ≥ 30 days of history; showing simple return instead');
    expect(m.fundedDays).toBe(5);
    expect(m.periodReturn).toBeCloseTo(-0.0186, 6);
  });

  it('annualizes from exactly 30 days', () => {
    expect(measureXirr(held('2026-11-26', 100_000, 101_000), TODAY).gap).toBe('SHORT_HISTORY');
    const m = measureXirr(held('2026-11-25', 100_000, 101_000), TODAY);
    expect(m.fundedDays).toBe(30);
    expect(m.annualized).toBeCloseTo(1.01 ** (365 / 30) - 1, 6);
  });

  it('counts the days from the funding date, not from an opening row before it', () => {
    const m = measureXirr(held('2026-11-01', 100_000, 101_000), TODAY, { fundedOn: d('2026-12-17') });
    expect(m.gap).toBe('SHORT_HISTORY');
    expect(m.fundedDays).toBe(8);
  });

  it('says the ledger is incomplete before it says anything else', () => {
    const integrity = { holdingsCost: 100_000, unexplainedCost: 40_000 };
    const m = measureXirr(held('2026-07-01', 60_000, 100_000), TODAY, { integrity });
    expect(m.annualized).toBeNull();
    expect(m.note).toBe('Incomplete cash ledger');
    // Holdings with no recorded purchase at all are a gap too, not an empty account.
    expect(measureXirr([{ date: TODAY, amount: 100_000 }], TODAY, { integrity }).gap).toBe('INCOMPLETE_LEDGER');
    expect(measureXirr([{ date: TODAY, amount: 0 }], TODAY).note).toBe(XIRR_GAP_NOTE.NO_CAPITAL);
  });

  it('gives money that arrived on the closing day a day at work', () => {
    // 100 held flat, then 3,183 arrives today and slips 40.
    const flows = [
      { date: d('2026-12-24'), amount: -100 },
      { date: TODAY, amount: -3_183 },
      { date: TODAY, amount: 3_243 },
    ];
    const m = measureXirr(flows, TODAY, { openedOn: d('2026-12-24') });
    expect(m.periodReturn).toBeCloseTo(-40 / 3_283, 3);
  });
});

describe('growth', () => {
  it('has an answer where the annual rate is off the scale', () => {
    expect(growthFactor([{ date: d('2026-12-22'), amount: -100 }], 105, TODAY)).toBeCloseTo(1.05, 8);
  });

  it('agrees with growthFactor when nothing moved on the closing day', () => {
    const flows = [{ date: d('2026-12-01'), amount: -100 }];
    expect(growthToClose(flows, 104, TODAY, d('2026-12-01'))).toBeCloseTo(1.04, 8);
  });
});

describe('fundedInception', () => {
  const buy = (date: string | Date, ticker = 'AAA', quantity = 10) => ({
    type: 'BUY',
    ticker,
    quantity,
    amount: quantity * 100,
    date: typeof date === 'string' ? d(date) : date,
  });

  it('is the first purchase, opening on the close before it', () => {
    const f = fundedInception([buy('2026-12-17'), buy('2026-12-18')])!;
    expect(f).toEqual({ fundedOn: d('2026-12-17'), floor: d('2026-12-16'), heldAtHouseOpen: false });
  });

  it('is the 30-June close for a book already held then', () => {
    const f = fundedInception([buy('2025-03-01'), buy('2026-10-01')])!;
    expect(f).toEqual({ fundedOn: d('2026-06-30'), floor: d('2026-06-30'), heldAtHouseOpen: true });
  });

  it('is not started by a fee or a dividend, and is null for an account holding nothing', () => {
    const fee = { type: 'FEES', ticker: null as string | null, quantity: null as number | null, amount: 25, date: d('2026-08-01') };
    expect(fundedInception([fee])).toBeNull();
    expect(fundedInception([fee, buy('2026-12-17')])!.fundedOn).toEqual(d('2026-12-17'));
  });

  it('reads an Indian trade stored at IST midnight on its own trade date', () => {
    const stored = new Date('2026-12-16T18:30:00.000Z');
    expect(tradeDay(stored)).toEqual(d('2026-12-17'));
    expect(fundedInception([buy(stored)])!.fundedOn).toEqual(d('2026-12-17'));
  });
});

describe('ledgerIntegrity', () => {
  const buys = [{ type: 'BUY', ticker: 'AAA', quantity: 100, amount: 10_000, date: d('2026-08-03') }];
  const holding = (ticker: string, quantity: number) => ({ ticker, quantity, averageCost: 100, currentPrice: 110 });

  it('passes a book its ledger explains, and a rounding difference', () => {
    expect(isLedgerIncomplete(ledgerIntegrity(buys, [holding('AAA', 100)]))).toBe(false);
    expect(isLedgerIncomplete(ledgerIntegrity(buys, [holding('AAA', 100.4)]))).toBe(false);
  });

  it('fails a position with no purchase behind it, and a purchase no longer held', () => {
    const unbought = ledgerIntegrity(buys, [holding('AAA', 100), holding('BBB', 50)]);
    expect(unbought).toEqual({ holdingsCost: 15_000, unexplainedCost: 5_000 });
    expect(isLedgerIncomplete(unbought)).toBe(true);
    expect(isLedgerIncomplete(ledgerIntegrity(buys, []))).toBe(true);
  });

  it('counts the stored 30-June baseline as an explanation', () => {
    const baseline = { baselineDate: d('2026-06-30'), holdings: [{ ticker: 'BBB', quantity: 50, averageCost: 100 }] };
    expect(isLedgerIncomplete(ledgerIntegrity(buys, [holding('AAA', 100), holding('BBB', 50)], baseline))).toBe(false);
  });

  it('weighs a household by its cost, so one small gap does not blank the family', () => {
    const small = { holdingsCost: 1_000, unexplainedCost: 500 };
    const large = { holdingsCost: 1_000_000, unexplainedCost: 0 };
    expect(isLedgerIncomplete(small)).toBe(true);
    expect(isLedgerIncomplete(combineIntegrity([{ integrity: small }, { integrity: large }]))).toBe(false);
  });
});
