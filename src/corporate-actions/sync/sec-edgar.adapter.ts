/**
 * SEC EDGAR: filings that often come before a split, spin-off or merger.
 *
 * A filing is a prompt to read, never a booking. Each one is saved as an alert
 * for a person to dismiss or turn into a corporate action.
 */
import { Injectable } from '@nestjs/common';
import { ApiClient } from './api-client';
import { isoDate } from './cash-dividends';
import { SyncConfig } from './sync-config';

const FORMS = new Set(['8-K', '8-K/A', '10-12B', '10-12G', 'S-4', 'DEFM14A', 'POS AM', '25', '15-12B']);
/** 8-K items about the shares themselves, rather than results or directors. */
const SHARE_ITEMS = new Set(['1.01', '2.01', '3.01', '3.03', '5.03', '8.01']);
export const FILING_NOTE = 'Check if filing covers a spin-off, merger, split, or links to Form 8937 cost-basis %.';

/** `filings.recent`: one array per column. */
type Recent = Partial<Record<'accessionNumber' | 'filingDate' | 'reportDate' | 'form' | 'items' | 'primaryDocument' | 'primaryDocDescription', string[]>>;

export interface FoundFiling {
  id: string;
  form: string;
  items: string[];
  filingDate: Date;
  reportDate: Date | null;
  description: string | null;
  url: string;
  note: string;
  relevant: boolean;
}

export function filingUrl(cik: string, accession: string, document: string): string {
  return `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replace(/-/g, '')}/${document}`;
}

export function filingsSince(cik: string, recent: Recent, since: Date): FoundFiling[] {
  return (recent.accessionNumber ?? []).flatMap((id, i) => {
    const form = recent.form?.[i] ?? '';
    const filingDate = isoDate(recent.filingDate?.[i]);
    if (!id || !FORMS.has(form) || !filingDate || filingDate < since) return [];
    const items = (recent.items?.[i] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    return [
      {
        id, form, items, filingDate, reportDate: isoDate(recent.reportDate?.[i]), description: recent.primaryDocDescription?.[i] || null,
        url: filingUrl(cik, id, recent.primaryDocument?.[i] ?? ''), note: FILING_NOTE,
        relevant: !form.startsWith('8-K') || items.some((x) => SHARE_ITEMS.has(x)),
      },
    ];
  });
}

@Injectable()
export class SecEdgarAdapter {
  constructor(private api: ApiClient, private config: SyncConfig) {}

  /** SEC refuses requests that do not say who is asking. */
  get configured(): boolean {
    return !!this.config.secUserAgent;
  }

  /** Ticker → ten-digit CIK, for every company SEC lists. */
  async tickers(): Promise<Map<string, string> | null> {
    const result = await this.get<Record<string, { cik_str: number; ticker: string }>>('https://www.sec.gov/files/company_tickers.json');
    return result.ok ? new Map(Object.values(result.body).map((c) => [c.ticker.toUpperCase(), String(c.cik_str).padStart(10, '0')])) : null;
  }

  async filings(cik: string, since: Date): Promise<{ company: string | null; filings: FoundFiling[]; problem?: string }> {
    const result = await this.get<{ name?: string; filings?: { recent?: Recent } }>(`https://data.sec.gov/submissions/CIK${cik}.json`);
    if (!result.ok) return { company: null, filings: [], problem: result.message };
    return { company: result.body.name ?? null, filings: filingsSince(cik, result.body.filings?.recent ?? {}, since) };
  }

  private get<T>(url: string) {
    return this.api.getJson<T>({
      provider: 'sec_edgar', url, cap: null, spacingMs: 250,
      headers: { 'User-Agent': this.config.secUserAgent!, 'Accept-Encoding': 'gzip, deflate' },
    });
  }
}
