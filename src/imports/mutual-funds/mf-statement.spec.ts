import {
  CasStatement,
  assignSequence,
  chooseTable,
  detectMapping,
  inferMode,
  parseNumber,
  parseStatementDate,
  rowHash,
  rowsFromCas,
  rowsFromTable,
  sideFromText,
  tableFromLines,
} from './mf-statement';
import { inAssetScope, isMutualFundSymbol, parseAssetScope } from '../../common/asset-class';
import { marketForSymbol, normalizeSymbol } from '../../common/market-scope';

describe('asset class of a symbol', () => {
  it('treats an INF ISIN as a fund held in the India book, never suffixed', () => {
    expect(isMutualFundSymbol('INF179K01UT0')).toBe(true);
    expect(isMutualFundSymbol('INE002A01018')).toBe(false);
    expect(isMutualFundSymbol('NIFTYBEES.NS')).toBe(false);
    expect(marketForSymbol('INF179K01UT0')).toBe('INDIA');
    expect(normalizeSymbol('inf179k01ut0', 'INDIA')).toBe('INF179K01UT0');
    expect(normalizeSymbol('RELIANCE', 'INDIA')).toBe('RELIANCE.NS');
  });

  it('keeps ticker-less rows (fees) in the whole book only', () => {
    expect(inAssetScope(null, 'ALL')).toBe(true);
    expect(inAssetScope(null, 'EQUITY')).toBe(false);
    expect(inAssetScope('INF179K01UT0', 'MF')).toBe(true);
    expect(inAssetScope('INF179K01UT0', 'EQUITY')).toBe(false);
    expect(inAssetScope('TCS.NS', 'EQUITY')).toBe(true);
    expect(parseAssetScope('mutual_funds')).toBe('MF');
    expect(parseAssetScope('nonsense')).toBe('ALL');
  });
});

describe('statement values', () => {
  it('reads Indian-grouped, bracketed and debited numbers', () => {
    expect(parseNumber('1,00,036.00')).toBe(100036);
    expect(parseNumber('₹ 2,425.88')).toBe(2425.88);
    expect(parseNumber('(1,234.50)')).toBe(-1234.5);
    expect(parseNumber('1,234.50 Dr')).toBe(-1234.5);
    expect(parseNumber('-')).toBeNull();
    expect(parseNumber('N.A.')).toBeNull();
    expect(parseNumber('12 Units')).toBeNull();
  });

  it('reads dates day-first in every form statements print', () => {
    expect(parseStatementDate('2026-11-30')).toBe('2026-11-30');
    expect(parseStatementDate('30-11-2026')).toBe('2026-11-30');
    expect(parseStatementDate('05/04/2026')).toBe('2026-04-05');
    expect(parseStatementDate('30-Nov-2026')).toBe('2026-11-30');
    expect(parseStatementDate('30 Sept 2026')).toBe('2026-09-30');
    expect(parseStatementDate('Nov 30, 2026')).toBe('2026-11-30');
    expect(parseStatementDate(46356)).toBe('2026-11-30');
    expect(parseStatementDate('31-02-2026')).toBeNull();
  });

  it('reads transaction types, reversals and reinvestments first', () => {
    expect(sideFromText('SIP Purchase')).toBe('BUY');
    expect(sideFromText('Systematic Investment')).toBe('BUY');
    expect(sideFromText('Switch Out')).toBe('SELL');
    expect(sideFromText('Redemption')).toBe('SELL');
    expect(sideFromText('IDCW Reinvestment')).toBe('REINVEST');
    expect(sideFromText('Dividend Payout')).toBe('DIVIDEND');
    expect(sideFromText('SIP Purchase - Reversal')).toBe('REVERSAL');
    expect(sideFromText('Stamp Duty')).toBe('CHARGE');
    expect(sideFromText('Renewal')).toBeNull();
  });
});

describe('column detection', () => {
  it('maps the longest matching alias: Avg NAV is cost, NAV Date is a date', () => {
    const { mapping } = detectMapping([
      'Scheme Name', 'ISIN', 'Folio No.', 'Units', 'Avg NAV', 'Current NAV', 'Invested (₹)', 'Market Value', 'NAV Date',
    ]);
    expect(mapping).toEqual({
      scheme: 0, isin: 1, folio: 2, units: 3, avgCost: 4, nav: 5, amount: 6, value: 7, date: 8,
      amfiCode: null, type: null,
    });
  });

  it('finds the header below a letterhead and joins header-less continuation pages', () => {
    const page1 = {
      label: 'Page 1',
      rows: [
        ['Holdings statement as on 30-Nov-2026', '', '', ''],
        ['Fund', 'Qty', 'Avg Cost', 'Invested'],
        ['HDFC Flexi Cap Fund - Direct Growth', '41.237', '1,940.12', '80,005.00'],
      ],
    };
    const page2 = { label: 'Page 2', rows: [['SBI Small Cap Fund Regular Growth INF200K01T28', '10', '150', '1,500']] };
    const t = chooseTable([page1, page2])!;
    expect(t.headerRow).toBe(1);
    expect(t.recognised).toBe(true);
    expect(t.dataRows).toHaveLength(2);
    expect(inferMode(t)).toBe('holdings');
  });

  it('turns laid-out page text into cells on runs of two or more spaces', () => {
    const t = tableFromLines(['  Scheme Name        Units     Avg NAV', '  Axis Large Cap    300.000    50.00']);
    expect(t.rows[1]).toEqual(['Axis Large Cap', '300.000', '50.00']);
  });
});

