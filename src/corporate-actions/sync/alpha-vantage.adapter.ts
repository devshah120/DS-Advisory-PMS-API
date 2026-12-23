/**
 * Alpha Vantage: a second opinion on a US split or dividend already on file.
 * It never creates an action. The free plan gives 25 calls a day, and says
 * "limit reached" in a normal 200 response.
 */
import { Injectable } from '@nestjs/common';
import type { NormalizedCorporateAction } from '../corporate-action.types';
import { ApiClient } from './api-client';
import { combineDividends, isoDate, positive } from './cash-dividends';
import type { SourceResult } from './massive.adapter';
import { QuotaService } from './quota.service';
import { SyncConfig } from './sync-config';

type Answer = Record<string, unknown>;

/** The message in a 200 response that is not data, or null. */
export function alphaVantageRefusal(body: Answer): string | null {
  const text = body.Note ?? body.Information ?? body['Error Message'];
  return typeof text === 'string' ? text : null;
}

export function alphaVantageSplits(symbol: string, body: Answer): NormalizedCorporateAction[] {
  const rows = Array.isArray(body.data) ? (body.data as Answer[]) : [];
  return rows.flatMap((r) => {
    const date = isoDate(r.effective_date);
    const factor = positive(r.split_factor);
    if (!date || !factor || factor === 1) return [];
    return [
      {
        symbol, market: 'US' as const, actionType: factor < 1 ? ('REVERSE_SPLIT' as const) : ('STOCK_SPLIT' as const), exDate: date, effectiveDate: date,
        oldRatio: 1, newRatio: factor, source: 'alphavantage', tier: 'SECONDARY_API' as const, sourceUrl: null as string | null, sourceReference: `${symbol}:${r.effective_date}`,
      },
    ];
  });
}

export function alphaVantageDividends(symbol: string, body: Answer): NormalizedCorporateAction[] {
  const rows = Array.isArray(body.data) ? (body.data as Answer[]) : [];
  return combineDividends(
    rows.flatMap((r) => {
      const exDate = isoDate(r.ex_dividend_date);
      const amount = positive(r.amount);
      return exDate && amount
        ? [{ symbol, exDate, amount, recordDate: isoDate(r.record_date), paymentDate: isoDate(r.payment_date), declarationDate: isoDate(r.declaration_date), currency: 'USD' }]
        : [];
    }),
    { source: 'alphavantage', tier: 'SECONDARY_API', market: () => 'US' },
  );
}

@Injectable()
export class AlphaVantageAdapter {
  constructor(private api: ApiClient, private quota: QuotaService, private config: SyncConfig) {}

  get configured(): boolean {
    return !!this.config.alphaVantageKey;
  }

  async fetch(symbol: string, kind: 'SPLITS' | 'DIVIDENDS'): Promise<SourceResult> {
    const cap = this.config.alphaVantageDailyCap;
    const query = new URLSearchParams({ function: kind, symbol, apikey: this.config.alphaVantageKey! });
    const result = await this.api.getJson<Answer>({ provider: 'alphavantage', url: `https://www.alphavantage.co/query?${query}`, cap, spacingMs: 1_200 });
    if (!result.ok) return { actions: [], problem: result.message };
    const refusal = alphaVantageRefusal(result.body);
    if (refusal) {
      // The text can quote the key back.
      const limit = /limit|frequency|per day|per second|premium/i.test(refusal);
      if (limit) await this.quota.exhaust('alphavantage', cap, 'Alpha Vantage says the free limit is reached');
      return { actions: [], problem: limit ? "Today's allowance is used" : 'Alpha Vantage did not accept the request' };
    }
    return { actions: kind === 'SPLITS' ? alphaVantageSplits(symbol, result.body) : alphaVantageDividends(symbol, result.body) };
  }
}
