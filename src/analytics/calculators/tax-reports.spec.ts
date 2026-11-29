import { LotLedgerRow, RealizedGainRow, TaxCategory, replayLots } from './tax-lots';
import { estimateIndianTax, exemptionLimitFor } from './indian-tax';
import { schedule112ARows, schedule112ATotals } from './schedule-112a';
import { FxQuote, buildScheduleFa } from './schedule-fa';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

/** A realized row with only the fields the estimate reads made meaningful. */
function gain(
  term: RealizedGainRow['term'],
  amount: number,
  soldOn = '2026-08-01',
  taxCategory: TaxCategory = 'EQUITY',
): RealizedGainRow {
  return {
    ticker: 'X.NS',
    quantity: 1,
    acquiredOn: d('2024-01-01'),
    soldOn: d(soldOn),
    holdingDays: 0,
    term,
    taxCategory,
    deemedShortTerm: false,
    costPerShare: 0,
    proceedsPerShare: amount,
    costBasis: 0,
    proceeds: amount,
    gain: amount,
    fromBonus: false,
    lotSource: 'BUY',
    grandfathered: false,
    originalCostPerShare: 0,
    grandfatherEligible: false,
    fmvPerShare: null,
    fmvRequired: false,
  };
}

const line = (est: ReturnType<typeof estimateIndianTax>, head: string) =>
  est.lines.find((l) => l.head === head)!;

describe('estimateIndianTax', () => {
  it('taxes STCG at 20% and LTCG at 12.5% above the ₹1.25 lakh exemption', () => {
    const est = estimateIndianTax([gain('SHORT', 100_000), gain('LONG', 300_000)], 2027);

    expect(line(est, 'STCG_111A').tax).toBe(20_000);
    expect(line(est, 'LTCG_112A').exemption).toBe(125_000);
    expect(line(est, 'LTCG_112A').tax).toBe(21_875); // 1,75,000 × 12.5%
    expect(est.estimatedTax).toBe(41_875);
    expect(est.exemptionUsed).toBe(125_000);
  });

  it('sets a short-term loss off against short-term gains first, then long-term', () => {
    const est = estimateIndianTax(
      [gain('SHORT', 50_000), gain('SHORT', -80_000), gain('LONG', 200_000)],
      2027,
    );

    expect(line(est, 'STCG_111A').taxable).toBe(0);
    expect(line(est, 'LTCG_112A').setOff).toBe(30_000);
    expect(line(est, 'LTCG_112A').taxable).toBe(45_000); // 2,00,000 − 30,000 − 1,25,000
    expect(est.estimatedTax).toBe(5_625);
    expect(est.carryForward.shortTermLoss).toBe(0);
  });

  it('never sets a long-term loss off against a short-term gain', () => {
    const est = estimateIndianTax([gain('SHORT', 100_000), gain('LONG', -100_000)], 2027);

    expect(line(est, 'STCG_111A').tax).toBe(20_000);
    expect(est.carryForward.longTermLoss).toBe(100_000);
  });

  it('keeps intraday apart: profit is slab income, a loss carries forward on its own', () => {
    const profit = estimateIndianTax([gain('SHORT', 10_000), gain('INTRADAY', 4_000)], 2027);
    expect(profit.speculative.taxableAtSlab).toBe(4_000);
    expect(profit.slabIncome).toBe(4_000);
    expect(profit.estimatedTax).toBe(2_000); // the STCG alone

    const loss = estimateIndianTax([gain('SHORT', 10_000), gain('INTRADAY', -4_000)], 2027);
    expect(loss.speculative.lossCarriedForward).toBe(4_000);
    expect(line(loss, 'STCG_111A').taxable).toBe(10_000); // not reduced by the speculative loss
  });

  it('prices each sale at the rate in force on its own date', () => {
    // FY 2024-25 straddles the 23-Jul-2024 change: 15% before, 20% after.
    const est = estimateIndianTax(
      [gain('SHORT', 10_000, '2024-06-01'), gain('SHORT', 10_000, '2024-09-01')],
      2025,
    );

    expect(est.lines.map((l) => [l.rate, l.tax])).toEqual([
      [0.2, 2_000],
      [0.15, 1_500],
    ]);
  });

  it('allows ₹1 lakh before FY 2024-25 and ₹1.25 lakh from it', () => {
    expect(exemptionLimitFor(2024)).toBe(100_000);
    expect(exemptionLimitFor(2025)).toBe(125_000);

    const est = estimateIndianTax([gain('LONG', 150_000, '2023-06-01')], 2024);
    expect(line(est, 'LTCG_112A').tax).toBe(5_000); // 50,000 × 10%
  });

  it('gives non-equity gains no exemption, and leaves slab-rate gains unpriced', () => {
    const est = estimateIndianTax(
      [
        gain('LONG', 50_000, '2026-08-01', 'NON_EQUITY'),
        gain('SHORT', 30_000, '2026-08-01', 'NON_EQUITY'),
      ],
      2027,
    );

    expect(line(est, 'LTCG_112').tax).toBe(6_250);
    expect(line(est, 'LTCG_112').exemption).toBe(0);
    expect(line(est, 'STCG_SLAB').tax).toBeNull();
    expect(est.slabIncome).toBe(30_000);
  });

  it('spends a long-term loss on s.112 gains before s.112A ones, which have the exemption', () => {
    const est = estimateIndianTax(
      [
        gain('LONG', 100_000, '2026-08-01', 'NON_EQUITY'),
        gain('LONG', 100_000),
        gain('LONG', -40_000),
      ],
      2027,
    );

    expect(line(est, 'LTCG_112').setOff).toBe(40_000);
    expect(line(est, 'LTCG_112A').setOff).toBe(0);
    expect(est.estimatedTax).toBe(7_500); // 60,000 × 12.5%; the 1,00,000 s.112A is exempt
  });
});

