/**
 * The demerger engine, pinned to the HEG Limited scheme it was built for:
 * HEG.NS → HEGAM.NS (27.60% of cost) + HEGRAPHITE.NS (72.40%), 1:1, record
 * date 7-Sep-2026, listed 27-Nov-2026.
 */
import type { CorporateAction } from '@prisma/client';
import { replayLots as replayFifo } from '../analytics/calculators/tax-lots';
import {
  buildFlows,
  demergedJun30Basis,
  jun30Quantities,
  rebaseLedgerToJun30,
  shareDelta,
} from '../analytics/calculators/flows';
import { replayLots as replayAverage } from '../holdings/ledger-replay';
import {
  checkDemergerTerms,
  DemergerTerms,
  demergerTermsOf,
  isPreListing,
  parentLotsOnEve,
  planDemergerRows,
} from './demerger';
import { DemergerProcessor } from './processors/demerger.processor';
import { demergerLockReason } from './demerger-lock';
import type { AffectedHolding, ProcessorContext } from './processors/processor.interface';

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

const HEG: DemergerTerms = {
  parentSymbol: 'HEG.NS',
  renamedParentSymbol: 'HEGAM.NS',
  renamedParentCompany: 'HEG Advanced Materials Limited',
  resultingSymbol: 'HEGRAPHITE.NS',
  resultingCompany: 'HEG Limited',
  recordDate: d('2026-09-07'),
  listingDate: d('2026-11-27'),
  entitlementRatio: 1,
  parentCostPct: 27.6,
  resultingCostPct: 72.4,
  fractionCashPerShare: null,
  fractionPaymentDate: null,
};

const buy = (date: string, quantity: number, price: number, ticker = 'HEG.NS') => ({
  type: 'BUY',
  ticker,
  quantity,
  price,
  amount: quantity * price,
  date: d(date),
});
const sell = (date: string, quantity: number, price: number, ticker = 'HEG.NS') => ({
  type: 'SELL',
  ticker,
  quantity,
  price,
  amount: quantity * price,
  date: d(date),
});

/** Planned rows as the ledger would store them (corporateActionId stamped). */
function asLedger(rows: ReturnType<typeof planDemergerRows>['transactions'], id = 'ca-heg') {
  return rows.map((r) => ({ ...r, type: r.type as string, corporateActionId: id }));
}

describe('demerger terms', () => {
  it('accepts the HEG apportionment, which totals exactly 100', () => {
    expect(checkDemergerTerms(HEG).filter((f) => f.severity === 'ERROR')).toEqual([]);
  });

  it('rejects cost percentages that do not total 100', () => {
    const codes = checkDemergerTerms({ ...HEG, parentCostPct: 30 }).map((f) => f.code);
    expect(codes).toContain('DEMERGER_COST_PCT_SUM');
  });

  it('rejects a non-positive ratio, colliding symbols and a listing before the record date', () => {
    const codes = checkDemergerTerms({
      ...HEG,
      entitlementRatio: 0,
      renamedParentSymbol: 'HEGRAPHITE.NS',
      listingDate: d('2026-09-01'),
    }).map((f) => f.code);
    expect(codes).toEqual(
      expect.arrayContaining(['DEMERGER_RATIO_INVALID', 'DEMERGER_SYMBOLS_COLLIDE', 'DEMERGER_LISTING_BEFORE_RECORD']),
    );
  });

  it('reads stored terms back from an action row', () => {
    const terms = demergerTermsOf({
      symbol: 'HEG.NS',
      newSymbol: 'hegraphite.ns',
      newCompany: 'HEG Limited',
      recordDate: d('2026-09-07'),
      exDate: d('2026-09-07'),
      effectiveDate: d('2026-09-07'),
      details: {
        entitlementRatio: 1,
        parentCostPct: 27.6,
        resultingCostPct: 72.4,
        renamedParentSymbol: 'hegam.ns',
        renamedParentCompany: 'HEG Advanced Materials Limited',
        listingDate: '2026-11-27',
      },
    } as unknown as CorporateAction);
    expect(terms).toEqual(HEG);
  });
});

