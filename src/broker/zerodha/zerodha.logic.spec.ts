import * as XLSX from 'xlsx';
import {
  BookSide,
  BrokerHolding,
  LedgerTrade,
  StoredFill,
  TradebookError,
  bookingOrder,
  buildTrades,
  dayIsClosed,
  fillId,
  fromKiteTrades,
  ownedAtOpen,
  parseTradebook,
  reconcileHoldings,
  sessionDay,
  toBrokerHoldings,
  tokenExpiry,
} from './zerodha.logic';

/** 5 PM IST on 4 December 2026, after the close. */
const EVENING = new Date('2026-12-04T11:30:00Z');

let seq = 0;
const fill = (over: Partial<StoredFill> = {}): StoredFill => ({
  id: `f${++seq}`,
  day: '2026-12-03',
  exchange: 'NSE',
  tradingSymbol: 'INFY',
  isin: null,
  ticker: 'INFY.NS',
  side: 'BUY',
  quantity: 10,
  price: 1500,
  product: 'CNC',
  time: '10:00:00',
  source: 'API',
  state: 'NEW',
  reference: null,
  lastError: null,
  ...over,
});
const row = (over: Partial<LedgerTrade> = {}): LedgerTrade => ({
  ticker: 'INFY.NS',
  type: 'BUY',
  quantity: 10,
  day: '2026-12-03',
  ...over,
});
const trades = (fills: StoredFill[], ledger: LedgerTrade[] = [], now = EVENING) => buildTrades(fills, ledger, now, () => null);

describe('days and sessions', () => {
  it('reads holdings fetched before 8 AM as the previous day', () => {
    expect(sessionDay(new Date('2026-12-04T01:00:00Z'))).toBe('2026-12-03'); // 6:30 AM IST
    expect(sessionDay(new Date('2026-12-04T04:00:00Z'))).toBe('2026-12-04'); // 9:30 AM IST
    expect(sessionDay(new Date('2026-12-03T19:00:00Z'))).toBe('2026-12-03'); // 12:30 AM IST on the 4th
  });

  it('ends a session at the next 6 AM IST', () => {
    expect(tokenExpiry(new Date('2026-12-04T04:00:00Z')).toISOString()).toBe('2026-12-05T00:30:00.000Z');
    expect(tokenExpiry(new Date('2026-12-03T23:00:00Z')).toISOString()).toBe('2026-12-04T00:30:00.000Z'); // 4:30 AM
  });

  it('closes the day at 4 PM IST', () => {
    expect(dayIsClosed('2026-12-04', new Date('2026-12-04T10:29:00Z'))).toBe(false);
    expect(dayIsClosed('2026-12-04', new Date('2026-12-04T10:30:00Z'))).toBe(true);
    expect(dayIsClosed('2026-12-03', new Date('2026-12-04T04:00:00Z'))).toBe(true);
  });
});

describe('holdings', () => {
  const base = { tradingsymbol: 'SBIN', exchange: 'NSE', isin: 'INE062A01020' };

  it('counts pledged, unsettled, margin and sold-today shares as owned at the open', () => {
    expect(
      ownedAtOpen({
        ...base,
        quantity: 10,
        used_quantity: 5,
        t1_quantity: 3,
        collateral_quantity: 20,
        mtf: { quantity: 2, used_quantity: 1 },
      }),
    ).toBe(41);
    expect(ownedAtOpen({ ...base, quantity: 16 })).toBe(16);
  });

  it('joins one stock listed under two exchanges and drops empty lines', () => {
    const out = toBrokerHoldings(
      [
        { ...base, quantity: 10, average_price: 100 },
        { ...base, exchange: 'BSE', quantity: 30, average_price: 200 },
        { tradingsymbol: 'SOLD', exchange: 'NSE', isin: 'INE000000000', quantity: 0 },
      ],
      [{ tradingsymbol: 'INF205K01NT8', fund: 'A Fund', quantity: 382.488 }],
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ quantity: 40, avgPrice: 175 });
    expect(out[1]).toMatchObject({ isFund: true, quantity: 382.488, isin: 'INF205K01NT8' });
  });
});

