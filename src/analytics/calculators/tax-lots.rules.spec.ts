import { LotLedgerRow, replayLots } from './tax-lots';
import { capitalGainsByYear, capitalGainsForFiscalYear } from './capital-gains';

/**
 * The tax rules added with the Tax Reports module: intraday matching, share
 * deltas on splits, grandfathering inside the replay, s.50AA, and the IST
 * calendar. The original FIFO cases stay in tax-lots.spec.ts.
 */

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

const row = (
  type: string,
  ticker: string | null,
  quantity: number | null,
  amount: number,
  date: string,
): LotLedgerRow => ({ type, ticker, quantity, amount, date: d(date), price: null });

const INDIA = { market: 'INDIA' as const };
const US = { market: 'US' as const };

describe('replayLots — intraday before delivery', () => {
  it('squares off a same-day buy and sell as INTRADAY, leaving older lots untouched', () => {
    const ledger = [
      row('BUY', 'SBIN.NS', 100, 50_000, '2023-05-10'), // ₹500, long-held
      row('BUY', 'SBIN.NS', 50, 40_000, '2026-08-14'), // ₹800, bought this morning
      row('SELL', 'SBIN.NS', 50, 41_000, '2026-08-14'), // ₹820, sold this afternoon
    ];

    const { gains, openLots } = replayLots(ledger, INDIA);

    expect(gains).toHaveLength(1);
    expect(gains[0].term).toBe('INTRADAY');
    expect(gains[0].costPerShare).toBe(800); // the morning's lot, not the 2023 one
    expect(gains[0].gain).toBe(1_000);
    expect(gains[0].holdingDays).toBe(0);
    // FIFO alone would have sold the 2023 lot for a ₹16,000 long-term gain.
    expect(openLots).toHaveLength(1);
    expect(openLots[0].acquiredOn).toEqual(d('2023-05-10'));
  });

  it('sends only the excess of a same-day sale into the delivery queue', () => {
    const ledger = [
      row('BUY', 'SBIN.NS', 100, 50_000, '2023-05-10'),
      row('BUY', 'SBIN.NS', 30, 24_000, '2026-08-14'),
      row('SELL', 'SBIN.NS', 80, 64_000, '2026-08-14'), // ₹800
    ];

    const { gains, openLots } = replayLots(ledger, INDIA);

    expect(gains.map((g) => [g.term, g.quantity])).toEqual([
      ['INTRADAY', 30],
      ['LONG', 50],
    ]);
    expect(openLots[0].quantity).toBe(50);
  });

  it('matches across the two ledger stamp conventions on the same Indian day', () => {
    // Buy stamped at UTC midnight (05:30 IST), sale at IST midnight — which is
    // 18:30 UTC the PREVIOUS calendar day. Sorted by raw time the sale would
    // come first and find no purchase.
    const ledger = [
      row('BUY', 'ITC.NS', 10, 4_000, '2026-08-14'),
      { ...row('SELL', 'ITC.NS', 10, 4_100, '2026-08-14'), date: new Date('2026-08-13T18:30:00.000Z') },
    ];

    const { gains, unmatchedSales } = replayLots(ledger, INDIA);

    expect(unmatchedSales).toHaveLength(0);
    expect(gains[0].term).toBe('INTRADAY');
  });

  it('never treats bonus shares allotted that day as an intraday purchase', () => {
    const ledger = [
      row('BUY', 'INFY.NS', 100, 150_000, '2023-01-10'),
      row('BONUS', 'INFY.NS', 100, 0, '2026-09-01'),
      row('SELL', 'INFY.NS', 50, 90_000, '2026-09-01'),
    ];

    const { gains } = replayLots(ledger, INDIA);

    expect(gains[0].term).toBe('LONG');
    expect(gains[0].fromBonus).toBe(false);
  });
});