describe('rows from a generic table', () => {
  const mapping = detectMapping(['Date', 'Scheme', 'ISIN', 'Type', 'Units', 'NAV', 'Amount']).mapping;

  it('books a dated history by type and pulls an ISIN out of the name cell', () => {
    const rows = rowsFromTable(
      [
        ['01/05/2026', 'HDFC Flexi Cap Dir Gr', 'INF179K01UT0', 'SIP Purchase', '10.000', '2,000.00', '20,000.00'],
        ['02/05/2026', 'HDFC Flexi Cap Dir Gr', '', 'Redemption', '-2.5', '2,010.00', '-5,025.00'],
        ['', 'Grand Total', '', '', '', '', '14,975.00'],
      ],
      mapping,
      'transactions',
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ side: 'BUY', date: '2026-05-01', isin: 'INF179K01UT0', units: 10, amount: 20000 });
    expect(rows[1]).toMatchObject({ side: 'SELL', units: 2.5, amount: 5025, isin: null, include: true });
  });

  it('derives the amount from units × average cost on a snapshot', () => {
    const snap = detectMapping(['Fund', 'Units', 'Avg Cost']).mapping;
    const [row] = rowsFromTable([['Axis Large Cap Fund Direct Growth', '300', '50']], snap, 'holdings');
    expect(row).toMatchObject({ kind: 'HOLDING', side: 'BUY', units: 300, nav: 50, amount: 15000, date: null });
    expect(row.include).toBe(true);
  });
});

describe('rows from a CAS', () => {
  const base = { isin: 'INF179K01UT0', amfi: '118955', scheme: 'HDFC Flexi Cap', folio: '123/45', description: '' };
  const cas = (transactions: CasStatement['transactions']): CasStatement => ({
    tier: 'cas',
    source: 'CAMS DETAILED',
    transactions,
    holdings: [],
    warnings: [],
  });

  it('cancels a bounced SIP against the purchase it reverses', () => {
    const { rows } = rowsFromCas(
      cas([
        { ...base, date: '2026-05-04', type: 'PURCHASE_SIP', units: 10, nav: 2000, amount: 20000 },
        { ...base, date: '2026-06-04', type: 'PURCHASE_SIP', units: 9.9, nav: 2020, amount: 20000 },
        { ...base, date: '2026-06-06', type: 'REVERSAL', units: -9.9, nav: 2020, amount: -20000 },
      ]),
    );
    expect(rows.map((r) => r.include)).toEqual([true, false, false]);
    expect(rows[1].notes[0]).toMatch(/Reversed/);
  });

  it('folds stamp duty into the purchase it was charged on', () => {
    const { rows } = rowsFromCas(
      cas([
        { ...base, date: '2026-05-04', type: 'PURCHASE', units: 10, nav: 2000, amount: 20000 },
        { ...base, date: '2026-05-04', type: 'STAMP_DUTY_TAX', units: null, nav: null, amount: 1 },
        { ...base, date: '2026-05-04', type: 'TDS_TAX', units: null, nav: null, amount: 3 },
      ]),
    );
    expect(rows[0]).toMatchObject({ include: true, charges: 1 });
    expect(rows[1].include).toBe(false);
    expect(rows[2].include).toBe(false);
  });

  it('keeps a reinvested dividend as a reinvestment, not a purchase', () => {
    const { rows } = rowsFromCas(
      cas([{ ...base, date: '2026-05-04', type: 'DIVIDEND_REINVEST', units: 0.5, nav: 2000, amount: 1000 }]),
    );
    expect(rows[0]).toMatchObject({ side: 'REINVEST', include: true });
  });
});

describe('deduplication', () => {
  const row = { isin: 'INF179K01UT0', side: 'BUY', date: '2026-05-04', units: 10, amount: 20000, folio: '123/45' };

  it('hashes the same purchase identically from any statement', () => {
    expect(rowHash(row)).toBe(rowHash({ ...row, folio: ' 123/45 ' }));
    expect(rowHash(row)).not.toBe(rowHash({ ...row, units: 10.001 }));
  });

  it('tells two identical rows in one statement apart by occurrence', () => {
    const seq = assignSequence([row, row, { ...row, amount: 1 }]);
    expect(seq).toEqual([0, 1, 0]);
    expect(rowHash({ ...row, seq: 0 })).not.toBe(rowHash({ ...row, seq: 1 }));
  });
});