describe('fromKiteTrades', () => {
  it('takes the day from the fill, reads either quantity field, and leaves derivatives out', () => {
    const { fills, otherSegments } = fromKiteTrades(
      [
        { trade_id: '1', exchange: 'NSE', tradingsymbol: 'INFY', transaction_type: 'BUY', average_price: 10, quantity: 2, fill_timestamp: '2026-12-03 09:16:39' },
        { trade_id: '2', exchange: 'BSE', tradingsymbol: 'INFY', transaction_type: 'SELL', average_price: 10, filled: 3, fill_timestamp: '09:16:39' },
        { trade_id: '3', exchange: 'NFO', tradingsymbol: 'NIFTY26DECFUT', transaction_type: 'BUY', average_price: 10, quantity: 75 },
      ],
      '2026-12-04',
    );
    expect(otherSegments).toBe(1);
    expect(fills.map((f) => [f.day, f.side, f.quantity, f.time])).toEqual([
      ['2026-12-03', 'BUY', 2, '09:16:39'],
      ['2026-12-04', 'SELL', 3, null],
    ]);
  });
});

describe('parseTradebook', () => {
  const HEAD = 'symbol,isin,trade_date,exchange,segment,series,trade_type,auction,quantity,price,trade_id,order_id,order_execution_time';
  const csv = (...lines: string[]) => Buffer.from([HEAD, ...lines].join('\n'));

  it('reads the Console CSV', () => {
    const b = parseTradebook(
      csv(
        'INFY,INE009A01021,2026-09-04,NSE,EQ,EQ,buy,false,10.000000,1500.500000,0012345,1100000000012345678,2026-09-04T09:20:11',
        'REMUS,INE0O2V01012,2026-09-04,NSE,EQ,SM,sell,false,100,1200,777,11,2026-09-04T10:00:00',
        'NIFTY26SEPFUT,,2026-09-04,NSE,FO,,buy,false,75,25000,9,12,2026-09-04T10:00:00',
      ),
      'tradebook-AB1234-EQ.csv',
    );
    expect(b.userId).toBe('AB1234');
    expect(b.otherSegments).toBe(1);
    expect(b.unreadable).toEqual([]);
    expect(b.fills[0]).toMatchObject({
      day: '2026-09-04',
      side: 'BUY',
      quantity: 10,
      price: 1500.5,
      isin: 'INE009A01021',
      time: '09:20:11',
      // Nineteen digits: a number would have lost the last ones.
      orderId: '1100000000012345678',
    });
    expect(b.fills[1].tradingSymbol).toBe('REMUS-SM');
  });

  it('gives the API and the file the same ID for the same trade', () => {
    const [f] = parseTradebook(csv('INFY,INE009A01021,2026-09-04,NSE,EQ,EQ,buy,false,10,1500,0012345,1,'), 'x.csv').fills;
    const [k] = fromKiteTrades(
      [{ trade_id: '12345', exchange: 'NSE', tradingsymbol: 'INFY', transaction_type: 'BUY', average_price: 1500, quantity: 10, fill_timestamp: '2026-09-04 09:20:11' }],
      '2026-09-04',
    ).fills;
    expect(fillId('c', f)).toBe(fillId('c', k));
  });

  it('settles day-first against month-first dates from the file itself', () => {
    const line = (d: string) => `INFY,INE009A01021,${d},NSE,EQ,EQ,buy,false,10,1500,1,1,`;
    const days = (...d: string[]) => parseTradebook(csv(...d.map(line)), 'x.csv').fills.map((f) => f.day);
    expect(days('04/09/2026', '25/09/2026')).toEqual(['2026-09-04', '2026-09-25']);
    expect(days('09/04/2026', '09/25/2026')).toEqual(['2026-09-04', '2026-09-25']);
    expect(days('04-09-2026')).toEqual(['2026-09-04']);
  });

  it('reads the Excel version: a preamble, spaced headers and real date cells', () => {
    const ws = XLSX.utils.aoa_to_sheet([
      ['', 'Client ID', 'AB1234'],
      [],
      ['', 'Symbol', 'ISIN', 'Trade Date', 'Exchange', 'Segment', 'Series', 'Trade Type', 'Auction', 'Quantity', 'Price', 'Trade ID', 'Order ID', 'Order Execution Time'],
      ['', 'INFY', 'INE009A01021', 46269, 'NSE', 'EQ', 'EQ', 'buy', 'false', 10, 1500, '555', '1', ''],
      ['', 'INFY', 'INE009A01021', 'soon', 'NSE', 'EQ', 'EQ', 'buy', 'false', 10, 1500, '556', '1', ''],
    ]);
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, 'Equity');
    const b = parseTradebook(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }), 'anything.xlsx');
    expect(b.userId).toBe('AB1234');
    expect(b.fills).toHaveLength(1);
    expect(b.fills[0].day).toBe('2026-09-04');
    expect(b.unreadable).toEqual([5]);
  });

  it('refuses another kind of file', () => {
    expect(() => parseTradebook(Buffer.from('ISIN,Quantity\nINE009A01021,5'), 'holdings.csv')).toThrow(TradebookError);
  });
});