describe('replayLots — splits are stored as share deltas', () => {
  it('reads the live APH row (+39.931 on 39.931 held) as 2-for-1, not ×39.931', () => {
    const ledger = [
      row('BUY', 'APH', 39.931, 4_792, '2026-06-30'),
      row('SPLIT', 'APH', 39.931, 0, '2026-09-03'),
      row('SELL', 'APH', 79.862, 5_590, '2026-10-01'),
    ];

    const { gains, openLots, unmatchedSales } = replayLots(ledger, US);

    expect(unmatchedSales).toHaveLength(0);
    expect(openLots).toHaveLength(0);
    expect(gains).toHaveLength(1);
    expect(gains[0].quantity).toBeCloseTo(79.862, 6);
    expect(gains[0].costBasis).toBeCloseTo(4_792, 6);
    expect(gains[0].acquiredOn).toEqual(d('2026-06-30'));
  });

  it('applies an 8:1 split from the delta measured on the eve holding', () => {
    // SNDK: 3.088646 held became 24.709168, stored as +21.620522.
    const ledger = [
      row('BUY', 'SNDK', 3.088646, 1_000, '2026-07-15'),
      row('SPLIT', 'SNDK', 21.620522, 0, '2026-11-20'),
    ];

    const { openLots } = replayLots(ledger, US);

    expect(openLots[0].quantity).toBeCloseTo(24.709168, 6);
    expect(openLots[0].unitCost * openLots[0].quantity).toBeCloseTo(1_000, 6);
  });

  it('shrinks every lot on a reverse split stored as a negative delta', () => {
    const ledger = [
      row('BUY', 'X.NS', 60, 6_000, '2024-01-10'),
      row('BUY', 'X.NS', 40, 8_000, '2024-06-10'),
      row('REVERSE_SPLIT', 'X.NS', -90, 0, '2025-01-10'), // 1-for-10
    ];

    const { openLots } = replayLots(ledger, INDIA);

    expect(openLots.map((l) => l.quantity)).toEqual([6, 4]);
    expect(openLots.map((l) => l.unitCost)).toEqual([1_000, 2_000]);
    expect(openLots[0].acquiredOn).toEqual(d('2024-01-10'));
  });
});

describe('replayLots — s.112A grandfathering in the replay', () => {
  it('flags a pre-2018 long-term lot with no FMV on file instead of guessing', () => {
    const ledger = [
      row('BUY', 'HDFCBANK.NS', 10, 5_000, '2016-04-01'),
      row('SELL', 'HDFCBANK.NS', 10, 16_000, '2026-08-01'),
    ];

    const { gains } = replayLots(ledger, INDIA);

    expect(gains[0].grandfatherEligible).toBe(true);
    expect(gains[0].fmvRequired).toBe(true);
    expect(gains[0].fmvPerShare).toBeNull();
    expect(gains[0].costBasis).toBe(5_000); // actual cost until the FMV is entered
  });

  it('qualifies a purchase on 31-Jan-2018 whichever way its time was stamped', () => {
    const ledger = [
      { ...row('BUY', 'TCS.NS', 10, 10_000, '2018-01-31'), date: new Date('2018-01-31T10:00:00.000Z') },
      row('SELL', 'TCS.NS', 10, 40_000, '2026-08-01'),
    ];

    const { gains } = replayLots(ledger, {
      market: 'INDIA',
      fmv31Jan2018: new Map([['TCS.NS', 1_500]]),
    });

    expect(gains[0].grandfathered).toBe(true);
    expect(gains[0].costPerShare).toBe(1_500);
  });

  it('adjusts the 31-Jan-2018 quote for a later split', () => {
    // FMV ₹2,000 per share as quoted in 2018; a 2-for-1 in 2020 makes each
    // surviving share worth ₹1,000 against it.
    const ledger = [
      row('BUY', 'RELIANCE.NS', 10, 8_000, '2017-06-01'), // ₹800
      row('SPLIT', 'RELIANCE.NS', 10, 0, '2020-01-10'), // → 20 @ ₹400
      row('SELL', 'RELIANCE.NS', 20, 30_000, '2026-08-01'), // ₹1,500
    ];

    const { gains } = replayLots(ledger, {
      market: 'INDIA',
      fmv31Jan2018: new Map([['RELIANCE.NS', 2_000]]),
    });

    expect(gains[0].fmvPerShare).toBe(1_000);
    expect(gains[0].costPerShare).toBe(1_000);
    expect(gains[0].gain).toBe(10_000);
  });

  it('never grandfathers a short-term sale, even of a January-2018 purchase', () => {
    const ledger = [
      row('BUY', 'TCS.NS', 10, 10_000, '2018-01-15'),
      row('SELL', 'TCS.NS', 10, 15_000, '2018-06-15'), // five months
    ];

    const { gains } = replayLots(ledger, {
      market: 'INDIA',
      fmv31Jan2018: new Map([['TCS.NS', 1_400]]),
    });

    expect(gains[0].term).toBe('SHORT');
    expect(gains[0].grandfathered).toBe(false);
    expect(gains[0].fmvRequired).toBe(false);
    expect(gains[0].costPerShare).toBe(1_000);
  });

  it('does not grandfather a gold ETF, which is not a s.112A asset', () => {
    const ledger = [
      row('BUY', 'GOLDBEES.NS', 100, 3_000, '2016-01-10'),
      row('SELL', 'GOLDBEES.NS', 100, 9_000, '2026-08-01'),
    ];

    const { gains } = replayLots(ledger, {
      market: 'INDIA',
      taxCategories: new Map([['GOLDBEES.NS', 'NON_EQUITY']]),
    });

    expect(gains[0].term).toBe('LONG');
    expect(gains[0].grandfatherEligible).toBe(false);
    expect(gains[0].fmvRequired).toBe(false);
  });
});