describe('parentLotsOnEve', () => {
  it('reconstructs FIFO lots on the eve, after a partial sale', () => {
    const rows = [buy('2024-03-01', 100, 400), buy('2025-06-01', 50, 600), sell('2026-08-01', 30, 700)];
    const e = parentLotsOnEve({ rows, terms: HEG, market: 'INDIA', heldToday: 120 });
    expect(e.status).toBe('OK');
    // The sale consumed the OLDEST lot first.
    expect(e.lots.map((l) => [l.quantity, l.unitCost, l.acquiredOn.toISOString().slice(0, 10)])).toEqual([
      [70, 400, '2024-03-01'],
      [50, 600, '2025-06-01'],
    ]);
    expect(e.shares).toBe(120);
  });

  it('excludes a buy dated on the record date and blocks, because its entitlement is ambiguous', () => {
    const rows = [buy('2026-07-01', 50, 687.01), buy('2026-09-07', 10, 270)];
    const e = parentLotsOnEve({ rows, terms: HEG, market: 'INDIA', heldToday: 60 });
    expect(e.shares).toBe(50);
    expect(e.status).toBe('BLOCKED');
  });

  it('treats an IST-midnight buy on the record date (18:30Z the day before) as ON the record date', () => {
    const rows = [buy('2026-07-01', 50, 687.01), { ...buy('2026-09-07', 10, 270), date: new Date('2026-09-06T18:30:00.000Z') }];
    const e = parentLotsOnEve({ rows, terms: HEG, market: 'INDIA', heldToday: 60 });
    expect(e.shares).toBe(50);
    expect(e.status).toBe('BLOCKED');
  });

  it('blocks a trade after the record date keyed to the old symbol when the parent was renamed', () => {
    const rows = [buy('2026-07-01', 50, 687.01), sell('2026-10-01', 10, 240)];
    const e = parentLotsOnEve({ rows, terms: HEG, market: 'INDIA', heldToday: 40 });
    expect(e.status).toBe('BLOCKED');
    expect(e.notes.join(' ')).toMatch(/OLD symbol/);
  });

  it('blocks a position whose ledger has drifted from its holding', () => {
    const e = parentLotsOnEve({ rows: [buy('2026-07-01', 50, 687.01)], terms: HEG, market: 'INDIA', heldToday: 52 });
    expect(e.status).toBe('BLOCKED');
  });
});

describe('planDemergerRows — HEG, one lot of 50 at 687.01', () => {
  const lots = [{ quantity: 50, unitCost: 687.01, acquiredOn: d('2026-07-01') }];
  const plan = planDemergerRows({
    clientId: 'jyoti',
    terms: HEG,
    lots,
    date: HEG.recordDate,
    reference: 'CA:test',
    fractionalPolicy: 'ROUND_DOWN',
  });

  it('closes the parent lot, reopens it as HEGAM at 27.6% and allots HEGRAPHITE at 72.4%', () => {
    expect(plan.transactions.map((t) => [t.type, t.ticker, t.quantity, t.costBasis])).toEqual([
      ['DEMERGER_COST_ADJUSTMENT', 'HEG.NS', -50, -34350.5],
      ['DEMERGER_COST_ADJUSTMENT', 'HEGAM.NS', 50, 9480.738],
      ['DEMERGER_ALLOTMENT', 'HEGRAPHITE.NS', 50, 24869.762],
    ]);
    // 687.01 × 27.6% = 189.61/share; × 72.4% = 497.40/share.
    expect(plan.parentCost / 50).toBeCloseTo(189.61476, 5);
    expect(plan.resultingCost / 50).toBeCloseTo(497.39524, 5);
  });

  it('moves no cash, and conserves cost exactly', () => {
    expect(plan.transactions.every((t) => t.amount === 0)).toBe(true);
    expect(plan.parentCost + plan.resultingCost).toBeCloseTo(plan.eveCost, 9);
    expect(plan.transactions.reduce((s, t) => s + (t.costFactor ?? 0), 0)).toBeCloseTo(1, 12);
  });

  it('keeps the ORIGINAL acquisition date on both new lots and stamps them on the record date', () => {
    for (const t of plan.transactions.filter((r) => (r.quantity ?? 0) > 0)) {
      expect(t.acquisitionDate).toEqual(d('2026-07-01'));
      expect(t.date).toEqual(HEG.recordDate);
    }
  });

  it('rounds a fractional entitlement at the CLIENT level, off the newest lot', () => {
    const p = planDemergerRows({
      clientId: 'x',
      terms: { ...HEG, entitlementRatio: 1 / 3 },
      lots: [
        { quantity: 10, unitCost: 100, acquiredOn: d('2024-01-01') },
        { quantity: 10, unitCost: 200, acquiredOn: d('2025-01-01') },
      ],
      date: HEG.recordDate,
      reference: 'r',
      fractionalPolicy: 'ROUND_DOWN',
    });
    const allotted = p.transactions.filter((t) => t.type === 'DEMERGER_ALLOTMENT');
    expect(p.resultingShares).toBe(6); // floor(20/3)
    expect(p.fractionalShares).toBeCloseTo(2 / 3, 9);
    expect(allotted[0].quantity).toBeCloseTo(10 / 3, 9); // oldest lot untouched
    // All of the resulting company's basis stays on the shares issued.
    expect(allotted.reduce((s, t) => s + (t.costBasis ?? 0), 0)).toBeCloseTo(3000 * 0.724, 6);
  });
});

