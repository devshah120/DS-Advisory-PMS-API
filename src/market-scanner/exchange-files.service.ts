import { Injectable } from '@nestjs/common';
import {
  EodRow,
  PriceAction,
  mergeExchanges,
  parseDelivery,
  parseMarketCaps,
  parsePriceActions,
  parseUdiff,
  readZipEntry,
} from './eod-files';

const NSE = 'https://nsearchives.nseindia.com';
const BSE = 'https://www.bseindia.com';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const TIMEOUT_MS = 45_000;

export interface SessionFiles {
  rows: EodRow[];
  hasBse: boolean;
  hasDelivery: boolean;
}

/** Downloads the exchanges' public daily archive files. Dates are YYYY-MM-DD. */
@Injectable()
export class ExchangeFilesService {
  /**
   * One day's merged prices, or null when NSE has published none: a closed day,
   * or one whose file is not out yet. NSE decides, because BSE answers a closed
   * day with 200 and its home page.
   */
  async session(date: string): Promise<SessionFiles | null> {
    const ymd = date.replace(/-/g, '');
    const zip = await this.get(`${NSE}/content/cm/BhavCopy_NSE_CM_0_0_0_${ymd}_F_0000.csv.zip`);
    if (!zip) return null;
    const nse = parseUdiff(readZipEntry(zip, /\.csv$/i));
    if (nse.date !== date) throw new Error(`NSE returned ${nse.date} for ${date}`);

    const [mto, bseCsv] = await Promise.all([
      this.get(`${NSE}/archives/equities/mto/MTO_${dmy(date, 4)}.DAT`),
      this.get(`${BSE}/download/BhavCopy/Equity/BhavCopy_BSE_CM_0_0_0_${ymd}_F_0000.CSV`, `${BSE}/`),
    ]);
    // Delivery and BSE come out a little after NSE's prices, so either may be
    // missing on the first try; the session is stored and completed later.
    const delivery = mto ? parseDelivery(mto.toString('latin1')) : new Map<string, number>();
    let bse: ReturnType<typeof parseUdiff> | null = null;
    if (bseCsv && bseCsv.toString('latin1', 0, 6) === 'TradDt') {
      bse = parseUdiff(bseCsv.toString('utf8'));
      if (bse.date !== date) bse = null;
    }
    return {
      rows: mergeExchanges(nse.rows, bse?.rows ?? [], delivery),
      hasBse: !!bse,
      hasDelivery: delivery.size > 0,
    };
  }

  /** Splits, bonuses, demergers and rights in NSE's report for `date`. Null when there is no report. */
  async priceActions(date: string): Promise<PriceAction[] | null> {
    const zip = await this.get(`${NSE}/archives/equities/bhavcopy/pr/PR${dmy(date, 2)}.zip`);
    return zip ? parsePriceActions(readZipEntry(zip, /(^|\/)bc\d+\.csv$/i)) : null;
  }

  /** NSE symbol → market capitalisation in rupees, from NSE's report for `date`. Null when there is no report. */
  async marketCaps(date: string): Promise<Map<string, number> | null> {
    const zip = await this.get(`${NSE}/archives/equities/bhavcopy/pr/PR${dmy(date, 2)}.zip`);
    return zip ? parseMarketCaps(readZipEntry(zip, /(^|\/)mcap\d+\.csv$/i)) : null;
  }

  /** The file, or null on 404. Retries once, because a year's load is a thousand requests. */
  private async get(url: string, referer?: string): Promise<Buffer | null> {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await fetch(url, {
          headers: { 'User-Agent': UA, Accept: '*/*', ...(referer ? { Referer: referer } : {}) },
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (res.status === 404) return null;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return Buffer.from(await res.arrayBuffer());
      } catch (error) {
        if (attempt === 2) throw new Error(`${new URL(url).hostname}: ${(error as Error).message}`);
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  }
}

/** YYYY-MM-DD → DDMMYYYY or DDMMYY. */
function dmy(date: string, yearDigits: 2 | 4): string {
  const [y, m, d] = date.split('-');
  return `${d}${m}${y.slice(4 - yearDigits)}`;
}
