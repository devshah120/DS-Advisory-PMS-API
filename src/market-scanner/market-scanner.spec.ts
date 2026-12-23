import { mergeExchanges, parseDelivery, parseMarketCaps, parsePriceActions, parseUdiff } from './eod-files';
import type { EodRow, PriceAction } from './eod-files';
import { packRows, unpackRows } from './eod-store';
import { MarketScan, MIN_SESSIONS_FOR_EXTREMES } from './scan';
import { MarketScannerService, isCandidate, isinIndex, symbolKey } from './market-scanner.service';

const HEAD =
  'TradDt,BizDt,Sgmt,Src,FinInstrmTp,FinInstrmId,ISIN,TckrSymb,SctySrs,XpryDt,FininstrmActlXpryDt,StrkPric,OptnTp,FinInstrmNm,OpnPric,HghPric,LwPric,ClsPric,LastPric,PrvsClsgPric,UndrlygPric,SttlmPric,OpnIntrst,ChngInOpnIntrst,TtlTradgVol,TtlTrfVal,TtlNbOfTxsExctd,SsnId,NewBrdLotQty,Rmks,Rsvd1,Rsvd2,Rsvd3,Rsvd4';

const line = (src: 'NSE' | 'BSE', isin: string, symbol: string, series: string, close: number, volume = 1000) =>
  `2026-12-03,2026-12-03,CM,${src},STK,1,${isin},${symbol},${series},,,,,${symbol} LTD,${close},${close},${close},${close},${close},${close},,${close},,,${volume},${close * volume},10,F1,1,,,,,`;

const merge = (nse: string[], bse: string[], mto = '') =>
  mergeExchanges(
    parseUdiff([HEAD, ...nse].join('\n')).rows,
    bse.length ? parseUdiff([HEAD, ...bse].join('\n')).rows : [],
    parseDelivery(mto),
  );

describe('exchange files', () => {
  it('keeps NSE over BSE for a shared ISIN, and tags BSE-only shares', () => {
    const rows = merge(
      [line('NSE', 'INE002A01018', 'RELIANCE', 'EQ', 1335.7)],
      [line('BSE', 'INE002A01018', 'RELIANCE', 'A', 1334.85), line('BSE', 'INE301O01023', 'NSDL', 'A', 1100)],
      '20,1,RELIANCE,EQ,1000,600,60.00',
    );
    expect(rows.map((r) => [r.symbol, r.exchange, r.close, r.deliveryPct, r.bseSymbol])).toEqual([
      ['RELIANCE', 'NSE', 1335.7, 60, 'RELIANCE'],
      ['NSDL', 'BSE', 1100, null, 'NSDL'],
    ]);
  });

  it('keeps only EQ, BE, SM and ST, and no rights entitlements or bonds', () => {
    const rows = merge(
      [
        line('NSE', 'INE0RUV01018', 'AIMTRON', 'SM', 1944),
        line('NSE', 'INE294B20019', 'SMLMAH-RE', 'BE', 12),
        line('NSE', 'IN0020200104', 'SGBJUN28', 'GB', 12639),
        line('NSE', 'INE134C01010', 'HMT', 'BZ', 50),
      ],
      [line('BSE', 'INE477A07100', 'CANFIN', 'F', 1000)],
    );
    expect(rows.map((r) => r.symbol)).toEqual(['AIMTRON']);
  });

  it('does not tag a share BSE-only because NSE trades it in a series the scanner drops', () => {
    const rows = merge(
      [line('NSE', 'INE134C01010', 'HMT', 'BZ', 50), line('NSE', 'INE002A01018', 'RELIANCE', 'EQ', 1335)],
      [line('BSE', 'INE134C01010', 'HMT', 'Z', 50)],
    );
    expect(rows.map((r) => r.symbol)).toEqual(['RELIANCE']);
  });

  it('rejects the home page BSE serves on a closed day', () => {
    expect(() => parseUdiff('<!DOCTYPE html><html lang="en">')).toThrow(/Not a UDiFF/);
  });

  it('reads split and bonus terms in the wordings NSE uses, and ignores preference bonuses', () => {
    const row = (symbol: string, purpose: string) => `EQ,${symbol},X,2026-12-08,,,2026-12-08,,,${purpose}`;
    const actions = parsePriceActions(
      [
        'SERIES,SYMBOL,SECURITY,RECORD_DT,BC_STRT_DT,BC_END_DT,EX_DT,ND_STRT_DT,ND_END_DT,PURPOSE',
        row('A', 'FVSPLT FRM RS 10 TO RS 2'),
        row('B', 'FV SPLT FRM RS10 TO RE 1'),
        row('C', 'BONUS 5:1'),
        row('C', 'BONUS 5:1'),
        row('D', 'SCH AGMT-BONUS NCRPS 4:1'),
        row('E', 'DIV - RS 5 PER SH'),
        row('F', 'DEMERGER'),
        row('G', 'RIGHTS 3:5 @PRM RS 45/-'),
        row('H', 'RGHTS 1:4 @PRM RS 45'),
      ].join('\n'),
    );
    expect(actions.map((a) => [a.symbol, a.kind, a.multiple])).toEqual([
      ['A', 'SHARES', 5],
      ['B', 'SHARES', 10],
      ['C', 'SHARES', 6],
      ['F', 'DEMERGER', 1],
      ['G', 'RIGHTS', 1],
      ['H', 'RIGHTS', 1],
    ]);
  });

  it('reads NSE market caps, and not the total lines under them', () => {
    const caps = parseMarketCaps(
      [
        'Trade Date,Symbol,Series,Security Name,Category,Last Trade Date,Face Value(Rs.),Issue Size,Close Price/Paid up value(Rs.),Market Cap(Rs.)              ',
        '22 DEC 2026,JIOFIN,EQ,JIO FIN SERVICES LTD     ,Listed    ,22 DEC 2026,              10.00,        6603141623,            201.80,  1332381916688.95    ',
        '22 DEC 2026,TOTAL,EQ,TOTAL TRANSPORT SYS LTD  ,Listed    ,22 DEC 2026,              10.00,          16126973,             83.30,     1343538120.65     ',
        '22 DEC 2026,Total     ,  ,                         ,          ,           ,               0.00,                 0,              0.00,503539052575991.75',
      ].join('\n'),
    );
    expect([...caps]).toEqual([['JIOFIN', 1332381916688.95], ['TOTAL', 1343538120.65]]);
    expect(() => parseMarketCaps('<!DOCTYPE html>')).toThrow(/Not an NSE market cap/);
  });

  it('packs and unpacks a session unchanged', () => {
    const rows = merge([line('NSE', 'INE002A01018', 'RELIANCE', 'EQ', 1335)], []);
    expect(unpackRows(packRows(rows))).toEqual(rows);
  });
});