describe('every engine reads the demerger rows consistently', () => {
  // Two lots, one long-term, so holding periods are visible.
  const trades = [buy('2024-03-01', 30, 400), buy('2026-07-01', 20, 687.01)];
  const e = parentLotsOnEve({ rows: trades, terms: HEG, market: 'INDIA', heldToday: 50 });
  const plan = planDemergerRows({
    clientId: 'c',
    terms: HEG,
    lots: e.lots,
    date: HEG.recordDate,
    reference: 'r',
    fractionalPolicy: 'ROUND_DOWN',
  });
  const ledger = [...trades, ...asLedger(plan.transactions)];

  it('FIFO: two lots per new symbol, each with its own date and apportioned cost', () => {
    const { openLots, unmatchedSales } = replayFifo(ledger, { market: 'INDIA' });
    expect(unmatchedSales).toEqual([]);
    const view = openLots.map((l) => [l.ticker, l.quantity, +l.unitCost.toFixed(4), l.acquiredOn.toISOString().slice(0, 10)]);
    expect(view).toEqual([
      ['HEGAM.NS', 30, 110.4, '2024-03-01'],
      ['HEGAM.NS', 20, 189.6148, '2026-07-01'],
      ['HEGRAPHITE.NS', 30, 289.6, '2024-03-01'],
      ['HEGRAPHITE.NS', 20, 497.3952, '2026-07-01'],
    ]);
  });

  it('FIFO: selling resulting-company shares is LONG-term on the original purchase date', () => {
    const { gains } = replayFifo([...ledger, sell('2026-12-01', 30, 560, 'HEGRAPHITE.NS')], { market: 'INDIA' });
    expect(gains).toHaveLength(1);
    expect(gains[0].term).toBe('LONG');
    expect(gains[0].costBasis).toBeCloseTo(30 * 289.6, 6);
  });

  it('average-cost replay (Holding sync) gives the same quantities and total cost', () => {
    const parent = replayAverage(ledger.filter((r) => r.ticker === 'HEGAM.NS'));
    const child = replayAverage(ledger.filter((r) => r.ticker === 'HEGRAPHITE.NS'));
    const old = replayAverage(ledger.filter((r) => r.ticker === 'HEG.NS'));
    expect(old.quantity).toBe(0);
    expect(parent.quantity).toBe(50);
    expect(child.quantity).toBe(50);
    expect(parent.costBasis + child.costBasis).toBeCloseTo(30 * 400 + 20 * 687.01, 6);
    expect(old.realizedPnL + parent.realizedPnL + child.realizedPnL).toBe(0);
  });

  it('share deltas move the position from HEG to HEGAM and add HEGRAPHITE', () => {
    const net = (t: string) => ledger.filter((r) => r.ticker === t).reduce((s, r) => s + shareDelta(r), 0);
    expect([net('HEG.NS'), net('HEGAM.NS'), net('HEGRAPHITE.NS')]).toEqual([0, 50, 50]);
  });

  it('creates no cash flow: XIRR flows are identical with and without the demerger rows', () => {
    const terminal = 50 * 284 + 50 * 557.65;
    const without = buildFlows(trades, 'TRANSACTIONAL', terminal, d('2026-11-29'));
    const withRows = buildFlows(ledger, 'TRANSACTIONAL', terminal, d('2026-11-29'));
    expect(withRows).toEqual(without);
  });
});

