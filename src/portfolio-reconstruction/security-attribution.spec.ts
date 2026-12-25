import { attributeSecurities, AttributionAccount } from './security-attribution';
import { valuedWindowFlows } from '../analytics/calculators/flows';

/**
 * Security-level attribution. The property every case protects: the
 * securities' gains plus the ticker-less rows add up to the book's Net Gain
 * (closing − opening − net flows, on the same valuation-bounded flows the
 * Performance sheet is solved on), so the contribution table always foots.
 */

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const FROM = day('2026-09-30');
const TO = day('2026-10-31');
// A "now" after the window, so both ends are historical valuations.
const NOW = day('2026-12-03');

const account = (over: Partial<AttributionAccount>): AttributionAccount => ({
  opening: [],
  closing: [],
  openingHoldingsValue: 0,
  closingHoldingsValue: 0,
  ledger: [],
  isHouseBaseline: false,
  ...over,
});

/** The book's Net Gain the way PerformanceBaselineService computes it. */
function sheetNetGain(a: AttributionAccount): number {
  const flows = valuedWindowFlows([...a.ledger], 'TRANSACTIONAL', FROM, TO, undefined, a.isHouseBaseline, NOW);
  const netFlows = -flows.reduce((s, f) => s + f.amount, 0);
  return a.closingHoldingsValue - a.openingHoldingsValue - netFlows;
}

