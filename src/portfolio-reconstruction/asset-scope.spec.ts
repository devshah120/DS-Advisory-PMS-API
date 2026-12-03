import { scopeLedger, scopePortfolio } from './asset-scope';
import { ReconstructedPortfolio, ReconstructedPosition } from './types';
import { valuedWindowFlows } from '../analytics/calculators/flows';

const position = (ticker: string, marketValue: number, cost: number): ReconstructedPosition => ({
  ticker,
  quantity: 1,
  averageCost: cost,
  closingPrice: marketValue,
  marketValue,
  costBasisTotal: cost,
  unrealizedGain: marketValue - cost,
  sector: '',
  industry: '',
  country: 'India',
  assetClass: 'EQUITY',
  weight: 0,
});

const book = (): ReconstructedPortfolio =>
  ({
    clientId: 'c',
    asOfDate: new Date('2026-11-30'),
    baselineDate: new Date('2026-06-30'),
    cash: 5000,
    cashShortfall: 0,
    holdingsValue: 60000,
    portfolioValue: 65000,
    totalCost: 50000,
    unrealizedGain: 10000,
    realizedGain: 0,
    positions: [position('TCS.NS', 40000, 30000), position('INF179K01UT0', 20000, 20000)],
    sectorAllocation: [] as never,
    countryAllocation: [] as never,
    assetAllocation: [] as never,
    source: 'reconstruction',
  }) as ReconstructedPortfolio;

describe('asset scope', () => {
  it('leaves the whole book untouched', () => {
    const p = book();
    expect(scopePortfolio(p, 'ALL')).toBe(p);
  });

  it('values each sleeve on its own securities, without cash, and they add back to the book', () => {
    const eq = scopePortfolio(book(), 'EQUITY');
    const mf = scopePortfolio(book(), 'MF');
    expect(eq.holdingsValue).toBe(40000);
    expect(mf.holdingsValue).toBe(20000);
    expect(eq.holdingsValue + mf.holdingsValue).toBe(book().holdingsValue);
    expect(eq.cash).toBe(0);
    expect(eq.positions.map((x) => x.weight)).toEqual([1]);
  });

  it('partitions the window flows exactly: sleeves plus unattributed fees equal the book', () => {
    const from = new Date('2026-07-01T00:00:00Z');
    const to = new Date('2026-11-30T00:00:00Z');
    const ledger = [
      { ticker: 'TCS.NS', type: 'BUY', amount: 10000, date: new Date('2026-08-01T00:00:00Z') },
      { ticker: 'INF179K01UT0', type: 'BUY', amount: 5000, date: new Date('2026-08-05T00:00:00Z') },
      { ticker: 'INF179K01UT0', type: 'DIVIDEND', amount: 120, date: new Date('2026-09-05T00:00:00Z') },
      { ticker: null, type: 'FEES', amount: 300, date: new Date('2026-10-01T00:00:00Z') },
    ] as any[];
    const sum = (rows: any[]) =>
      valuedWindowFlows(rows, 'TRANSACTIONAL', from, to, undefined, false).reduce((s, f) => s + f.amount, 0);

    const whole = sum(ledger);
    const eq = sum(scopeLedger(ledger, 'EQUITY'));
    const mf = sum(scopeLedger(ledger, 'MF'));
    const fees = sum(ledger.filter((r) => !r.ticker));
    expect(eq + mf + fees).toBeCloseTo(whole, 10);
    expect(scopeLedger(ledger, 'EQUITY')).toHaveLength(1);
    expect(scopeLedger(ledger, 'MF')).toHaveLength(2);
  });
});