describe('30-June rebase across the demerger (bulk-import client)', () => {
  // The import BUY on 1-Jul is the 30-June position; the 30-June close is 516.70.
  const trades = [buy('2026-07-01', 50, 687.01)];
  const plan = planDemergerRows({
    clientId: 'jyoti',
    terms: HEG,
    lots: [{ quantity: 50, unitCost: 687.01, acquiredOn: d('2026-07-01') }],
    date: HEG.recordDate,
    reference: 'r',
    fractionalPolicy: 'ROUND_DOWN',
  });
  const ledger = [...trades, ...asLedger(plan.transactions)];
  const current = new Map([
    ['HEGAM.NS', 50],
    ['HEGRAPHITE.NS', 50],
  ]);
  const close = new Map([['HEG.NS', 516.7]]);

  it('still opens on one synthetic 30-June HEG.NS buy, so XIRR is continuous', () => {
    const jun30 = jun30Quantities(ledger, current, true);
    expect([...jun30.entries()].map(([t, p]) => [t, p.quantity])).toEqual([['HEG.NS', 50]]);
    const rebased = rebaseLedgerToJun30(ledger, close, current, true);
    const built = buildFlows(rebased, 'TRANSACTIONAL', 1000, d('2026-11-29'));
    expect(built.status).toBe('ok');
    if (built.status === 'ok') {
      // The opening buy and the terminal value. The demerger adds nothing between.
      expect(built.flows.map((f) => +f.amount.toFixed(2))).toEqual([-25835, 1000]);
    }
  });

  it('splits the 30-June basis 27.6 / 72.4 onto HEGAM and HEGRAPHITE, not the tax cost', () => {
    const jun30 = jun30Quantities(ledger, current, true);
    const basis = demergedJun30Basis(ledger, jun30, close, true);
    expect(basis.get('HEGAM.NS')!.costBasisTotal).toBeCloseTo(25835 * 0.276, 6);
    expect(basis.get('HEGRAPHITE.NS')!.costBasisTotal).toBeCloseTo(25835 * 0.724, 6);
  });
});

describe('pre-listing window', () => {
  const windows = new Map([['HEGRAPHITE.NS', '2026-11-27']]);
  it('is open from the record date until the day before listing', () => {
    expect(isPreListing(windows, 'HEGRAPHITE.NS', d('2026-09-30'))).toBe(true);
    expect(isPreListing(windows, 'HEGRAPHITE.NS', d('2026-11-26'))).toBe(true);
    expect(isPreListing(windows, 'HEGRAPHITE.NS', d('2026-11-27'))).toBe(false);
    expect(isPreListing(windows, 'HEGAM.NS', d('2026-09-30'))).toBe(false);
  });
});

