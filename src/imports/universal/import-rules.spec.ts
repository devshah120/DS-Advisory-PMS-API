import { CandidateRow, IMPORT_REFERENCE, LedgerRow, findDuplicates, importReference, matchAccount, oversold, sequence } from './import-rules';

let n = 0;
const row = (p: Partial<CandidateRow>): CandidateRow => {
  const r: CandidateRow = { key: String(++n), action: 'BUY' as const, symbol: 'TCS.NS', quantity: 10, amount: 30000, date: '2026-09-04', tradeId: null, reference: '', ...p };
  return { ...r, reference: p.reference ?? importReference({ ...r, seq: 0 }) };
};
const led = (p: Partial<LedgerRow> = {}): LedgerRow => ({ ticker: 'TCS.NS', type: 'BUY', quantity: 10, amount: 30000, date: new Date('2026-09-04T00:00:00Z'), reference: null, ...p });

describe('references', () => {
  it('is the same for the same trade and differs for the next identical one', () => {
    const a = row({});
    expect(importReference({ ...a, seq: 0 })).toBe(a.reference);
    expect(importReference({ ...a, seq: 1 })).not.toBe(a.reference);
    expect(a.reference).toMatch(IMPORT_REFERENCE);
  });
  it('carries the broker trade number, and then ignores a changed amount', () => {
    const a = importReference({ ...row({}), tradeId: 'T 9001', amount: 1, seq: 0 });
    expect(a).toMatch(/ T 9001$/);
    expect(a).toMatch(IMPORT_REFERENCE);
    expect(importReference({ ...row({}), tradeId: 'T 9001', amount: 2, seq: 0 })).toBe(a);
  });
  it('numbers repeats in file order', () => expect(sequence(['a', 'b', 'a', 'a'], (x) => x)).toEqual([0, 0, 1, 2]));
});

describe('duplicates', () => {
  it('knows its own earlier import exactly', () => {
    const r = row({});
    expect(findDuplicates([r], [led({ reference: r.reference })]).get(r.key)).toMatchObject({ exact: true });
  });
  it('matches a hand-typed trade, in either stored time zone and on either exchange', () => {
    const r = row({});
    for (const l of [led(), led({ date: new Date('2026-09-03T18:30:00Z') }), led({ ticker: 'TCS.BO' })]) {
      expect(findDuplicates([r], [l]).get(r.key)).toMatchObject({ exact: false });
    }
  });
  it('leaves another day, side, size or security alone', () => {
    const r = row({});
    for (const l of [led({ date: new Date('2026-09-05T00:00:00Z') }), led({ type: 'SELL' }), led({ quantity: 11 }), led({ ticker: 'INFY.NS' })]) {
      expect(findDuplicates([r], [l]).size).toBe(0);
    }
  });
  it('uses each ledger row once', () => {
    const [a, b] = [row({}), row({})];
    expect([...findDuplicates([a, b], [led()]).keys()]).toEqual([a.key]);
  });
  it('matches fills to the day total the ledger holds', () => {
    const fills = [row({ quantity: 3 }), row({ quantity: 3 }), row({ quantity: 4 })];
    expect(findDuplicates(fills, [led()]).size).toBe(3);
    expect(findDuplicates(fills, [led({ quantity: 11 })]).size).toBe(0);
  });
  it('finds a trade by its number inside another importer\'s reference', () => {
    const r = row({ tradeId: '0012345', date: '2026-09-07' });
    expect(findDuplicates([r], [led({ reference: 'KOTAK|0012345|NSE' })]).get(r.key)?.reason).toMatch(/0012345/);
    expect(findDuplicates([r], [led({ reference: 'KOTAK|900123456|NSE' })]).size).toBe(0);
  });
  it('matches a dividend booked days earlier net of tax, nearest first', () => {
    const r = row({ action: 'DIVIDEND', symbol: 'AAPL', amount: 100, quantity: null, date: '2026-09-12' });
    const l = (d: string, amount: number) => led({ ticker: 'AAPL', type: 'DIVIDEND', amount, date: new Date(`${d}T00:00:00Z`) });
    expect(findDuplicates([r], [l('2026-08-20', 100), l('2026-09-10', 75)]).get(r.key)?.reason).toMatch(/75\.00 .* 10 Sep 2026/);
    expect(findDuplicates([r], [l('2026-06-10', 100)]).size).toBe(0);
    expect(findDuplicates([r], [l('2026-09-10', 20)]).size).toBe(0);
  });
  it('allows for rounded fund units', () => {
    const r = row({ symbol: 'INF879O01027', quantity: 100.123 });
    expect(findDuplicates([r], [led({ ticker: 'INF879O01027', quantity: 100.1234 })]).size).toBe(1);
  });
});

describe('oversold', () => {
  it('walks the file in order from what is held', () => {
    const rows = [row({ action: 'SELL', quantity: 5 }), row({ quantity: 10 }), row({ action: 'SELL', quantity: 12 }), row({ action: 'SELL', quantity: 4 })];
    expect([...oversold(rows, new Map([['TCS.BO', 5]])).keys()]).toEqual([rows[2].key]);
    expect(oversold([rows[0]], new Map()).get(rows[0].key)).toBe(0);
  });
});

describe('accounts', () => {
  const clients = [
    { id: '1', name: 'A Shah', accountNumber: 'V8-FSU', zerodhaUserId: 'AB1234' },
    { id: '2', name: 'B Shah', accountNumber: 'X1' },
    { id: '3', name: 'B Shah', accountNumber: 'X2' },
  ];
  it.each([['v8fsu', '1'], ['AB1234', '1'], ['a shah', '1'], ['X2', '3'], ['B Shah', null], ['Q9', null], ['--', null]])('%s', (id, want) =>
    expect(matchAccount(id, clients)?.id ?? null).toBe(want));
});
