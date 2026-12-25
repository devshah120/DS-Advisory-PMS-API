import { MacroSnapshotService } from './macro-snapshot.service';
import { HistoricalPriceService } from '../../historical-price/historical-price.service';
import { ConfigService } from '../../config/config.service';

const FROM = new Date('2026-06-30T00:00:00.000Z');
const TO = new Date('2026-09-30T00:00:00.000Z');

const CLOSES: Record<string, [number, number]> = {
  '^GSPC': [7_000, 7_140],
  '^NSEI': [25_000, 25_500],
  '^TNX': [5.29, 5.03],
  'CL=F': [92.87, 80.93],
  'GC=F': [4_202, 3_647],
  'USDINR=X': [95.93, 92.85],
};

function build(opts: { stale?: string; missing?: string; throws?: string; fredKey?: string } = {}) {
  const resolveClose = jest.fn(async (symbol: string, date: Date) => {
    if (symbol === opts.throws) throw new Error('offline');
    if (symbol === opts.missing) return null;
    const [start, end] = CLOSES[symbol];
    const status = symbol === opts.stale && +date === +TO ? 'stale' : 'exact';
    return { price: +date === +FROM ? start : end, priceDate: date.toISOString().slice(0, 10), status };
  });
  const service = new MacroSnapshotService(
    { resolveClose } as unknown as HistoricalPriceService,
    { get: () => opts.fredKey } as unknown as ConfigService,
  );
  return { service, resolveClose };
}

describe('MacroSnapshotService', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it('measures each indicator between the two closes, on the market\'s own index', async () => {
    const us = await build().service.snapshot('US', FROM, TO);
    expect(us.moves.map((m) => m.code)).toEqual(['BENCHMARK', 'US10Y', 'WTI', 'GOLD', 'USDINR']);
    expect(us.moves[0]).toMatchObject({ label: 'S&P 500', start: 7_000, end: 7_140, startDate: '2026-06-30' });
    const india = await build().service.snapshot('INDIA', FROM, TO);
    expect(india.moves[0]).toMatchObject({ label: 'Nifty 50', start: 25_000 });
    expect(india.missing).toContain('RBI repo rate');
  });

  it.each([
    ['cannot be verified', { stale: 'CL=F' }],
    ['is not there', { missing: 'CL=F' }],
    ['cannot be fetched', { throws: 'CL=F' }],
  ])('lists a close that %s as missing instead of using it', async (_why, opts) => {
    const s = await build(opts).service.snapshot('US', FROM, TO);
    expect(s.moves.map((m) => m.code)).not.toContain('WTI');
    expect(s.missing).toContain('WTI crude oil');
  });

  it('asks the feeds once for the same period', async () => {
    const { service, resolveClose } = build();
    await Promise.all([service.snapshot('US', FROM, TO), service.snapshot('US', FROM, TO)]);
    await service.snapshot('US', FROM, TO);
    expect(resolveClose).toHaveBeenCalledTimes(10);
  });

  it('reads the federal funds rate only with a key, and does without it when FRED fails', async () => {
    const fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        observations: [
          { date: '2026-06-29', value: '4.33' },
          { date: '2026-06-30', value: '.' },
          { date: '2026-09-29', value: '4.08' },
        ],
      }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;

    expect((await build().service.snapshot('US', FROM, TO)).missing).toContain('Federal funds rate');
    expect(fetchMock).not.toHaveBeenCalled();

    const read = await build({ fredKey: 'k' }).service.snapshot('US', FROM, TO);
    expect(read.moves.find((m) => m.code === 'FED_FUNDS')).toMatchObject({ start: 4.33, end: 4.08, startDate: '2026-06-29' });

    fetchMock.mockRejectedValue(new Error('offline'));
    expect((await build({ fredKey: 'k' }).service.snapshot('US', FROM, TO)).missing).toContain('Federal funds rate');
  });
});
