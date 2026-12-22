import { scannerMarket } from './market-scanner.controller';
import { isUsCandidate, packBars, unpackBars } from './us-market-scanner.service';
import { UsBar, UsSeries, mergeBars, parseChart, scanUs, sessionCalendar, settledThrough } from './us-scan';
import { exchangeOf, isUsEquityTicker, parseIndexPage, usTicker } from './us-universe';

const day = (i: number) => new Date(Date.UTC(2026, 0, 1) + i * 86_400_000).toISOString().slice(0, 10);

/** `n` flat sessions at 100, volume 1,000, then whatever `last` says. */
function series(ticker: string, n: number, last: Partial<UsBar> = {}, from = 0): UsSeries {
  const bars: UsBar[] = [];
  for (let i = from; i < n - 1; i++) bars.push({ date: day(i), high: 101, low: 99, close: 100, volume: 1000 });
  bars.push({ date: day(n - 1), high: 101, low: 99, close: 100, volume: 1000, ...last });
  return { ticker, name: ticker, exchange: 'NASDAQ', listing: 'NasdaqGS', kind: 'STOCK', sector: null, bars, splits: [] };
}

describe('US universe', () => {
  it('spells class shares the way Yahoo and the book do', () => {
    expect(['brk.b', 'BRK/B', '$BRK-B', 'BF.B '].map(usTicker)).toEqual(['BRK-B', 'BRK-B', 'BRK-B', 'BF-B']);
  });

  it('leaves out CUSIPs, Indian symbols and fund ISINs', () => {
    expect(['NVDA', 'BRK-B', 'TM', '912828XX1', 'RELIANCE-NS', 'INF209K01YN0', 'RELIANCE.NS'].map((t) => isUsEquityTicker(usTicker(t)))).toEqual([
      true,
      true,
      true,
      false,
      false,
      false,
      false,
    ]);
  });

  it('leaves out SHORT Indian symbols, which fit the share-class pattern once dotted', () => {
    // TCS.NS -> TCS-NS looked like BRK-B to the pattern; RELIANCE was only
    // ever excluded for being too long.
    expect(['TCS.NS', 'ITC.NS', 'SBIN.BO', 'LT.NS', 'BF-B', 'BF.B'].map((t) => isUsEquityTicker(usTicker(t)))).toEqual([
      false,
      false,
      false,
      false,
      true,
      true,
    ]);
  });

  it('folds Yahoo exchange codes into NYSE and NASDAQ, and drops OTC', () => {
    expect(['NMS', 'NGM', 'NYQ', 'PCX', 'ASE', 'BTS', 'PNK', null].map(exchangeOf)).toEqual([
      'NASDAQ',
      'NASDAQ',
      'NYSE',
      'NYSE',
      'NYSE',
      'CBOE',
      null,
      null,
    ]);
  });

  it('reads symbol, name and GICS sector from a constituents table, footnotes and all', () => {
    const html = `
      <table class="wikitable"><tr><th>Year</th><th>Close</th></tr><tr><td>1995</td><td>1</td></tr></table>
      <table class="wikitable sortable" id="constituents"><tbody>
        <tr><th>Symbol</th><th>Security</th><th>GICS Sector</th></tr>
        <tr><td><a href="x">MMM</a></td><td>3M</td><td>Industrials</td></tr>
        <tr><td>BRK.B</td><td>Berkshire Hathaway<sup>[3]</sup></td><td>Financials</td></tr>
        <tr><td>AT&amp;T?</td><td>bad</td><td>x</td></tr>
      </tbody></table>`;
    expect(parseIndexPage(html)).toEqual([
      { ticker: 'MMM', name: '3M', sector: 'Industrials' },
      { ticker: 'BRK-B', name: 'Berkshire Hathaway', sector: 'Financials' },
    ]);
  });
});

