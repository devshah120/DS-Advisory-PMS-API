/** The free data sources: what is asked, what is counted, and how each answer is read. */
import { AlphaVantageAdapter } from './alpha-vantage.adapter';
import { ApiClient } from './api-client';
import { CorporateActionSyncService } from './corporate-action-sync.service';
import { EodhdAdapter, eodhdDividends, eodhdSplits, eodhdUrl, toEodhd } from './eodhd.adapter';
import { MassiveAdapter, massiveSplits } from './massive.adapter';
import { ApiProvider, QuotaService, usageDay } from './quota.service';
import { filingsSince } from './sec-edgar.adapter';
import { SyncConfig } from './sync-config';

const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);

/** api_quota_usage, with the two conditions the service relies on: one row per id, and a capped increment. */
function usageTable() {
  const rows = new Map<string, any>();
  return {
    rows,
    apiQuotaUsage: {
      upsert: async ({ where, create }: any) => rows.get(where.id) ?? (rows.set(where.id, { callsUsed: 0, ...create }), rows.get(where.id)),
      updateMany: async ({ where, data }: any) => {
        const row = rows.get(where.id);
        if (!row || (where.callsUsed && !(row.callsUsed < where.callsUsed.lt))) return { count: 0 };
        const { callsUsed, ...rest } = data;
        Object.assign(row, rest, { callsUsed: typeof callsUsed === 'number' ? callsUsed : row.callsUsed + (callsUsed?.increment ?? 0) });
        return { count: 1 };
      },
      update: async ({ where, data }: any) => Object.assign(rows.get(where.id), data),
      findUnique: async ({ where }: any) => rows.get(where.id) ?? null,
      findFirst: async ({ where }: any) => [...rows.values()].find((r) => r.provider === where.provider && r.callsUsed > 0) ?? null,
    },
  };
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

/** The real client with the network and the clock replaced. */
class TestClient extends ApiClient {
  urls: string[] = [];
  waits: number[] = [];
  clock = 1_000_000;
  constructor(quota: QuotaService, private reply: (url: string, call: number) => Reply) {
    super(quota);
  }
  protected fetch(url: string): Promise<Response> {
    this.urls.push(url);
    const { status, body, headers } = this.reply(url, this.urls.length);
    return Promise.resolve(new Response(JSON.stringify(body ?? {}), { status, headers }));
  }
  protected sleep(ms: number): Promise<void> {
    this.waits.push(ms);
    this.clock += ms;
    return Promise.resolve();
  }
  protected now(): number {
    return this.clock;
  }
}

const config = (over: Partial<SyncConfig> = {}) =>
  ({ massiveKey: 'MKEY', eodhdKey: 'EKEY', alphaVantageKey: 'AKEY', secUserAgent: 'Test test@example.com', enabled: true, massivePerMinute: 4, eodhdDailyCap: 18, alphaVantageDailyCap: 20, ...over }) as SyncConfig;

function setup(reply: (url: string, call: number) => Reply, over: Partial<SyncConfig> = {}) {
  const table = usageTable();
  const quota = new QuotaService(table as never);
  const api = new TestClient(quota, reply);
  return { table, quota, api, config: config(over), used: (p: ApiProvider) => table.rows.get(`${p}:${usageDay()}`)?.callsUsed ?? 0 };
}

beforeAll(() => jest.spyOn(require('@nestjs/common').Logger.prototype, 'warn').mockImplementation(() => undefined));

describe('Massive', () => {
  it('always asks for dividends newest ex-date first', async () => {
    const { api, config } = setup(() => ({ status: 200, body: { results: [] } }));
    await new MassiveAdapter(api, config).dividends(['AAPL', 'BRK-B'], day('2026-07-01'));
    const url = new URL(api.urls[0]);
    expect(url.searchParams.get('sort')).toBe('ex_dividend_date.desc');
    expect(url.searchParams.get('ticker.any_of')).toBe('AAPL,BRK.B');
    expect(url.searchParams.get('ex_dividend_date.gte')).toBe('2026-07-01');
  });

  it('reads forward splits, reverse splits and stock dividends, for held tickers only', () => {
    const held = new Map([['APH', 'APH'], ['XYZ', 'XYZ'], ['BRK.B', 'BRK-B']]);
    const rows = [
      { id: '1', ticker: 'APH', execution_date: '2026-09-03', split_from: 1, split_to: 2, adjustment_type: 'forward_split' },
      { id: '2', ticker: 'XYZ', execution_date: '2026-09-04', split_from: 10, split_to: 1, adjustment_type: 'reverse_split' },
      { id: '3', ticker: 'BRK.B', execution_date: '2026-09-05', split_from: 100, split_to: 105, adjustment_type: 'stock_dividend' },
      { id: '4', ticker: 'NOTHELD', execution_date: '2026-09-05', split_from: 1, split_to: 2 },
    ];
    expect(massiveSplits(rows, held).map((a) => [a.symbol, a.actionType, a.oldRatio, a.newRatio])).toEqual([
      ['APH', 'STOCK_SPLIT', 1, 2],
      ['XYZ', 'REVERSE_SPLIT', 10, 1],
      ['BRK-B', 'STOCK_DIVIDEND', 100, 5],
    ]);
  });

  it('never sends the key to a next page on another host', async () => {
    const { api, config } = setup(() => ({ status: 200, body: { results: [], next_url: 'https://elsewhere.example/page2' } }));
    await new MassiveAdapter(api, config).splits(['APH', 'IBM'], day('2026-07-01'));
    expect(api.urls).toHaveLength(1);
  });

  it('keeps to its calls per minute', async () => {
    const { api, config } = setup(() => ({ status: 200, body: { results: [] } }));
    const massive = new MassiveAdapter(api, config);
    await massive.splits(['A', 'B'], day('2026-07-01'));
    await massive.splits(['A', 'B'], day('2026-07-01'));
    expect(api.waits).toEqual([15_000]);
  });
});

describe('EODHD', () => {
  it('asks for json in lower case', () => {
    const url = eodhdUrl('splits', 'AIR.PA', day('2026-07-01'), 'T');
    expect(url).toContain('fmt=json');
    expect(url).not.toMatch(/JSON/);
  });

  it('spells symbols its own way', () => {
    expect(['RELIANCE.NS', 'REMUS-SM.NS', 'TCS.BO', 'AAPL', 'VOD.L', 'AIR.PA'].map(toEodhd)).toEqual(['RELIANCE.NSE', 'REMUS.NSE', 'TCS.BSE', 'AAPL.US', 'VOD.LSE', 'AIR.PA']);
  });

  it('reads what was paid, not the figure restated for later splits', () => {
    expect(eodhdSplits('AIR.PA', [{ date: '2026-08-01', split: '3.000000/1.000000' }])[0]).toMatchObject({ actionType: 'STOCK_SPLIT', oldRatio: 1, newRatio: 3 });
    expect(eodhdDividends('AIR.PA', [{ date: '2026-08-10', value: 0.5, unadjustedValue: 1.5, currency: 'EUR', paymentDate: '2026-08-20' }])[0]).toMatchObject({ cashAmount: 1.5, currency: 'EUR' });
  });

  it('sends nothing once the daily cap is reached', async () => {
    const { api, config, used } = setup(() => ({ status: 200, body: [] }));
    const eodhd = new EodhdAdapter(api, config);
    const results = [];
    for (let i = 0; i < 12; i++) results.push(await eodhd.fetch(`S${i}.PA`, day('2026-07-01')));
    expect(api.urls).toHaveLength(18);
    expect(used('eodhd')).toBe(18);
    expect(results[8].outOfCalls).toBeFalsy();
    expect(results[9].outOfCalls).toBe(true);
  });

  it('does not ask again for 30 days about a symbol it does not list', async () => {
    const { api, config, quota, table } = setup((url) => ({ status: url.includes('NOPE') ? 404 : 200, body: [] }));
    const states = new Map<string, any>();
    const prisma = {
      ...table,
      holding: { findMany: async () => [{ ticker: 'NOPE.PA' }, { ticker: 'AIR.PA' }] },
      corporateActionSyncState: {
        findMany: async () => [...states.values()],
        upsert: async ({ where, create, update }: any) => states.set(where.symbol, { ...(states.get(where.symbol) ?? create), ...update }),
      },
    };
    const off = { configured: false };
    const sync = new CorporateActionSyncService(prisma as never, { ingestAll: async () => ({ created: 0 }) } as never, off as never, new EodhdAdapter(api, config), off as never, off as never, quota, config);
    const asked = (what: string) => api.urls.filter((u) => u.includes(what)).length;

    await sync.run('GLOBAL', { wait: true });
    expect(asked('NOPE')).toBe(1); // splits only: the 404 ends it there
    await sync.run('GLOBAL', { wait: true });
    expect(asked('NOPE')).toBe(1);
    expect(asked('AIR.PA')).toBe(4);

    states.get('NOPE.PA').eodhdNotFoundAt = new Date(Date.now() - 31 * 86_400_000);
    await sync.run('GLOBAL', { wait: true });
    expect(asked('NOPE')).toBe(2);
  });
});

describe('Alpha Vantage', () => {
  it('treats a limit notice in a 200 answer as a refusal, and stops for the day', async () => {
    const { api, config, quota, used } = setup(() => ({ status: 200, body: { Information: 'Your API key AKEY has reached the rate limit of 25 requests per day' } }));
    const result = await new AlphaVantageAdapter(api, quota, config).fetch('IBM', 'SPLITS');
    expect(result.actions).toEqual([]);
    expect(result.problem).toBeTruthy();
    expect(result.problem).not.toContain('AKEY');
    expect(used('alphavantage')).toBe(20);
    await new AlphaVantageAdapter(api, quota, config).fetch('IBM', 'DIVIDENDS');
    expect(api.urls).toHaveLength(1);
  });
});

describe('SEC filings', () => {
  it('reads the column arrays and keeps only new filings of the wanted forms', () => {
    const recent = {
      accessionNumber: ['0000820313-26-000050', '0000820313-26-000049', '0000820313-26-000001'],
      form: ['8-K', '10-Q', '8-K'],
      filingDate: ['2026-09-03', '2026-08-01', '2026-01-05'],
      reportDate: ['2026-09-02', '', ''],
      items: ['5.03,9.01', '', '2.01'],
      primaryDocument: ['aph-8k.htm', 'q.htm', 'old.htm'],
      primaryDocDescription: ['8-K', '10-Q', '8-K'],
    };
    const found = filingsSince('0000820313', recent as never, day('2026-08-15'));
    expect(found.map((f) => f.id)).toEqual(['0000820313-26-000050']);
    expect(found[0].url).toBe('https://www.sec.gov/Archives/edgar/data/820313/000082031326000050/aph-8k.htm');
    expect(found[0].items).toEqual(['5.03', '9.01']);
  });
});

describe('the shared client', () => {
  const request = { provider: 'massive' as const, url: 'https://api.massive.com/x?apiKey=SECRET', cap: null as number | null, spacingMs: 0 };

  it('waits longer each time on 429 and 5xx, and counts every attempt', async () => {
    const { api, used } = setup((_u, call) => ({ status: call === 1 ? 429 : call === 2 ? 503 : 200, body: { ok: 1 } }));
    expect(await api.getJson(request)).toMatchObject({ ok: true, body: { ok: 1 } });
    expect(api.waits).toEqual([2_000, 4_000]);
    expect(used('massive')).toBe(3);
  });

  it('gives up without retrying a refused key, and never shows it', async () => {
    const { api, table } = setup(() => ({ status: 401 }));
    const result = await api.getJson(request);
    expect(result).toMatchObject({ ok: false, reason: 'failed' });
    expect(api.urls).toHaveLength(1);
    expect(JSON.stringify([...table.rows.values(), result])).not.toContain('SECRET');
  });
});

it('a source with no key is skipped, and the run still finishes', async () => {
  const { api, quota, table } = setup(() => ({ status: 200 }));
  const none = config({ massiveKey: undefined, eodhdKey: undefined, alphaVantageKey: undefined, secUserAgent: undefined });
  const prisma = { ...table, holding: { findMany: async () => [{ ticker: 'AAPL' }] }, corporateActionSyncState: { findMany: async (): Promise<unknown[]> => [] } };
  const sync = new CorporateActionSyncService(prisma as never, {} as never, new MassiveAdapter(api, none), new EodhdAdapter(api, none), new AlphaVantageAdapter(api, quota, none), { configured: false } as never, quota, none);
  const job = await sync.run('ALL', { wait: true });
  expect(job.outcomes.map((o) => [o.source, o.note])).toEqual([
    ['massive', 'No API key'],
    ['sec_edgar', 'No contact address set for SEC'],
    ['eodhd', 'No API key'],
    ['alphavantage', 'No API key'],
  ]);
  expect(api.urls).toEqual([]);
});