describe('attributeSecurities', () => {
  it('with no flows, contribution is opening weight × return', () => {
    const r = attributeSecurities({
      from: FROM,
      to: TO,
      now: NOW,
      accounts: [
        account({
          opening: [
            { ticker: 'AAA', marketValue: 1000 },
            { ticker: 'BBB', marketValue: 9000 },
          ],
          closing: [
            { ticker: 'AAA', marketValue: 1100 },
            { ticker: 'BBB', marketValue: 8820 },
          ],
          openingHoldingsValue: 10000,
          closingHoldingsValue: 9920,
        }),
      ],
    });

    const aaa = r.rows.find((x) => x.symbol === 'AAA')!;
    const bbb = r.rows.find((x) => x.symbol === 'BBB')!;
    expect(aaa.avgWeight).toBeCloseTo(0.1, 10);
    expect(aaa.returnPct).toBeCloseTo(0.1, 6);
    expect(aaa.contribution).toBeCloseTo(0.01, 10); // 10% × +10%
    expect(bbb.contribution).toBeCloseTo(-0.018, 10); // 90% × −2%
    expect(r.totalContribution).toBeCloseTo(-0.008, 10);
    expect(r.top.map((x) => x.symbol)).toEqual(['AAA']);
    expect(r.bottom.map((x) => x.symbol)).toEqual(['BBB']);
    expect(r.residual).toBeCloseTo(0, 8);
  });

  it('reconciles to the Net Gain with buys, a sold-out name, a dividend and an account fee', () => {
    const ledger = [
      // Bought more AAA mid-window.
      { ticker: 'AAA', type: 'BUY', amount: 500, date: day('2026-10-10') },
      // Sold all of BBB at a loss.
      { ticker: 'BBB', type: 'SELL', amount: 1800, date: day('2026-10-15') },
      // A new name, bought and still held.
      { ticker: 'CCC', type: 'BUY', amount: 2000, date: day('2026-10-20') },
      // Dividend on AAA.
      { ticker: 'AAA', type: 'DIVIDEND', amount: 40, date: day('2026-10-25') },
      // Account-level fee with no symbol.
      { ticker: null, type: 'FEES', amount: 25, date: day('2026-10-28') },
      // Outside the window: inside the opening valuation, so not a flow.
      { ticker: 'AAA', type: 'BUY', amount: 999, date: day('2026-09-30') },
    ];
    const a = account({
      opening: [
        { ticker: 'AAA', marketValue: 3000 },
        { ticker: 'BBB', marketValue: 2000 },
      ],
      closing: [
        { ticker: 'AAA', marketValue: 3700 },
        { ticker: 'CCC', marketValue: 1900 },
      ],
      openingHoldingsValue: 5000,
      closingHoldingsValue: 5600,
      ledger,
    });

    const r = attributeSecurities({ from: FROM, to: TO, now: NOW, accounts: [a] });

    expect(r.portfolioGain).toBeCloseTo(sheetNetGain(a), 8);
    expect(r.securitiesGain + r.unattributedGain).toBeCloseTo(r.portfolioGain, 8);
    expect(r.residual).toBeCloseTo(0, 8);
    expect(r.unattributedGain).toBeCloseTo(-25, 8);

    const aaa = r.rows.find((x) => x.symbol === 'AAA')!;
    // (3700 − 3000) − 500 + 40 = 240.
    expect(aaa.gain).toBeCloseTo(240, 8);
    expect(aaa.income).toBeCloseTo(40, 8);
    expect(aaa.netPurchases).toBeCloseTo(500, 8);

    const bbb = r.rows.find((x) => x.symbol === 'BBB')!;
    expect(bbb.status).toBe('sold');
    expect(bbb.gain).toBeCloseTo(-200, 8);

    const ccc = r.rows.find((x) => x.symbol === 'CCC')!;
    expect(ccc.status).toBe('bought');
    expect(ccc.gain).toBeCloseTo(-100, 8);
    expect(ccc.returnPct).toBeCloseTo(-0.05, 6);

    // Contributions plus the fee's share foot to the book's Dietz total.
    const sum = r.rows.reduce((s, x) => s + (x.contribution ?? 0), 0);
    expect(sum + r.unattributedGain / r.capitalBase!).toBeCloseTo(r.totalContribution!, 10);

    // Detractors are the losses, largest first; no name is listed twice.
    expect(r.bottom.map((x) => x.symbol)).toEqual(['BBB', 'CCC']);
    expect(r.top.map((x) => x.symbol)).toEqual(['AAA']);
  });

  it('bridges the Net Gain by source: unrealized, realized, income and fees', () => {
    const a = account({
      opening: [
        { ticker: 'AAA', marketValue: 3000, costBasisTotal: 2500 },
        { ticker: 'BBB', marketValue: 2000, costBasisTotal: 2100 },
      ],
      closing: [
        { ticker: 'AAA', marketValue: 3700, costBasisTotal: 3000 },
        { ticker: 'BBB', marketValue: 950, costBasisTotal: 1050 },
      ],
      openingHoldingsValue: 5000,
      closingHoldingsValue: 4650,
      ledger: [
        { ticker: 'AAA', type: 'BUY', amount: 500, date: day('2026-10-10') },
        // Half of BBB: 1,050 of cost sold for 900.
        { ticker: 'BBB', type: 'SELL', amount: 900, date: day('2026-10-15') },
        { ticker: 'AAA', type: 'DIVIDEND', amount: 40, date: day('2026-10-25') },
        { ticker: null, type: 'FEES', amount: 25, date: day('2026-10-28') },
      ],
    });
    const { bridge, portfolioGain } = attributeSecurities({ from: FROM, to: TO, now: NOW, accounts: [a] });

    expect(bridge!.unrealizedChange).toBeCloseTo(200, 8); // (700 − 500) + (−100 − −100)
    expect(bridge!.realized).toBeCloseTo(-150, 8);
    expect(bridge!.income).toBeCloseTo(40, 8);
    expect(bridge!.fees).toBeCloseTo(25, 8);
    expect(bridge!.adjustments).toBeCloseTo(0, 8);
    expect(bridge!.netGain).toBe(portfolioGain);
    const { unrealizedChange, realized, income, fees, adjustments } = bridge!;
    expect(unrealizedChange + realized + income - fees + adjustments).toBeCloseTo(portfolioGain, 8);
  });

  it('reads a demerged parent and its new company together, so only the sale is realized', () => {
    const { bridge } = attributeSecurities({
      from: FROM,
      to: TO,
      now: NOW,
      accounts: [
        account({
          opening: [{ ticker: 'PAR', marketValue: 1000, costBasisTotal: 800 }],
          // 300 of cost moved to NEW; half the parent (250 of cost) then sold for 400.
          closing: [
            { ticker: 'PAR', marketValue: 390, costBasisTotal: 250 },
            { ticker: 'NEW', marketValue: 320, costBasisTotal: 300 },
          ],
          openingHoldingsValue: 1000,
          closingHoldingsValue: 710,
          ledger: [
            { ticker: 'PAR', type: 'DEMERGER_COST_ADJUSTMENT', amount: 0, date: day('2026-10-08') },
            { ticker: 'NEW', type: 'DEMERGER_ALLOTMENT', amount: 0, date: day('2026-10-08') },
            { ticker: 'PAR', type: 'SELL', amount: 400, date: day('2026-10-20') },
          ],
        }),
      ],
    });
    expect(bridge!.realized).toBeCloseTo(150, 8);
    expect(bridge!.adjustments).toBeCloseTo(0, 8);
  });

  it('calls a cost restated between valuations an adjustment, not a realized gain', () => {
    const { bridge } = attributeSecurities({
      from: FROM,
      to: TO,
      now: NOW,
      accounts: [
        account({
          opening: [{ ticker: 'AAA', marketValue: 1000, costBasisTotal: 900 }],
          closing: [{ ticker: 'AAA', marketValue: 1100, costBasisTotal: 950 }],
          openingHoldingsValue: 1000,
          closingHoldingsValue: 1100,
        }),
      ],
    });
    expect(bridge!.realized).toBe(0);
    expect(bridge!.unrealizedChange).toBeCloseTo(50, 8);
    expect(bridge!.adjustments).toBeCloseTo(50, 8);
  });

  it('merges a symbol across household members and books a late entrant as capital, not gain', () => {
    const veteran = account({
      opening: [{ ticker: 'AAA', marketValue: 1000 }],
      closing: [{ ticker: 'AAA', marketValue: 1200 }],
      openingHoldingsValue: 1000,
      closingHoldingsValue: 1200,
    });
    const joiner = account({
      closing: [{ ticker: 'AAA', marketValue: 600 }],
      closingHoldingsValue: 600,
      entryDate: day('2026-10-15'),
    });

    const r = attributeSecurities({ from: FROM, to: TO, now: NOW, accounts: [veteran, joiner] });

    // The household series books the joiner's 600 as a deposit, so the gain is 200.
    expect(r.portfolioGain).toBeCloseTo(200, 8);
    const aaa = r.rows.find((x) => x.symbol === 'AAA')!;
    expect(aaa.closingValue).toBeCloseTo(1800, 8);
    expect(aaa.gain).toBeCloseTo(200, 8);
    // Return is measured on the veteran's holding alone: +20%.
    expect(aaa.returnPct).toBeCloseTo(0.2, 6);
    expect(r.residual).toBeCloseTo(0, 8);
  });

  it('measures a book funded mid-window from its first purchase, as the headline does', () => {
    // Empty at the open; 3,000 bought two days before the close; down 66.
    const r = attributeSecurities({
      from: FROM,
      to: TO,
      now: NOW,
      accounts: [
        account({
          closing: [{ ticker: 'AAA', marketValue: 2934 }],
          closingHoldingsValue: 2934,
          ledger: [{ ticker: 'AAA', type: 'BUY', amount: 3000, date: day('2026-10-29') }],
        }),
      ],
    });
    expect(r.capitalBase).toBeCloseTo(3000, 6);
    expect(r.totalContribution).toBeCloseTo(-0.022, 10);
    expect(r.rows[0].avgWeight).toBeCloseTo(1, 10);
  });

  it('caps each list at five and never lists a flat name', () => {
    const tickers = ['A', 'B', 'C', 'D', 'E', 'F', 'G'];
    const r = attributeSecurities({
      from: FROM,
      to: TO,
      now: NOW,
      accounts: [
        account({
          opening: [...tickers.map((t) => ({ ticker: t, marketValue: 100 })), { ticker: 'FLAT', marketValue: 100 }],
          closing: [
            ...tickers.map((t, i) => ({ ticker: t, marketValue: 100 + (i + 1) })),
            { ticker: 'FLAT', marketValue: 100 },
          ],
          openingHoldingsValue: 800,
          closingHoldingsValue: 828,
        }),
      ],
    });
    expect(r.top.map((x) => x.symbol)).toEqual(['G', 'F', 'E', 'D', 'C']);
    expect(r.bottom).toEqual([]);
  });
});