describe('DemergerProcessor', () => {
  const action = {
    id: 'ca-heg',
    symbol: 'HEG.NS',
    company: 'HEG Limited',
    newSymbol: 'HEGRAPHITE.NS',
    newCompany: 'HEG Limited',
    recordDate: d('2026-09-07'),
    exDate: d('2026-09-07'),
    effectiveDate: d('2026-09-07'),
    market: 'INDIA',
    actionType: 'DEMERGER',
    details: {
      entitlementRatio: 1,
      parentCostPct: 27.6,
      resultingCostPct: 72.4,
      renamedParentSymbol: 'HEGAM.NS',
      renamedParentCompany: 'HEG Advanced Materials Limited',
      listingDate: '2026-11-27',
    },
  } as unknown as CorporateAction;

  const holding = (over: Partial<AffectedHolding> = {}): AffectedHolding => {
    const rows = [buy('2026-07-01', 50, 687.01)];
    return {
      holdingId: 'h1',
      clientId: 'jyoti',
      clientName: 'Jyoti',
      clientCurrency: 'INR',
      ticker: 'HEG.NS',
      company: 'HEG Limited',
      quantity: 50,
      averageCost: 687.01,
      currentPrice: 698.45,
      marketValue: 34922.5,
      sector: 'Industrials',
      industry: 'Electrical Equipment & Parts',
      country: 'India',
      exchange: 'NSE',
      demerger: {
        ...parentLotsOnEve({ rows, terms: HEG, market: 'INDIA', heldToday: 50 }),
        rows: rows.map((r) => ({ ...r, costBasis: null as number | null })),
      },
      ...over,
    };
  };

  const context = (holdings: AffectedHolding[]): ProcessorContext =>
    ({
      action,
      holdings,
      settings: { fractionalSharePolicy: 'ROUND_DOWN', cashInLieuPolicy: 'MARKET_PRICE' },
      tx: {} as never,
      runReference: 'CA:ca-heg:1',
    }) as ProcessorContext;

  it('renames the parent holding to HEGAM at 27.6% of cost and opens HEGRAPHITE at 72.4%', () => {
    const [change] = new DemergerProcessor().plan(context([holding()]));
    expect(change.impact.status).toBe('READY');
    expect(change.holdingUpdate).toMatchObject({
      holdingId: 'h1',
      quantity: 50,
      ticker: 'HEGAM.NS',
      company: 'HEG Advanced Materials Limited',
    });
    expect(change.holdingUpdate!.averageCost).toBeCloseTo(189.61476, 5);
    expect(change.newHolding).toMatchObject({ ticker: 'HEGRAPHITE.NS', company: 'HEG Limited', quantity: 50, sector: 'Industrials' });
    expect(change.newHolding!.averageCost).toBeCloseTo(497.39524, 5);
    expect(change.impact.cashImpact).toBe(0);
    // Reconciliation's cost check: the parent lost exactly what the child gained.
    expect(change.impact.basisReduction).toBeCloseTo(50 * 687.01 * 0.724, 6);
  });

  it('plans a blocked client with no rows, so the run fails and stays re-runnable', () => {
    const [change] = new DemergerProcessor().plan(
      context([holding({ quantity: 52, demerger: { lots: [], shares: 0, status: 'BLOCKED', notes: ['drift'], rows: [] } })]),
    );
    expect(change.impact.status).toBe('BLOCKED');
    expect(change.transactions).toEqual([]);
    expect(change.holdingUpdate).toBeNull();
  });
});

describe('fractional entitlements sold for cash', () => {
  const terms = { ...HEG, entitlementRatio: 1 / 3, fractionCashPerShare: 540, fractionPaymentDate: d('2026-11-28') };
  const lots = [
    { quantity: 10, unitCost: 300, acquiredOn: d('2024-01-01') },
    { quantity: 10, unitCost: 600, acquiredOn: d('2026-07-01') },
  ];
  const plan = planDemergerRows({ clientId: 'x', terms, lots, date: HEG.recordDate, reference: 'r', fractionalPolicy: 'ROUND_DOWN' });

  it('allots the whole entitlement, then sells the 2/3 fraction at the trustee rate', () => {
    const allotted = plan.transactions.filter((t) => t.type === 'DEMERGER_ALLOTMENT');
    expect(allotted.reduce((s, t) => s + (t.quantity ?? 0), 0)).toBeCloseTo(20 / 3, 9);
    const sale = plan.transactions.find((t) => t.type === 'SELL')!;
    expect(sale.ticker).toBe('HEGRAPHITE.NS');
    expect(sale.quantity).toBeCloseTo(2 / 3, 9);
    expect(sale.amount).toBeCloseTo(360, 6);
    expect(sale.date).toEqual(d('2026-11-28'));
    expect(plan.resultingShares).toBeCloseTo(6, 9);
    expect(plan.fractionCash).toBeCloseTo(360, 6);
  });

  it('FIFO reports the fraction as a disposal from the ORIGINAL acquisition date', () => {
    const { gains } = replayFifo(asLedger(plan.transactions), { market: 'INDIA' });
    expect(gains).toHaveLength(1);
    expect(gains[0].acquiredOn).toEqual(d('2024-01-01'));
    expect(gains[0].term).toBe('LONG');
    // 72.4% of a 300 parent share, spread over 1/3 resulting share = 651.6 per resulting share.
    expect(gains[0].costBasis).toBeCloseTo((2 / 3) * 651.6, 6);
  });

  it('the Holding replay leaves 6 whole shares at the unchanged per-share cost', () => {
    const child = replayAverage(asLedger(plan.transactions).filter((r) => r.ticker === 'HEGRAPHITE.NS'));
    expect(child.quantity).toBeCloseTo(6, 9);
    expect(child.costBasis / child.quantity).toBeCloseTo(plan.resultingCost / (20 / 3), 6);
  });

  it('is a real cash flow, unlike the allotment', () => {
    const built = buildFlows(asLedger(plan.transactions), 'TRANSACTIONAL', 0, d('2026-11-29'));
    if (built.status === 'ok') expect(built.flows.some((f) => Math.abs(f.amount - 360) < 1e-6)).toBe(true);
    else expect(built.status).toBe('ok');
  });

  it('refuses a payment date in the future', () => {
    const codes = checkDemergerTerms({ ...terms, fractionPaymentDate: new Date(Date.now() + 86_400_000 * 5) }).map((f) => f.code);
    expect(codes).toContain('DEMERGER_FRACTION_PAID_FUTURE');
  });
});