/* ── The scan ───────────────────────────────────────────────────────────── */

const bar = (over: Partial<EodRow> & { close: number }): EodRow => ({
  isin: 'INE002A01018',
  symbol: 'RELIANCE',
  companyName: 'RELIANCE',
  exchange: 'NSE',
  series: 'EQ',
  open: over.close,
  high: over.close,
  low: over.close,
  volume: 100,
  turnoverInr: over.close * 100,
  deliveryPct: 50,
  bseSymbol: 'RELIANCE',
  ...over,
});

const day = (i: number) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10);

function run(sessions: EodRow[][], actions: PriceAction[] = []) {
  const scan = new MarketScan(actions);
  sessions.forEach((rows, i) => scan.addSession(day(i), rows));
  return scan.results();
}

const flat = (n: number, close = 100, over: Partial<EodRow> = {}) =>
  Array.from({ length: n }, () => [bar({ close, ...over })]);

describe('market scan', () => {
  it('flags a high on touching the 52-week high, judged on the intraday high', () => {
    const [r] = run([...flat(25), [bar({ close: 98, high: 100, low: 97 })]]);
    expect(r.isHigh).toBe(true);
    expect(r.pctFromHigh).toBeCloseTo(-2);
    expect(r.isLow).toBe(true);
    expect(r.dayChangePct).toBeCloseTo(-2);
  });

  it('leaves recent listings off the high and low lists', () => {
    const [r] = run(flat(MIN_SESSIONS_FOR_EXTREMES - 1));
    expect([r.isHigh, r.isLow]).toEqual([false, false]);
  });

  it('averages the sessions before today, counting untraded ones as zero', () => {
    const sessions: EodRow[][] = flat(24);
    sessions[22] = [];
    const [r] = run([...sessions, [bar({ close: 100, volume: 400 })]]);
    expect(r.avgVol5).toBeCloseTo(80);
    expect(r.avgVol10).toBeCloseTo(90);
    expect(r.avgVol20).toBeCloseTo(95);
  });

  it('has no average until the share has been listed for the whole lookback', () => {
    const [r] = run(flat(8));
    expect(r.avgVol5).toBe(100);
    expect(r.avgVol10).toBeNull();
  });

  it('carries history across a split that changes the ISIN, restating price and volume', () => {
    const after = bar({ isin: 'INE002A01026', close: 20.2, open: 20, high: 20.4, low: 19.9, volume: 500 });
    const [r, ...rest] = run(
      [...flat(30), [after]],
      [{ symbol: 'RELIANCE', exDate: day(30), kind: 'SHARES', multiple: 5, purpose: 'FVSPLT FRM RS 10 TO RS 2' }],
    );
    expect(rest).toEqual([]);
    expect(r.sessions).toBe(31);
    expect(r.high52).toBeCloseTo(20.4);
    expect(r.low52).toBeCloseTo(19.9);
    expect(r.avgVol10).toBeCloseTo(500);
    expect(r.dayChangePct).toBeCloseTo(1);
    expect(r.adjustment?.label).toBe('FVSPLT FRM RS 10 TO RS 2');
  });

  it('recognises an undeclared BSE split from the price and the new ISIN', () => {
    const bse = { exchange: 'BSE' as const, series: 'X' };
    const [r] = run([...flat(30, 100, bse), [bar({ ...bse, isin: 'INE002A01026', close: 10.4, volume: 1000 })]]);
    expect(r.high52).toBeCloseTo(10.4);
    expect(r.avgVol10).toBeCloseTo(1000);
  });

  it('ignores a declared bonus the price shows did not happen that day', () => {
    const [r] = run(flat(30), [
      { symbol: 'RELIANCE', exDate: day(29), kind: 'SHARES', multiple: 2, purpose: 'BONUS 1:1' },
    ]);
    expect(r.high52).toBe(100);
    expect(r.adjustment).toBeNull();
  });

  it('resets the price, but not the volume, at a demerger and at a deep-discount rights issue', () => {
    for (const kind of ['DEMERGER', 'RIGHTS'] as const) {
      const [r] = run([...flat(30), [bar({ close: 50 })]], [
        { symbol: 'RELIANCE', exDate: day(30), kind, multiple: 1, purpose: kind },
      ]);
      expect(r.high52).toBeCloseTo(50);
      expect(r.avgVol10).toBe(100);
      expect(r.dayChangePct).toBeCloseTo(0);
    }
  });

  it('treats a 20% fall as a fall', () => {
    const [r] = run([...flat(30), [bar({ close: 80 })]]);
    expect(r.high52).toBe(100);
    expect(r.isLow).toBe(true);
    expect(r.adjustment).toBeNull();
  });

  it('does not let a stray BSE print stand in for an NSE share', () => {
    expect(run([...flat(30), [bar({ close: 130, exchange: 'BSE', series: 'A', volume: 1 })]])).toEqual([]);
  });

  it('does not join two companies that have used the same symbol', () => {
    const [r] = run([...flat(30), [bar({ isin: 'INE999Z01011', close: 20 })]]);
    expect(r.sessions).toBe(1);
    expect(r.dayChangePct).toBeNull();
  });
});

