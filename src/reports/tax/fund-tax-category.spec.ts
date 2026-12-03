import { fundDisplayName } from '../../common/asset-class';
import { classifyTerm } from '../../analytics/calculators/tax-lots';
import { categoryForFund } from './tax-reference.service';

const cat = (category: string, name = 'X Fund') => categoryForFund(category, name);

describe('categoryForFund', () => {
  it.each([
    ['Equity Schemes - Flexi Cap Fund', 'EQUITY'],
    ['Equity Scheme - ELSS', 'EQUITY'],
    ['Hybrid Schemes - Arbitrage Fund', 'EQUITY'],
    ['Hybrid Schemes - Aggressive Hybrid Fund', 'EQUITY'],
    ['Hybrid Schemes - Equity Savings Fund', 'EQUITY'],
    ['Index Funds - Equity Funds', 'EQUITY'],
    ['Debt Scheme - Liquid Fund', 'SPECIFIED_MF'],
    ['Income/Debt Oriented Schemes - Sectoral Fund', 'SPECIFIED_MF'],
    ['Index Funds - Debt Funds', 'SPECIFIED_MF'],
    ['Hybrid Schemes - Conservative Hybrid Fund', 'SPECIFIED_MF'],
    ['Hybrid Schemes - Balanced Hybrid Fund', 'NON_EQUITY'],
    ['Overseas Fund of Funds - Fund of Funds investing overseas', 'NON_EQUITY'],
  ])('%s is %s', (category, expected) => {
    expect(cat(category)).toEqual({ taxCategory: expected, certain: true });
  });

  it('reads an unsplit index-fund category from the name', () => {
    expect(cat('Other Scheme - Index Funds', 'UTI Nifty 50 Index Fund').taxCategory).toBe('EQUITY');
    expect(cat('Other Scheme - Index Funds', 'Axis CRISIL IBX SDL May 2027 Index Fund').taxCategory).toBe('SPECIFIED_MF');
    expect(cat('Index Funds - Equity Funds', 'ICICI Prudential NASDAQ 100 Index Fund').taxCategory).toBe('NON_EQUITY');
  });

  it('asks for confirmation where the category only fixes a range', () => {
    expect(cat('Hybrid Schemes - Balanced Advantage Fund/ Dynamic Asset Allocation').certain).toBe(false);
    expect(cat('Hybrid Schemes - Multi Asset Allocation Fund').certain).toBe(false);
    expect(cat('Solution Oriented Scheme - Retirement Fund').certain).toBe(false);
    expect(cat('').certain).toBe(false);
  });
});

describe('holding period of unlisted fund units', () => {
  const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
  it('is 24 months outside equity and 12 for equity-oriented funds', () => {
    expect(classifyTerm(d('2025-01-10'), d('2026-06-10'), 'NON_EQUITY', true)).toBe('SHORT');
    expect(classifyTerm(d('2025-01-10'), d('2027-01-11'), 'NON_EQUITY', true)).toBe('LONG');
    expect(classifyTerm(d('2025-01-10'), d('2026-06-10'), 'EQUITY', true)).toBe('LONG');
    // A listed gold ETF keeps its twelve months.
    expect(classifyTerm(d('2025-01-10'), d('2026-06-10'), 'NON_EQUITY')).toBe('LONG');
  });
});

describe('fundDisplayName', () => {
  it('drops the words every scheme name carries and keeps the plan and option', () => {
    expect(fundDisplayName('HDFC Flexi Cap Fund - Direct Plan - Growth Option')).toBe('HDFC Flexi Cap Fund Direct Growth');
    expect(fundDisplayName('ICICI Prudential Large Cap Fund (erstwhile Bluechip Fund) - Growth')).toBe(
      'ICICI Prudential Large Cap Fund Growth',
    );
  });
});