describe('FIFO places carried-over lots by acquisition date', () => {
  it('sells a 2024 demerged lot before an ex-date purchase that replays just ahead of it', () => {
    const plan = planDemergerRows({
      clientId: 'c',
      terms: HEG,
      lots: [{ quantity: 10, unitCost: 400, acquiredOn: d('2024-03-01') }],
      date: HEG.recordDate,
      reference: 'r',
      fractionalPolicy: 'ROUND_DOWN',
    });
    // An ex-date HEGAM buy stamped at IST midnight sorts BEFORE the scheme's rows.
    const exDateBuy = { ...buy('2026-09-07', 5, 272, 'HEGAM.NS'), date: new Date('2026-09-06T18:30:00.000Z') };
    const { gains } = replayFifo(
      [exDateBuy, ...asLedger(plan.transactions), sell('2026-12-01', 10, 300, 'HEGAM.NS')],
      { market: 'INDIA' },
    );
    expect(gains.map((g) => g.acquiredOn.toISOString().slice(0, 10))).toEqual(['2024-03-01']);
  });
});

describe('demerger lock', () => {
  const booked = [
    {
      id: 'ca-heg',
      symbol: 'HEG.NS',
      newSymbol: 'HEGRAPHITE.NS',
      newCompany: 'HEG Limited',
      recordDate: d('2026-09-07'),
      exDate: d('2026-09-07'),
      effectiveDate: d('2026-09-07'),
      market: 'INDIA',
      details: { entitlementRatio: 1, parentCostPct: 27.6, resultingCostPct: 72.4, renamedParentSymbol: 'HEGAM.NS' },
    },
  ] as never[];
  const reason = (t: Parameters<typeof demergerLockReason>[0]) => demergerLockReason(t, booked);

  it("refuses the demerger's own rows, whatever their type", () => {
    expect(reason({ ticker: 'HEGRAPHITE.NS', type: 'SELL', date: d('2026-11-28'), corporateActionId: 'ca-heg' })).toMatch(/written by/);
    expect(reason({ ticker: 'HEGAM.NS', type: 'DEMERGER_COST_ADJUSTMENT', date: d('2026-09-07') })).not.toBeNull();
  });

  it('refuses a parent trade on or before the record date (it would change the booked lots)', () => {
    expect(reason({ ticker: 'HEG.NS', type: 'BUY', date: d('2026-07-01') })).toMatch(/Amend the demerger/);
    expect(reason({ ticker: 'HEG.NS', type: 'SELL', date: new Date('2026-09-06T18:30:00.000Z') })).not.toBeNull();
  });

  it('refuses the old symbol after a rename, naming the new one', () => {
    expect(reason({ ticker: 'HEG.NS', type: 'SELL', date: d('2026-10-01') })).toMatch(/book this under HEGAM/);
  });

  it('refuses the new symbols before they existed, and allows them after', () => {
    expect(reason({ ticker: 'HEGRAPHITE.NS', type: 'BUY', date: d('2026-08-01') })).toMatch(/did not exist/);
    expect(reason({ ticker: 'HEGRAPHITE.NS', type: 'BUY', date: d('2026-11-28') })).toBeNull();
    expect(reason({ ticker: 'HEGAM.NS', type: 'SELL', date: d('2026-09-07') })).toBeNull();
  });

  it('leaves non-position rows and other tickers alone', () => {
    expect(reason({ ticker: 'HEG.NS', type: 'DIVIDEND', date: d('2026-07-22') })).toBeNull();
    expect(reason({ ticker: 'RELIANCE.NS', type: 'BUY', date: d('2026-07-01') })).toBeNull();
  });
});