/* ── Client and watchlist matching ──────────────────────────────────────── */

describe('holding matching', () => {
  it('matches the app’s tickers to exchange symbols whatever the series tag', () => {
    expect(symbolKey('AIMTRON-SM.NS')).toBe('NSE|AIMTRON');
    expect(symbolKey('BAJAJ-AUTO.NS')).toBe('NSE|BAJAJ-AUTO');
    expect(symbolKey('INDOSMC.BO')).toBe('BSE|INDOSMC');
  });

  it('finds a holding booked on BSE, or under a symbol the share has given up', () => {
    const [row] = run([...flat(30, 100, { symbol: 'OLDNAME' }), [bar({ close: 100, symbol: 'NEWNAME' })]]);
    const index = isinIndex([row]);
    for (const t of ['NEWNAME.NS', 'OLDNAME.NS', 'RELIANCE.BO']) expect(index.get(symbolKey(t))).toBe(row.isin);
  });

  it('sends only rows some filter on the page could show', () => {
    const [quiet] = run([...flat(1, 200), ...flat(1, 170), ...flat(1, 140), ...flat(30, 150)]);
    expect(isCandidate(quiet)).toBe(false);
    expect(isCandidate({ ...quiet, volume: 150 })).toBe(true);
  });

  it('asks the database for the caller’s own clients and watchlist only', async () => {
    const holdingWhere = jest.fn().mockResolvedValue([]);
    const watchWhere = jest.fn().mockResolvedValue([]);
    const [row] = run(flat(30));
    const prisma: any = {
      holding: { findMany: holdingWhere },
      watchlist: { findMany: watchWhere },
    };
    const service = new MarketScannerService(prisma, null, null, null);
    jest.spyOn(service as any, 'latest').mockResolvedValue({
      computedAt: 0,
      asOf: day(29),
      sessions: 30,
      missing: [],
      rows: [row],
      isinOf: isinIndex([row]),
    });
    await service.view({ id: 'manager-1', role: 'PORTFOLIO_MANAGER' });
    expect(holdingWhere.mock.calls[0][0].where.client).toMatchObject({ market: 'INDIA', ownerId: 'manager-1' });
    expect(watchWhere.mock.calls[0][0].where).toMatchObject({ market: 'INDIA', ownerId: 'manager-1' });
  });
});

