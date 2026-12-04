import { gunzipSync, gzipSync } from 'zlib';
import type { EodRow } from './eod-files';

/**
 * How a session is packed into `daily_market_eod.rows`: gzipped JSON, one array
 * per column. By column because like values sit together, which compresses a
 * fifth smaller than row by row.
 */
const COLUMNS = [
  'isin',
  'symbol',
  'companyName',
  'exchange',
  'series',
  'open',
  'high',
  'low',
  'close',
  'volume',
  'turnoverInr',
  'deliveryPct',
  'bseSymbol',
] as const satisfies ReadonlyArray<keyof EodRow>;

export function packRows(rows: EodRow[]): Buffer {
  const table: Record<string, unknown[]> = {};
  for (const c of COLUMNS) {
    // Turnover to the rupee: the paise are noise and would not compress.
    table[c] = rows.map((r) => (c === 'turnoverInr' ? Math.round(r.turnoverInr) : r[c]));
  }
  return packJson(table);
}

export function unpackRows(packed: Uint8Array): EodRow[] {
  const table = unpackJson<Record<string, unknown[]>>(packed);
  return table.isin.map((_, i) => {
    const row: Record<string, unknown> = {};
    for (const c of COLUMNS) row[c] = table[c][i];
    return row as unknown as EodRow;
  });
}

export const packJson = (value: unknown): Buffer => gzipSync(JSON.stringify(value), { level: 9 });
export const unpackJson = <T>(packed: Uint8Array): T => JSON.parse(gunzipSync(packed).toString('utf8')) as T;
