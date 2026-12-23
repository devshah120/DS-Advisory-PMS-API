/**
 * Massive (formerly Polygon): US splits, dividends and ticker changes.
 *
 * The free plan allows five calls a minute and two years of history. Splits
 * are read for the whole market in one call and filtered to what is held;
 * dividends are asked for in groups of tickers.
 */
import { Injectable } from '@nestjs/common';
import type { NormalizedCorporateAction } from '../corporate-action.types';
import { ratioFromMarketConvention } from '../providers/corporate-action-provider.interface';
import { ApiClient, ApiResult } from './api-client';
import { combineDividends, DistributionType, DividendReport, isoDate, positive } from './cash-dividends';
import { SyncConfig } from './sync-config';

const BASE = 'https://api.massive.com';
const TICKERS_PER_CALL = 50;
const MAX_PAGES = 10;
/** One share in three classes of ticker is written BRK.B there and BRK-B here. */
const toMassive = (symbol: string) => symbol.replace(/-/g, '.');

interface Page<T> { results?: T[]; next_url?: string }
interface Split { id?: string; ticker?: string; execution_date?: string; adjustment_type?: string; split_from?: number; split_to?: number }
interface Dividend {
  id?: string; ticker?: string; ex_dividend_date?: string; record_date?: string; pay_date?: string; declaration_date?: string;
  cash_amount?: number; currency?: string; frequency?: number; distribution_type?: string;
}

export interface SourceResult {
  actions: NormalizedCorporateAction[];
  /** Set when the source stopped before finishing. */
  problem?: string;
}

/** Splits, reverse splits and stock dividends, for the held symbols only. */
export function massiveSplits(rows: readonly Split[], held: ReadonlyMap<string, string>): NormalizedCorporateAction[] {
  return rows.flatMap((r) => {
    const symbol = held.get(r.ticker ?? '');
    const date = isoDate(r.execution_date);
    const [from, to] = [positive(r.split_from), positive(r.split_to)];
    if (!symbol || !date || !from || !to || from === to) return [];
    // A stock dividend is reported as 100 shares becoming 105. It is stored as
    // the shares received for those held: 5 for 100.
    const isStockDividend = r.adjustment_type === 'stock_dividend' && to > from;
    const ratio = isStockDividend ? { oldRatio: from, newRatio: Number((to - from).toFixed(10)) } : ratioFromMarketConvention(to, from);
    return [
      {
        symbol, market: 'US' as const,
        actionType: isStockDividend ? ('STOCK_DIVIDEND' as const) : to < from ? ('REVERSE_SPLIT' as const) : ('STOCK_SPLIT' as const),
        exDate: date, effectiveDate: date, ...ratio,
        source: 'massive', tier: 'PRIMARY_API' as const, sourceUrl: null as string | null, sourceReference: r.id ?? null,
      },
    ];
  });
}

export function massiveDividends(rows: readonly Dividend[], held: ReadonlyMap<string, string>): NormalizedCorporateAction[] {
  const kinds: DistributionType[] = ['recurring', 'special', 'supplemental', 'irregular'];
  const reports = rows.flatMap((r): DividendReport[] => {
    const symbol = held.get(r.ticker ?? '');
    const exDate = isoDate(r.ex_dividend_date);
    const amount = positive(r.cash_amount);
    if (!symbol || !exDate || !amount) return [];
    return [
      {
        symbol, exDate, amount, recordDate: isoDate(r.record_date), paymentDate: isoDate(r.pay_date), declarationDate: isoDate(r.declaration_date),
        currency: r.currency?.toUpperCase() ?? 'USD', frequency: r.frequency ?? null, reference: r.id ?? null,
        distributionType: kinds.find((k) => k === r.distribution_type) ?? 'unknown',
      },
    ];
  });
  return combineDividends(reports, { source: 'massive', tier: 'PRIMARY_API', market: () => 'US' });
}

@Injectable()
export class MassiveAdapter {
  constructor(private api: ApiClient, private config: SyncConfig) {}

  get configured(): boolean {
    return !!this.config.massiveKey;
  }

