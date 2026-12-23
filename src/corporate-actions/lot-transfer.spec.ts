/** Renames and mergers move the lots: same cost, same purchase dates, no cash flow. */
import { replayLots } from '../analytics/calculators/tax-lots';
import { planLotTransfer, transferLots } from './lot-transfer';

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const buy = (ticker: string, date: string, quantity: number, price: number) => ({ id: `${ticker}${date}`, ticker, type: 'BUY', quantity, price, amount: quantity * price, date: day(date) });
const history = [buy('OLD', '2024-02-01', 100, 10), buy('OLD', '2025-06-01', 50, 20)];

const lotsOf = (rows: object[]) =>
  replayLots(rows as never, { market: 'US' }).openLots.map((l) => [l.ticker, l.quantity, Number((l.quantity * l.unitCost).toFixed(6)), l.acquiredOn.toISOString().slice(0, 10)]);
const eligible = (rows = history, over = {}) => transferLots({ type: 'TICKER_CHANGE', symbol: 'OLD', rows: rows as never, heldToday: 150, effectiveDate: day('2026-08-03'), market: 'US', today: day('2026-12-01'), ...over });
const plan = (over: object) =>
  planLotTransfer({ clientId: 'c', type: 'MERGER', from: 'OLD', to: 'NEW', lots: eligible().lots, ratio: 1, cashPerShare: 0, cashCostPct: 0, wholeShares: false, date: day('2026-08-03'), reference: 'r', ...over });

describe('lot transfers', () => {
  it('a rename keeps every lot’s cost and purchase date, and is not a cash flow', () => {
    const { transactions } = plan({ type: 'TICKER_CHANGE' });
    expect(lotsOf([...history, ...transactions])).toEqual([
      ['NEW', 100, 1000, '2024-02-01'],
      ['NEW', 50, 1000, '2025-06-01'],
    ]);
    expect(transactions.every((t) => t.amount === 0)).toBe(true);
  });

  it('a share-for-share merger changes the count and not the cost', () => {
    expect(lotsOf([...history, ...plan({ ratio: 0.5 }).transactions])).toEqual([
      ['NEW', 50, 1000, '2024-02-01'],
      ['NEW', 25, 1000, '2025-06-01'],
    ]);
  });

  it('cash in a merger is a sale of its share of the cost', () => {
    const { transactions, cash, soldCost, newCost } = plan({ ratio: 0.5, cashPerShare: 4, cashCostPct: 25 });
    expect([cash, soldCost, newCost]).toEqual([600, 500, 1500]);
    expect(transactions.filter((t) => t.amount !== 0).map((t) => [t.type, t.amount])).toEqual([['SELL', 600]]);
    expect(lotsOf([...history, ...transactions]).reduce((s, l) => s + (l[2] as number), 0)).toBe(1500);
  });

  it('the cost factors add up to one', () => {
    const { transactions } = plan({ ratio: 0.3333, wholeShares: true });
    expect(transactions.reduce((s, t) => s + (t.costFactor ?? 0), 0)).toBeCloseTo(1, 12);
  });

  it('refuses a holding its ledger cannot explain', () => {
    expect(eligible(history, { heldToday: 200 }).status).toBe('BLOCKED');
  });

  it('waits until the client stops trading the old symbol', () => {
    const late = eligible([...history, buy('OLD', '2026-08-10', 10, 30)], { heldToday: 160 });
    expect(late).toMatchObject({ status: 'OK', shares: 160, date: day('2026-08-11') });
  });
});