describe('buildTrades', () => {
  it('makes one trade of an order filled in pieces', () => {
    const [t] = trades([fill({ quantity: 40, price: 100 }), fill({ quantity: 60, price: 101 })]);
    expect(t).toMatchObject({ status: 'READY', quantity: 100, amount: 10060, fills: 2 });
    expect(t.open).toMatchObject({ quantity: 100, amount: 10060 });
  });

  it('finds a trade already on the ledger, in one row or several', () => {
    expect(trades([fill({ quantity: 100 })], [row({ quantity: 100 })])[0].status).toBe('ON_LEDGER');
    expect(trades([fill({ quantity: 100 })], [row({ quantity: 60 }), row({ quantity: 40 })])[0].status).toBe('ON_LEDGER');
  });

  it('never offers a trade that is on the ledger with another quantity', () => {
    expect(trades([fill({ quantity: 100 })], [row({ quantity: 60 })])[0].status).toBe('DIFFERS');
  });

  it('books only the fills that arrived after the first booking', () => {
    const [t] = trades(
      [fill({ quantity: 60, state: 'BOOKED', reference: 'r1' }), fill({ quantity: 40, price: 1600 })],
      [row({ quantity: 60 })],
    );
    expect(t.status).toBe('READY');
    expect(t.open).toMatchObject({ quantity: 40, amount: 64000 });
    expect(t.batches).toBe(1);
  });

  it('does not book again a trade whose ledger row was deleted', () => {
    expect(trades([fill({ state: 'BOOKED', reference: 'r1' })])[0].status).toBe('DIFFERS');
  });

  it('holds a trade that sits on the ledger under a nearby date, and claims that row once', () => {
    const out = trades([fill({ day: '2026-12-01' }), fill({ day: '2026-12-02' })], [row({ day: '2026-12-03' })]);
    expect(out.map((t) => t.status).sort()).toEqual(['POSSIBLE_DUPLICATE', 'READY']);
    expect(trades([fill({ day: '2026-11-20' })], [row()])[0].status).toBe('READY');
  });

  it('keeps intraday trades out', () => {
    expect(trades([fill({ product: 'MIS' })])).toEqual([]);
    expect(trades([fill(), fill({ side: 'SELL' })]).map((t) => t.status)).toEqual(['INTRADAY', 'INTRADAY']);
    expect(trades([fill(), fill({ side: 'SELL', quantity: 4 })]).map((t) => t.status)).toEqual(['READY', 'READY']);
  });

  it('waits for the close, for a symbol, and for a usable date', () => {
    const midday = new Date('2026-12-03T06:30:00Z');
    expect(trades([fill()], [], midday)[0].status).toBe('MARKET_OPEN');
    expect(trades([fill({ ticker: null })])[0].status).toBe('NEEDS_SYMBOL');
    expect(buildTrades([fill()], [], EVENING, () => 'too early')[0]).toMatchObject({ status: 'BLOCKED', note: 'too early' });
    expect(trades([fill({ state: 'IGNORED' })])[0].status).toBe('IGNORED');
  });

  it('orders a same-day sale after the purchase that supplies it', () => {
    const out = trades([
      fill({ side: 'SELL', quantity: 100, time: '09:30:00' }),
      fill({ side: 'BUY', quantity: 50, time: '10:00:00' }),
      fill({ side: 'SELL', quantity: 50, time: '11:00:00' }),
    ]);
    expect(out.sort(bookingOrder).map((t) => t.side)).toEqual(['BUY', 'SELL']);
  });
});