describe('schedule112ARows', () => {
  const describe112 = (t: string) => ({ isin: `INE-${t}`, name: `${t} Ltd` });

  it('lays out a grandfathered lot the way the portal defines each column', () => {
    const ledger: LotLedgerRow[] = [
      { type: 'BUY', ticker: 'A.NS', quantity: 10, amount: 1_000, date: d('2016-01-01'), price: null },
      { type: 'SELL', ticker: 'A.NS', quantity: 10, amount: 4_000, date: d('2026-08-01'), price: null },
    ];
    const { gains } = replayLots(ledger, {
      market: 'INDIA',
      fmv31Jan2018: new Map([['A.NS', 250]]),
    });

    const [r] = schedule112ARows(gains, describe112);

    expect(r.isin).toBe('INE-A.NS');
    expect(r.salePricePerShare).toBe(400);
    expect(r.fullValueOfConsideration).toBe(4_000);
    expect(r.costOfAcquisition).toBe(1_000);
    expect(r.fmvPerShare).toBe(250);
    expect(r.totalFmv).toBe(2_500);
    // higher of 1,000 and lower of (4,000, 2,500)
    expect(r.costWithoutIndexation).toBe(2_500);
    expect(r.totalDeductions).toBe(2_500);
    expect(r.balance).toBe(1_500);
  });

  it('leaves FMV blank for a post-2018 lot and excludes short-term, intraday and non-equity rows', () => {
    const ledger: LotLedgerRow[] = [
      { type: 'BUY', ticker: 'A.NS', quantity: 10, amount: 1_000, date: d('2023-01-01'), price: null },
      { type: 'BUY', ticker: 'B.NS', quantity: 10, amount: 1_000, date: d('2026-03-01'), price: null },
      { type: 'BUY', ticker: 'G.NS', quantity: 10, amount: 1_000, date: d('2023-01-01'), price: null },
      { type: 'BUY', ticker: 'C.NS', quantity: 10, amount: 1_000, date: d('2026-08-01'), price: null },
      { type: 'SELL', ticker: 'A.NS', quantity: 10, amount: 2_000, date: d('2026-08-01'), price: null },
      { type: 'SELL', ticker: 'B.NS', quantity: 10, amount: 2_000, date: d('2026-08-01'), price: null },
      { type: 'SELL', ticker: 'G.NS', quantity: 10, amount: 2_000, date: d('2026-08-01'), price: null },
      { type: 'SELL', ticker: 'C.NS', quantity: 10, amount: 2_000, date: d('2026-08-01'), price: null },
    ];
    const { gains } = replayLots(ledger, {
      market: 'INDIA',
      taxCategories: new Map([['G.NS', 'NON_EQUITY']]),
    });

    const rows = schedule112ARows(gains, describe112);

    expect(rows.map((r) => r.ticker)).toEqual(['A.NS']);
    expect(rows[0].fmvPerShare).toBeNull();
    expect(rows[0].costWithoutIndexation).toBe(1_000);
    expect(schedule112ATotals(rows).balance).toBe(1_000);
  });
});

