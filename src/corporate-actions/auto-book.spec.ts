/** Which actions the daily run may book, and which wait for a person. */
import type { CorporateAction } from '@prisma/client';
import { autoBookVerdict } from './auto-book';

const src = (...names: string[]) => names.map((source) => ({ source, tier: 'PRIMARY_API', fetchedAt: '' }));
const action = (over: object) =>
  ({ id: 'a', actionType: 'DIVIDEND', exDate: new Date('2026-09-03'), effectiveDate: new Date('2026-09-03'), hasConflict: false, conflicts: null, confidenceScore: 90, sources: src('fmp'), details: null, currency: 'USD', market: 'US', status: 'PENDING_APPROVAL', ...over }) as unknown as CorporateAction;
const verdict = (over: object, siblings: CorporateAction[] = []) => autoBookVerdict(action(over), siblings).book;

describe('autoBookVerdict', () => {
  it('books an ordinary dividend from one good source', () => {
    expect(verdict({})).toBe(true);
    expect(verdict({ confidenceScore: 75, sources: src('yahoo') })).toBe(true);
    expect(verdict({ confidenceScore: 40 })).toBe(false);
  });

  it('leaves unusual, foreign or flagged dividends to a person', () => {
    expect(verdict({ actionType: 'SPECIAL_DIVIDEND' })).toBe(false);
    expect(verdict({ details: { distributionType: 'irregular' } })).toBe(false);
    expect(verdict({ currency: 'EUR' })).toBe(false);
    expect(verdict({ details: { needsReview: 'Worked out from face value' } })).toBe(false);
  });

  it('books a split two sources agree on, and otherwise asks the price', () => {
    const split = { actionType: 'STOCK_SPLIT', oldRatio: 1, newRatio: 2 };
    expect(verdict({ ...split, sources: src('fmp', 'yahoo') })).toBe(true);
    expect(verdict(split)).toBe('IF_PRICE_CONFIRMS');
    // Implied by our own holdings, which is not a second report.
    expect(verdict({ ...split, sources: src('fmp', 'snapshot_inferred') })).toBe('IF_PRICE_CONFIRMS');
  });

  it('never books when sources disagree, or when a bonus shares the ex-date', () => {
    const split = { actionType: 'STOCK_SPLIT', oldRatio: 1, newRatio: 2, sources: src('fmp', 'yahoo') };
    expect(verdict({ ...split, hasConflict: true })).toBe(false);
    expect(verdict(split, [action({ id: 'b', actionType: 'BONUS_ISSUE' })])).toBe(false);
  });

  it.each(['BONUS_ISSUE', 'RIGHTS_ISSUE', 'BUYBACK', 'MERGER', 'ACQUISITION', 'DEMERGER', 'SPIN_OFF', 'TICKER_CHANGE', 'RETURN_OF_CAPITAL', 'CASH_DISTRIBUTION', 'STOCK_DIVIDEND'])('%s always waits', (actionType) => {
    expect(verdict({ actionType, sources: src('fmp', 'yahoo'), confidenceScore: 100 })).toBe(false);
  });
});
