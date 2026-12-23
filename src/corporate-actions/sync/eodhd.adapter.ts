/**
 * EODHD: splits and dividends for exchanges the US sources do not cover.
 *
 * The free plan gives 20 calls a day, so each security costs two of them and a
 * symbol EODHD does not list is not asked for again for 30 days: a "not found"
 * is billed like any other answer.
 */
import { Injectable } from '@nestjs/common';
import { marketForSymbol } from '../../common/market-scope';
import type { NormalizedCorporateAction } from '../corporate-action.types';
import { ratioFromMarketConvention } from '../providers/corporate-action-provider.interface';
import { ApiClient } from './api-client';
import { combineDividends, isoDate, positive } from './cash-dividends';
import type { SourceResult } from './massive.adapter';
import { SyncConfig } from './sync-config';

const BASE = 'https://eodhd.com/api';
const FREQUENCY: Record<string, number> = { annual: 1, yearly: 1, semiannual: 2, quarterly: 4, monthly: 12, weekly: 52 };

/** Exchange suffixes that differ from the ones holdings are stored under. */
const EXCHANGES: Record<string, string> = { NS: 'NSE', BO: 'BSE', L: 'LSE', DE: 'XETRA', KS: 'KO', AX: 'AU' };

/** 'RELIANCE.NS' is 'RELIANCE.NSE' there, and a bare US ticker takes '.US'. */
export function toEodhd(symbol: string): string {
  const [, code, suffix] = symbol.match(/^(.+)\.([A-Z]+)$/) ?? [];
  if (!suffix) return `${symbol}.US`;
  return `${suffix === 'NS' ? code.replace(/-(SM|ST)$/, '') : code}.${EXCHANGES[suffix] ?? suffix}`;
}

/** 'fmt' and 'json' must be lower case: 'JSON' is answered with a CSV. */
export function eodhdUrl(kind: 'splits' | 'div', eodhdSymbol: string, from: Date, token: string): string {
  const query = new URLSearchParams({ from: from.toISOString().slice(0, 10), api_token: token, fmt: 'json' });
  return `${BASE}/${kind}/${encodeURIComponent(eodhdSymbol)}?${query}`;
}

export function eodhdSplits(symbol: string, rows: unknown): NormalizedCorporateAction[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((r: { date?: string; split?: string }) => {
    const date = isoDate(r.date);
    const [to, from] = String(r.split ?? '').split('/').map(positive);
    if (!date || !to || !from || to === from) return [];
    return [
      {
        symbol, market: marketForSymbol(symbol), actionType: to < from ? ('REVERSE_SPLIT' as const) : ('STOCK_SPLIT' as const),
        exDate: date, effectiveDate: date, ...ratioFromMarketConvention(to, from),
        source: 'eodhd', tier: 'SECONDARY_API' as const, sourceUrl: null as string | null, sourceReference: `${symbol}:${r.date}:${r.split}`,
      },
    ];
  });
}

export function eodhdDividends(symbol: string, rows: unknown): NormalizedCorporateAction[] {
  if (!Array.isArray(rows)) return [];
  return combineDividends(
    rows.flatMap((r: Record<string, unknown>) => {
      const exDate = isoDate(r.date);
      // `value` is restated for later splits; what was paid is unadjustedValue.
      const amount = positive(r.unadjustedValue) ?? positive(r.value);
      if (!exDate || !amount) return [];
      return [
        {
          symbol, exDate, amount, recordDate: isoDate(r.recordDate), paymentDate: isoDate(r.paymentDate), declarationDate: isoDate(r.declarationDate),
          currency: typeof r.currency === 'string' && r.currency ? r.currency.toUpperCase() : null,
          frequency: FREQUENCY[String(r.period ?? '').toLowerCase().replace(/[^a-z]/g, '')] ?? null,
        },
      ];
    }),
    { source: 'eodhd', tier: 'SECONDARY_API', market: marketForSymbol },
  );
}

@Injectable()
export class EodhdAdapter {
  constructor(private api: ApiClient, private config: SyncConfig) {}

  get configured(): boolean {
    return !!this.config.eodhdKey;
  }

  async fetch(symbol: string, from: Date): Promise<SourceResult & { notFound?: boolean; outOfCalls?: boolean }> {
    const listed = toEodhd(symbol);
    const splits = await this.get('splits', listed, from);
    if (!splits.ok) return { actions: [], problem: splits.message, notFound: splits.reason === 'not_found', outOfCalls: splits.reason === 'quota' };
    const dividends = await this.get('div', listed, from);
    const actions = eodhdSplits(symbol, splits.body);
    if (!dividends.ok) return { actions, problem: dividends.message, outOfCalls: dividends.reason === 'quota' };
    return { actions: [...actions, ...eodhdDividends(symbol, dividends.body)] };
  }

  private get(kind: 'splits' | 'div', listed: string, from: Date) {
    return this.api.getJson<unknown>({
      provider: 'eodhd', url: eodhdUrl(kind, listed, from, this.config.eodhdKey!), cap: this.config.eodhdDailyCap, spacingMs: 500,
    });
  }
}