/* ── Market capitalisation ──────────────────────────────────────────────── */

describe('market caps', () => {
  const [nse] = run(flat(1));
  const [bse] = run(flat(1, 100, { isin: 'INE301O01023', symbol: 'NSDL', exchange: 'BSE', series: 'A' }));
  const [etf] = run(flat(1, 100, { isin: 'INF204KB14I2', symbol: 'NIFTYBEES' }));

  const attach = async (nseCaps: () => Promise<unknown>, bseCaps: () => Promise<unknown>, before: unknown[] = []) => {
    const service = new MarketScannerService(null, { marketCaps: nseCaps } as any, null, { marketCaps: bseCaps } as any);
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    jest.spyOn(service as any, 'latest').mockResolvedValue({ rows: before });
    const rows = await (service as any).withMarketCaps([nse, bse, etf], '2026-12-22');
    return rows.map((r: any) => r.marketCapInr);
  };

  it('takes NSE shares from NSE and BSE-only shares from the quote provider, and gives an ETF none', async () => {
    const caps = await attach(
      async () => new Map([['RELIANCE', 5e12]]),
      async () => ({ 'NSDL.BO': { marketCapInr: 15e10 } }),
    );
    expect(caps).toEqual([5e12, 15e10, null]);
  });

  it('keeps the last scan’s caps when neither source answers', async () => {
    const down = (): Promise<never> => Promise.reject(new Error('HTTP 503'));
    const before = [{ ...nse, marketCapInr: 4e12 }, { ...bse, marketCapInr: 14e10 }];
    expect(await attach(down, down, before)).toEqual([4e12, 14e10, null]);
    expect(await attach(async () => null, down)).toEqual([null, null, null]);
  });
});

/* ── Loading the history ────────────────────────────────────────────────── */

describe('loading the history', () => {
  const load = async (session: (date: string) => Promise<unknown>, stored: any[] = []) => {
    const written: Record<string, any> = {};
    const prisma: any = {
      dailyMarketEod: {
        findMany: jest.fn().mockResolvedValue(stored),
        upsert: jest.fn(async ({ where, create }: any): Promise<void> => void (written[where.id] = create)),
        deleteMany: jest.fn(),
      },
    };
    const asked = jest.fn(session);
    const service = new MarketScannerService(prisma, { session: asked } as any, null, null);
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
    const { sessions, missing } = await (service as any).loadPrices();
    return { sessions, missing, written, asked: asked.mock.calls.map((c) => c[0]) };
  };
  const publishing = (...dates: string[]) => async (d: string): Promise<unknown> =>
    dates.includes(d) ? { rows: [] as EodRow[], hasBse: true, hasDelivery: true } : null;
  const traded = (id: string, hasBse = true) => ({ id, status: 'TRADED', hasBse, hasDelivery: true });

  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-12-04T13:30:00Z') }));
  afterEach(() => jest.useRealTimers());

  it('marks a day closed only once a later session has been published', async () => {
    // 4 Dec has no file yet; 24 Nov was a holiday.
    const { sessions, written } = await load(publishing('2026-12-03', '2026-11-25', '2026-11-23'));
    expect(sessions).toEqual(['2026-11-23', '2026-11-25', '2026-12-03']);
    expect(written['2026-12-04']).toBeUndefined();
    expect(written['2026-11-24'].status).toBe('CLOSED');
  });

  it('asks again only for a recent session still missing its BSE or delivery file', async () => {
    const { asked } = await load(publishing('2026-12-03'), [
      traded('2026-12-04'),
      traded('2026-12-03', false),
      traded('2026-11-10', false),
    ]);
    expect(asked).toContain('2026-12-03');
    expect(asked).not.toContain('2026-12-04');
    expect(asked).not.toContain('2026-11-10');
  });

  it('still uses the stored sessions when the exchange stops answering', async () => {
    const { sessions, missing, asked } = await load(
      (): Promise<never> => Promise.reject(new Error('HTTP 403')),
      [traded('2026-11-20'), traded('2026-11-19')],
    );
    expect(sessions).toEqual(['2026-11-19', '2026-11-20']);
    expect(asked).toHaveLength(3);
    expect(missing).toHaveLength(3);
  });
});