describe('reconcileHoldings', () => {
  const holding = (over: Partial<BrokerHolding>): BrokerHolding => ({
    symbol: 'INFY',
    isin: 'INE009A01021',
    name: null,
    quantity: 100,
    avgPrice: null,
    price: 1500,
    pledged: 0,
    isFund: false,
    ...over,
  });
  const book = (over: Partial<BookSide> = {}): BookSide => ({
    positions: [{ ticker: 'INFY.NS', company: 'Infosys', isin: 'INE009A01021', quantity: 100, closingPrice: 1500 }],
    symbolByIsin: {},
    quotes: {},
    ...over,
  });

  it('matches by ISIN', () => {
    const r = reconcileHoldings('2026-12-03', EVENING, book(), [holding({})], []);
    expect(r).toMatchObject({ matched: 1, mismatched: 0, unexplained: 0, ggcValue: 150000, zerodhaValue: 150000 });
  });

  it('names a gap that the waiting trades close, and one they do not', () => {
    const waiting = trades([fill({ quantity: 20 })]);
    const explained = reconcileHoldings('2026-12-03', EVENING, book(), [holding({ quantity: 120 })], waiting);
    expect(explained.rows[0]).toMatchObject({ status: 'QUANTITY', diff: 20, value: 30000, explainedByTrades: true });
    expect(explained.unexplained).toBe(0);
    expect(reconcileHoldings('2026-12-03', EVENING, book(), [holding({ quantity: 130 })], waiting).unexplained).toBe(1);
  });

  it("leaves the open day's trades out of the explanation", () => {
    const today = trades([fill({ day: '2026-12-04', quantity: 20 })]);
    const r = reconcileHoldings('2026-12-03', EVENING, book(), [holding({})], today);
    expect(r.mismatched).toBe(0);
  });

  it('reports positions only one side has, but not funds held with the fund house', () => {
    const r = reconcileHoldings(
      '2026-12-03',
      EVENING,
      book({
        positions: [
          { ticker: 'TCS.NS', company: 'TCS', isin: 'INE467B01029', quantity: 5, closingPrice: 3000 },
          { ticker: 'INF205K01NT8', company: 'A Fund', isin: 'INF205K01NT8', quantity: 10, closingPrice: 80 },
        ],
        symbolByIsin: { INE009A01021: 'INFY.NS' },
        quotes: { 'INFY.NS': { price: 1600, company: 'Infosys' } },
      }),
      [holding({})],
      [],
    );
    expect(r.fundsElsewhere).toBe(1);
    expect(r.rows.map((x) => [x.symbol, x.status, x.value])).toEqual([
      ['INFY.NS', 'ONLY_ZERODHA', 160000],
      ['TCS.NS', 'ONLY_GGC', -15000],
    ]);
  });
});