  /** Splits on or after `from`: the whole market in one call, or one ticker's own. */
  async splits(symbols: readonly string[], from: Date): Promise<SourceResult> {
    const { rows, problem } = await this.pages<Split>('/stocks/v1/splits', {
      ...(symbols.length === 1 ? { ticker: toMassive(symbols[0]) } : {}),
      'execution_date.gte': from.toISOString().slice(0, 10),
      sort: 'execution_date.desc',
      limit: '1000',
    });
    return { actions: massiveSplits(rows, byTicker(symbols)), problem };
  }

  /** Calls `onDone` with each group of symbols as it is finished, so a run cut short resumes where it stopped. */
  async dividends(symbols: readonly string[], from: Date, onDone?: (symbols: string[]) => Promise<void>): Promise<SourceResult> {
    const actions: NormalizedCorporateAction[] = [];
    for (let i = 0; i < symbols.length; i += TICKERS_PER_CALL) {
      const group = symbols.slice(i, i + TICKERS_PER_CALL);
      const { rows, problem } = await this.pages<Dividend>('/stocks/v1/dividends', {
        ...(group.length === 1 ? { ticker: toMassive(group[0]) } : { 'ticker.any_of': group.map(toMassive).join(',') }),
        'ex_dividend_date.gte': from.toISOString().slice(0, 10),
        // The service defaults to ticker order, which on a long list returns
        // old rows first and cuts off the current ones.
        sort: 'ex_dividend_date.desc',
        limit: '1000',
      });
      actions.push(...massiveDividends(rows, byTicker(group)));
      if (problem) return { actions, problem };
      await onDone?.(group);
    }
    return { actions };
  }

  /** A rename since `from`, when the held ticker is no longer the company's current one. */
  async tickerChange(symbol: string, from: Date): Promise<SourceResult> {
    const result = await this.get<{ results?: { name?: string; events?: Array<{ type?: string; date?: string; ticker_change?: { ticker?: string } }> } }>(
      this.url(`/vX/reference/tickers/${encodeURIComponent(toMassive(symbol))}/events`, { types: 'ticker_change' }),
    );
    if (!result.ok) return result.reason === 'not_found' ? { actions: [] } : { actions: [], problem: result.message };
    const latest = (result.body.results?.events ?? [])
      .filter((e) => e.type === 'ticker_change' && e.ticker_change?.ticker && isoDate(e.date))
      .sort((a, b) => b.date!.localeCompare(a.date!))[0];
    const to = latest?.ticker_change?.ticker?.replace(/\./g, '-').toUpperCase();
    const date = isoDate(latest?.date);
    if (!to || !date || to === symbol || date < from) return { actions: [] };
    return {
      actions: [
        {
          symbol, market: 'US', actionType: 'TICKER_CHANGE', exDate: date, effectiveDate: date, newSymbol: to, newCompany: result.body.results?.name ?? null,
          source: 'massive', tier: 'PRIMARY_API', sourceUrl: null as string | null, sourceReference: `${symbol}:${to}:${latest.date}`,
        },
      ],
    };
  }

  private async pages<T>(path: string, query: Record<string, string>): Promise<{ rows: T[]; problem?: string }> {
    const rows: T[] = [];
    let url: string | null = this.url(path, query);
    for (let page = 0; url && page < MAX_PAGES; page++) {
      const result: ApiResult<Page<T>> = await this.get<Page<T>>(url);
      if (!result.ok) return { rows, problem: result.message };
      rows.push(...(result.body.results ?? []));
      url = this.nextPage(result.body.next_url);
    }
    return { rows };
  }

  /** next_url comes without the key, and the key goes to no host but Massive's. */
  private nextPage(next: string | undefined): string | null {
    if (!next) return null;
    const url = new URL(next, BASE);
    if (url.origin !== BASE) return null;
    url.searchParams.set('apiKey', this.config.massiveKey!);
    return url.toString();
  }

  private url(path: string, query: Record<string, string>): string {
    const url = new URL(path, BASE);
    for (const [k, v] of Object.entries({ ...query, apiKey: this.config.massiveKey! })) url.searchParams.set(k, v);
    return url.toString();
  }

  private get<T>(url: string) {
    return this.api.getJson<T>({ provider: 'massive', url, cap: null, spacingMs: Math.ceil(60_000 / this.config.massivePerMinute) });
  }
}

const byTicker = (symbols: readonly string[]) => new Map(symbols.map((s) => [toMassive(s), s]));