describe('Yahoo bars', () => {
  it('treats today as unsettled until 4:20 PM in New York, whatever the zone of the server', () => {
    // 21 Dec 2026 is winter: New York is UTC−5.
    expect(settledThrough(Date.parse('2026-12-21T20:00:00Z'))).toBe('2026-12-20'); // 3:00 PM ET
    expect(settledThrough(Date.parse('2026-12-21T21:25:00Z'))).toBe('2026-12-21'); // 4:25 PM ET
    // 1:30 AM IST on the 22nd is still the 21st's afternoon in New York.
    expect(settledThrough(Date.parse('2026-12-21T20:00:00Z'))).toBe('2026-12-20');
  });

  const chart = {
    chart: {
      result: [
        {
          meta: { gmtoffset: -18000, exchangeName: 'NMS', fullExchangeName: 'NasdaqGS', instrumentType: 'EQUITY', longName: 'NVIDIA Corporation' },
          // 09:30 ET on 17, 18 and 21 Dec 2026.
          timestamp: [1797517800, 1797604200, 1797863400],
          indicators: { quote: [{ high: [10, null, 12], low: [9, 9.5, 11], close: [9.5, 10, 11.5], volume: [100, null, 300] }] },
          events: { splits: { '1': { date: 1797517800, numerator: 10, denominator: 1 } } },
        },
      ],
    },
  };

  it('dates bars in New York, fills a missing high or volume, and drops the unsettled session', () => {
    const parsed = parseChart(chart, '2026-12-18');
    expect(parsed?.bars).toEqual([
      { date: '2026-12-17', high: 10, low: 9, close: 9.5, volume: 100 },
      { date: '2026-12-18', high: 10, low: 9.5, close: 10, volume: 0 },
    ]);
    expect(parsed?.splits).toEqual([{ date: '2026-12-17', ratio: '10:1' }]);
    expect(parsed?.name).toBe('NVIDIA Corporation');
    expect(parseChart(chart, '2026-12-21')?.bars).toHaveLength(3);
  });

  it('lets a fresh bar replace the stored one for the same day', () => {
    const merged = mergeBars(
      [{ date: day(0), high: 1, low: 1, close: 1, volume: 1 }, { date: day(1), high: 1, low: 1, close: 1, volume: 1 }],
      [{ date: day(1), high: 2, low: 2, close: 2, volume: 2 }],
    );
    expect(merged.map((b) => b.close)).toEqual([1, 2]);
  });

  it('round-trips bars through the stored form', () => {
    const bars = series('X', 3).bars;
    expect(unpackBars(packBars(bars))).toEqual(bars);
  });
});

describe('US scan', () => {
  it('keeps only dates enough stocks traded on, and the last 252 of them', () => {
    const many = Array.from({ length: 10 }, (_, i) => series(`S${i}`, 300));
    many.push({ ...series('ODD', 1), bars: [{ date: '2027-06-01', high: 1, low: 1, close: 1, volume: 1 }] });
    const cal = sessionCalendar(many);
    expect(cal).toHaveLength(252);
    expect(cal[cal.length - 1]).toBe(day(299));
  });

  it('flags a 52-week high and low against the whole window', () => {
    const up = series('UP', 260, { high: 105, low: 100, close: 104 });
    const down = series('DOWN', 260, { low: 90, close: 91 });
    const cal = sessionCalendar([up, down]);
    const rows = scanUs([up, down], cal);
    const byTicker = Object.fromEntries(rows.map((r) => [r.ticker, r]));
    expect(byTicker.UP.isHigh).toBe(true);
    expect(byTicker.UP.isLow).toBe(false);
    expect(byTicker.DOWN.isLow).toBe(true);
    expect(byTicker.DOWN.pctFromLow).toBeCloseTo((91 / 90 - 1) * 100);
  });

  it('measures a volume shock against the sessions before today, in dollars too', () => {
    const shock = series('SHOCK', 30, { volume: 5000, close: 20 });
    const [row] = scanUs([shock], sessionCalendar([shock]));
    expect(row.avgVol10).toBe(1000);
    expect(row.volume / (row.avgVol10 as number)).toBe(5);
    expect(row.dollarVolume).toBe(100_000);
    expect(isUsCandidate(row)).toBe(true);
  });

  it('does not call a new listing\'s first weeks 52-week highs, and has no averages before them', () => {
    const fresh = series('IPO', 30, { high: 200, close: 199 }, 20);
    const old = series('OLD', 30);
    const rows = scanUs([fresh, old], sessionCalendar([fresh, old]));
    const ipo = rows.find((r) => r.ticker === 'IPO');
    expect(ipo?.sessions).toBe(10);
    expect(ipo?.isHigh).toBe(false);
    expect(ipo?.avgVol20).toBeNull();
  });

  it('leaves out a stock that did not trade in the last session', () => {
    const halted = series('HALT', 29);
    const live = series('LIVE', 30);
    const rows = scanUs([halted, live], sessionCalendar([halted, live]));
    expect(rows.map((r) => r.ticker)).toEqual(['LIVE']);
  });

  it('notes the latest split inside the window', () => {
    const s = { ...series('SPLIT', 30), splits: [{ date: day(25), ratio: '4:1' }] };
    const [row] = scanUs([s], sessionCalendar([s]));
    expect(row.adjustment).toEqual({ date: day(25), label: 'SPLIT 4:1' });
  });
});

describe('scanner market parameter', () => {
  it('reads US and IN, keeps India for an older page that sends nothing, and refuses the rest', () => {
    expect(scannerMarket('US')).toBe('US');
    expect(scannerMarket('us')).toBe('US');
    expect(scannerMarket('IN')).toBe('INDIA');
    expect(scannerMarket('INDIA')).toBe('INDIA');
    expect(scannerMarket(undefined)).toBe('INDIA');
    expect(() => scannerMarket('UK')).toThrow();
  });
});