describe('replayLots — specified mutual funds (s.50AA)', () => {
  it('deems a debt ETF bought after 1-Apr-2023 short-term however long it was held', () => {
    const ledger = [
      row('BUY', 'LIQUIDBEES.NS', 100, 100_000, '2023-06-01'),
      row('SELL', 'LIQUIDBEES.NS', 100, 115_000, '2026-08-01'),
    ];

    const { gains } = replayLots(ledger, {
      market: 'INDIA',
      taxCategories: new Map([['LIQUIDBEES.NS', 'SPECIFIED_MF']]),
    });

    expect(gains[0].term).toBe('SHORT');
    expect(gains[0].deemedShortTerm).toBe(true);
  });

  it('leaves a pre-April-2023 debt ETF lot to the ordinary month test', () => {
    const ledger = [
      row('BUY', 'LIQUIDBEES.NS', 100, 100_000, '2022-06-01'),
      row('SELL', 'LIQUIDBEES.NS', 100, 115_000, '2026-08-01'),
    ];

    const { gains } = replayLots(ledger, {
      market: 'INDIA',
      taxCategories: new Map([['LIQUIDBEES.NS', 'SPECIFIED_MF']]),
    });

    expect(gains[0].term).toBe('LONG');
    expect(gains[0].deemedShortTerm).toBe(false);
  });
});

describe('capital gains by fiscal year — IST days and intraday', () => {
  it('files a 1-April sale stamped at IST midnight in the NEW year', () => {
    // 2026-03-31T18:30Z is 00:00 IST on 1-April-2026: FY27, not FY26.
    const ledger = [
      row('BUY', 'C.NS', 10, 1_000, '2024-01-01'),
      { ...row('SELL', 'C.NS', 10, 2_000, '2026-04-01'), date: new Date('2026-03-31T18:30:00.000Z') },
    ];

    const { gains } = replayLots(ledger, INDIA);

    expect(capitalGainsForFiscalYear(gains, 2026, 'INDIA').rows).toHaveLength(0);
    expect(capitalGainsForFiscalYear(gains, 2027, 'INDIA').rows).toHaveLength(1);
    expect(capitalGainsByYear(gains, 'INDIA').map((s) => s.fiscalYear)).toEqual([2027]);
  });

  it('keeps intraday out of both capital-gains terms but inside the total', () => {
    const ledger = [
      row('BUY', 'A.NS', 10, 1_000, '2024-01-01'),
      row('SELL', 'A.NS', 10, 3_000, '2026-06-01'), // LTCG +2,000
      row('BUY', 'B.NS', 10, 1_000, '2026-06-02'),
      row('SELL', 'B.NS', 10, 900, '2026-06-02'), // intraday −100
    ];

    const { gains } = replayLots(ledger, INDIA);
    const fy27 = capitalGainsForFiscalYear(gains, 2027, 'INDIA');

    expect(fy27.longTerm.net).toBe(2_000);
    expect(fy27.shortTerm.net).toBe(0);
    expect(fy27.intraday.net).toBe(-100);
    expect(fy27.capitalGains.net).toBe(2_000);
    expect(fy27.total.net).toBe(1_900);
  });
});
