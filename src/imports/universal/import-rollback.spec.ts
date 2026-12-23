import { batchStatus, changeTypeOf, countChanges, positionMoved, restoredHolding, transactionEdited } from './import-rollback';

const before = { quantity: 100, averageCost: 1500, realizedPnL: 0, currentPrice: 1555, marketValue: 155500, unrealizedPnL: 5500, company: 'Infosys Limited', sector: 'Technology', industry: 'IT', country: 'India', exchange: 'NSE', theme: null as string | null };
const after = { ...before, quantity: 133, averageCost: 1510, currentPrice: 150, marketValue: 19950, company: 'INFY.NS Ltd', sector: 'Energy' };

describe('changeTypeOf', () => {
  it('tells an opened, a changed and a closed holding apart', () => {
    expect(changeTypeOf(null, after)).toBe('inserted');
    expect(changeTypeOf(before, after)).toBe('updated');
    expect(changeTypeOf(before, { ...before, quantity: 0 })).toBe('closed');
    expect(changeTypeOf({ ...before, quantity: 0 }, after)).toBe('updated');
  });
});

describe('restoredHolding', () => {
  it('puts everything back when nothing has moved since', () => {
    expect(restoredHolding(before, after, after)).toEqual(before);
  });

  it('keeps a price and sector set after the import, and values the old quantity at that price', () => {
    const data = restoredHolding(before, after, { ...after, currentPrice: 1700, sector: 'IT Services' });
    expect(data).toMatchObject({ quantity: 100, averageCost: 1500, company: 'Infosys Limited', marketValue: 170000, unrealizedPnL: 20000 });
    expect(data).not.toHaveProperty('currentPrice');
    expect(data).not.toHaveProperty('sector');
  });
});

describe('what counts as changed since the import', () => {
  it('ignores prices and float dust, not quantity, cost or realised gain', () => {
    expect(positionMoved(after, { ...after, currentPrice: 1, marketValue: 1 })).toBe(false);
    expect(positionMoved(after, { ...after, quantity: 133 + 1e-12 })).toBe(false);
    expect(positionMoved(after, { ...after, quantity: 133.001 })).toBe(true);
    expect(positionMoved(after, { ...after, averageCost: 1510.01 })).toBe(true);
    expect(positionMoved(after, { ...after, realizedPnL: 5 })).toBe(true);
  });

  it('compares a saved date with a live one', () => {
    const saved = { type: 'BUY', ticker: 'A', quantity: 1, amount: 10, date: '2026-08-11T00:00:00.000Z' };
    const live = { ...saved, date: new Date(saved.date) };
    expect(transactionEdited(saved, live)).toBe(false);
    expect(transactionEdited(saved, { ...live, date: new Date('2026-08-12') })).toBe(true);
    expect(transactionEdited(saved, { ...live, amount: 11 })).toBe(true);
  });
});

it('counts ledger rows as added and holdings by what happened to them', () => {
  expect(countChanges([
    { entityType: 'transaction', changeType: 'inserted', n: 9 },
    { entityType: 'holding', changeType: 'inserted' },
    { entityType: 'holding', changeType: 'updated', n: 2 },
    { entityType: 'holding', changeType: 'closed' },
  ])).toEqual({ added: 9, opened: 1, updated: 2, closed: 1 });
});

it('reads the statuses the first release wrote', () => {
  expect(['OPEN', 'DONE', 'completed', 'rolled_back'].map(batchStatus)).toEqual(['open', 'completed', 'completed', 'rolled_back']);
});
