import { AmfiScheme, indexSchemes, matchSchemeName, pickPlanByNav } from './amfi-master';

function scheme(schemeCode: string, name: string, isin: string, nav: number | null): AmfiScheme {
  return { schemeCode, name, isins: [isin], nav, navDate: '2026-12-07', schemeType: 'Open Ended Schemes', category: 'Equity Scheme - Small Cap Fund', amc: 'Nippon India Mutual Fund' };
}

// Live AMFI NAVs on 7/8 December 2026, against a Groww export valued the same week.
const direct = scheme('118778', 'Nippon India Small Cap Fund - Direct Plan - Growth Option', 'INF204K01K15', 207.4872);
const regular = scheme('113177', 'Nippon India Small Cap Fund - Regular Plan - Growth Option', 'INF204K01HY3', 183.2924);

describe('settling the plan from the statement value', () => {
  it('a name without Direct or Regular matches both plans equally', () => {
    const m = matchSchemeName('Nippon India Small Cap Fund Growth', indexSchemes([direct, regular]));
    expect(m?.ambiguous).toBe(true);
  });

  it('takes the plan whose NAV the value per unit sits on', () => {
    // 56,270.68 for 309.605 units: 181.75 a unit.
    expect(pickPlanByNav([direct, regular], 56270.68 / 309.605)?.scheme).toBe(regular);
    expect(pickPlanByNav([direct, regular], 206.1)?.scheme).toBe(direct);
  });

  it('leaves it open when two plans sit close together (a young scheme)', () => {
    const young = scheme('1', 'X Fund - Direct Plan - Growth', 'INF000X01AA1', 10.42);
    const youngReg = scheme('2', 'X Fund - Regular Plan - Growth', 'INF000X01AB9', 10.31);
    expect(pickPlanByNav([young, youngReg], 10.35)).toBeNull();
  });

  it('leaves it open when no plan is near the value (a stale statement)', () => {
    expect(pickPlanByNav([direct, regular], 150)).toBeNull();
    expect(pickPlanByNav([direct, regular], 0)).toBeNull();
  });

  it('needs a second NAV to compare against', () => {
    expect(pickPlanByNav([regular, { ...direct, nav: null }], 182)).toBeNull();
  });
});