describe('buildScheduleFa', () => {
  /** Two rate regimes, so a figure converted at the wrong date shows up. */
  const fx = (day: string): FxQuote | null =>
    day < '2025-01-01' ? null : { rate: day < '2026-01-01' ? 80 : 90, rateDate: day };

  const ledger: LotLedgerRow[] = [
    // Held since 2025, half sold in 2026.
    { type: 'BUY', ticker: 'AAPL', quantity: 10, amount: 1_000, date: d('2025-03-10'), price: null },
    { type: 'SELL', ticker: 'AAPL', quantity: 5, amount: 750, date: d('2026-06-15'), price: null },
    { type: 'DIVIDEND', ticker: 'AAPL', quantity: null, amount: 7.5, date: d('2026-05-01'), price: null },
    // Sold out before the year: not reportable for 2026.
    { type: 'BUY', ticker: 'OLD', quantity: 1, amount: 100, date: d('2025-02-01'), price: null },
    { type: 'SELL', ticker: 'OLD', quantity: 1, amount: 120, date: d('2025-11-01'), price: null },
    // Bought and fully sold within the year, with a 2-for-1 split in between.
    { type: 'BUY', ticker: 'NVDA', quantity: 4, amount: 4_000, date: d('2026-02-02'), price: null },
    { type: 'SPLIT', ticker: 'NVDA', quantity: 4, amount: 0, date: d('2026-04-01'), price: null },
    { type: 'SELL', ticker: 'NVDA', quantity: 8, amount: 4_800, date: d('2026-09-01'), price: null },
  ];

  const closes = new Map([
    [
      'AAPL',
      [
        { date: '2026-01-02', close: 110 },
        { date: '2026-06-12', close: 160 }, // peak: 10 × 160
        { date: '2026-06-16', close: 155 }, // after the sale: 5 × 155
        { date: '2026-12-31', close: 140 },
      ],
    ],
    [
      'NVDA',
      [
        { date: '2026-03-31', close: 1_300 }, // 4 × 1,300 = 5,200
        { date: '2026-04-01', close: 660 }, // 8 × 660 = 5,280 — the peak, post-split
        { date: '2026-08-31', close: 590 },
      ],
    ],
  ]);

  const result = buildScheduleFa({
    calendarYear: 2026,
    ledger,
    closes,
    fx,
    names: new Map([['AAPL', 'Apple Inc.']]),
    withholdingPercent: 25,
    asOfDay: '2027-01-15',
  });
  const aapl = result.rows.find((r) => r.ticker === 'AAPL')!;
  const nvda = result.rows.find((r) => r.ticker === 'NVDA')!;

  it('includes every security held at any point in the year, and nothing sold out before it', () => {
    expect(result.rows.map((r) => r.ticker)).toEqual(['AAPL', 'NVDA']);
    expect(result.provisional).toBe(false);
    expect(aapl.countryName).toBe('United States of America');
    expect(aapl.countryCode).toBe('2');
    expect(aapl.entityName).toBe('Apple Inc.');
  });

  it('converts the initial value at the ACQUISITION date rate', () => {
    expect(aapl.acquiredOn).toBe('2025-03-10');
    expect(aapl.initialValueUsd).toBe(1_000);
    expect(aapl.initialValueInr).toBe(80_000); // the 2025 rate, not 2026's 90
  });

  it('finds the peak on the day of the highest rupee value, at that day\'s rate', () => {
    expect(aapl.peakDate).toBe('2026-06-12');
    expect(aapl.peakValueInr).toBe(10 * 160 * 90);
    // Raw closes against ledger quantities stay continuous through the split.
    expect(nvda.peakDate).toBe('2026-04-01');
    expect(nvda.peakValueInr).toBe(8 * 660 * 90);
  });

  it('values the closing balance at the year-end close, and zero once sold out', () => {
    expect(aapl.closingQuantity).toBe(5);
    expect(aapl.closingValueInr).toBe(5 * 140 * 90);
    expect(nvda.closingValueInr).toBe(0);
  });

  it('reports dividends GROSS of withholding and proceeds at each sale date', () => {
    expect(aapl.dividendsUsd).toBe(10); // 7.50 net ÷ 75%
    expect(aapl.dividendsInr).toBe(900);
    expect(aapl.proceedsInr).toBe(750 * 90);
    expect(nvda.proceedsInr).toBe(4_800 * 90);
  });

  it('writes a working for every converted figure', () => {
    const kinds = result.workings.filter((w) => w.ticker === 'AAPL').map((w) => w.kind);
    expect(kinds).toEqual(['INITIAL', 'PEAK', 'CLOSING', 'DIVIDEND', 'PROCEEDS']);
  });

  it('marks an open year provisional and closes it on the last settled day', () => {
    const open = buildScheduleFa({
      calendarYear: 2026,
      ledger,
      closes,
      fx,
      names: new Map(),
      asOfDay: '2026-11-28',
    });
    expect(open.provisional).toBe(true);
    expect(open.periodEnd).toBe('2026-11-28');
  });

  it('flags a figure that had no SBI rate rather than converting it at zero silently', () => {
    const early = buildScheduleFa({
      calendarYear: 2024,
      ledger: [
        { type: 'BUY', ticker: 'MSFT', quantity: 1, amount: 400, date: d('2024-03-01'), price: null },
      ],
      closes: new Map([['MSFT', [{ date: '2024-12-31', close: 420 }]]]),
      fx,
      names: new Map(),
      asOfDay: '2026-11-28',
    });
    expect(early.rows[0].flags.missingFx).toBe(true);
  });
});
