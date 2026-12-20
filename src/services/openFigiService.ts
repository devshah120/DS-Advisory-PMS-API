import { Injectable, Logger } from '@nestjs/common';
import { IdentifierKind, AssetCategory, InstrumentType, fundInstrumentType, assetCategoryForSector } from '../common/security-master';
import { Sector } from '../common/sectors';
import { classifyFund } from './sectorClassifierService';

/**
 * Bloomberg's OpenFIGI mapping API: what a CUSIP or ISIN actually is.
 *
 * Yahoo knows tickers, not identifiers, so a 401(k) statement or a brokerage
 * file that lists '949764B94' leaves a holding with no name, no sector and no
 * price. OpenFIGI turns the identifier into an issuer name, a market sector
 * (Equity, Corp, Govt, Comdty…) and a security type (Common Stock, ETP, a
 * domestic note), which is enough to file it — and for a listed equity or ETF,
 * a ticker the existing classifier can take from there.
 *
 * Free and keyless at 25 requests a minute, 10 identifiers a request; an
 * OPENFIGI_API_KEY lifts that to 100 a request. Coverage is incomplete — a
 * delisted stock or a collective trust often returns "No identifier found" —
 * which is why the manual edit exists beside it.
 */

const ENDPOINT = 'https://api.openfigi.com/v3/mapping';
const REQUEST_TIMEOUT_MS = 10_000;
const KEYLESS_BATCH = 10;
const KEYED_BATCH = 100;

/** One mapping request, as OpenFIGI takes it. */
export interface FigiJob {
  idType: 'ID_CUSIP' | 'ID_ISIN' | 'TICKER';
  idValue: string;
  exchCode?: string;
}

/** One instrument record in a mapping answer (only the fields used here). */
export interface FigiRecord {
  figi: string;
  name: string | null;
  ticker: string | null;
  exchCode: string | null;
  compositeFIGI?: string | null;
  securityType: string | null;
  securityType2?: string | null;
  marketSector: string | null;
  securityDescription?: string | null;
}

/** What one FIGI answer means for the security master. */
export interface FigiResolution {
  figi: string;
  name: string;
  /** The listed ticker, for an equity or fund — what the sector classifier can be asked about. */
  ticker: string | null;
  marketSector: string;
  securityType: string;
  assetCategory: AssetCategory | null;
  instrumentType: InstrumentType | null;
  /** Null when FIGI alone cannot place it (a common stock: Yahoo decides from `ticker`). */
  sector: Sector | null;
  industry: string | null;
}

export function jobFor(symbol: string, kind: IdentifierKind | null): FigiJob {
  if (kind === 'CUSIP') return { idType: 'ID_CUSIP', idValue: symbol };
  if (kind === 'ISIN') return { idType: 'ID_ISIN', idValue: symbol };
  // A plain US ticker Yahoo could not resolve: ask on the US composite.
  return { idType: 'TICKER', idValue: symbol, exchCode: 'US' };
}

/**
 * The record that speaks for the security. An equity maps to one row per
 * venue; the US composite (exchCode 'US', or a row that is its own composite)
 * is the canonical one. A bond has a single row.
 */
export function pickRecord(records: FigiRecord[]): FigiRecord | null {
  if (!records.length) return null;
  return (
    records.find((r) => r.exchCode === 'US') ??
    records.find((r) => r.compositeFIGI && r.compositeFIGI === r.figi) ??
    records[0]
  );
}

/** Words kept upper-case when a SHOUTED issuer name is title-cased. */
const KEEP_UPPER = new Set([
  'NA', 'N.A.', 'USA', 'US', 'LLC', 'LP', 'PLC', 'ETF', 'ETN', 'ADR', 'NV', 'SA', 'AG', 'REIT', 'FDIC', 'CD', 'II', 'III', 'IV',
]);

/** 'WELLS FARGO BANK NA' → 'Wells Fargo Bank NA'. Mixed-case names are left as given. */
export function titleCaseName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, ' ');
  if (name !== name.toUpperCase()) return name;
  return name
    .split(' ')
    .map((w) => (KEEP_UPPER.has(w) || /\d/.test(w) ? w : w.charAt(0) + w.slice(1).toLowerCase()))
    .join(' ');
}

/** Debt market sectors: an individual note, bond or deposit. */
const DEBT_SECTORS = new Set(['Corp', 'Govt', 'Muni', 'Mtge']);
/** Fund security types: OpenFIGI calls an ETF an 'ETP'. */
const FUND_TYPES = /\b(ETP|ETF|ETN|Mutual Fund|Open-End Fund|Closed-End Fund|Unit Trust|Fund of Funds)\b/i;

/**
 * 'WFC 5.2 10/23/31' → '5.2% 10/23/31': a note's coupon and maturity, the part
 * of its description that tells two notes of one issuer apart.
 */
function couponAndMaturity(description: string | null | undefined): string | null {
  const m = /^\S+\s+([\d.]+)\s+(\d{1,2}\/\d{1,2}\/\d{2,4})/.exec((description ?? '').trim());
  return m ? `${m[1]}% ${m[2]}` : null;
}

/**
 * What a FIGI record means for the master. Pure: the HTTP call lives on the
 * service, and this is what the spec exercises.
 */
export function interpretRecord(r: FigiRecord): FigiResolution {
  const marketSector = r.marketSector ?? '';
  const securityType = r.securityType ?? r.securityType2 ?? '';
  const issuer = titleCaseName(r.name ?? r.ticker ?? '');
  const base = {
    figi: r.figi,
    marketSector,
    securityType,
    ticker: r.ticker && !/\s/.test(r.ticker) ? r.ticker : null,
  };

  if (DEBT_SECTORS.has(marketSector)) {
    // A deposit or a note: the issuer alone is not the security, so the coupon
    // and maturity go on the name ('Wells Fargo Bank NA 5.2% 10/23/31').
    const terms = couponAndMaturity(r.securityDescription);
    const isDeposit = /\bCD\b|CERT(IFICATE)? OF DEP/i.test(`${securityType} ${r.securityDescription ?? ''}`);
    const kind = marketSector === 'Govt' ? 'Government' : marketSector === 'Muni' ? 'Municipal' : 'Corporate';
    return {
      ...base,
      ticker: null,
      name: terms ? `${issuer} ${terms}` : issuer,
      assetCategory: 'FIXED_INCOME',
      instrumentType: 'Individual Bond / CD',
      sector: 'Bank CD / Bond',
      industry: isDeposit ? 'Certificate of Deposit' : `${kind} Bond`,
    };
  }

  if (marketSector === 'M-Mkt' || marketSector === 'Curncy') {
    return {
      ...base,
      ticker: null,
      name: issuer,
      assetCategory: 'CASH',
      instrumentType: null,
      sector: 'Fixed Income / Debt',
      industry: 'Money Market',
    };
  }

  if (marketSector === 'Comdty') {
    const precious = /\b(GOLD|SILVER|PLATINUM|PALLADIUM)\b/i.test(issuer);
    return {
      ...base,
      name: issuer,
      assetCategory: 'COMMODITIES',
      instrumentType: null,
      sector: precious ? 'Precious Metals' : null,
      industry: precious ? 'Precious Metals' : null,
    };
  }

  if (FUND_TYPES.test(`${securityType} ${r.securityType2 ?? ''}`)) {
    // The same fund rules the classifier applies (gold → Precious Metals,
    // treasury → Fixed Income / Debt), fed the FIGI ticker and name.
    const fund = classifyFund({ symbol: base.ticker ?? '', name: issuer });
    const sector = fund?.sector ?? null;
    return {
      ...base,
      name: issuer,
      assetCategory: assetCategoryForSector(sector) ?? 'EQUITY',
      instrumentType: fundInstrumentType(sector),
      sector,
      industry: fund?.industry ?? null,
    };
  }

  // Common stock, ADR, REIT, preferred: an equity whose sector Yahoo can give
  // from the ticker. FIGI has no sector of its own to offer.
  return { ...base, name: issuer, assetCategory: 'EQUITY', instrumentType: null, sector: null, industry: null };
}

@Injectable()
export class OpenFigiService {
  private readonly logger = new Logger(OpenFigiService.name);
  private readonly apiKey = process.env.OPENFIGI_API_KEY?.trim() || null;

  /**
   * Map each job; the result holds an entry only for jobs OpenFIGI answered.
   * Batched to the request limit. A 429 or network failure stops the run and
   * returns what was answered so far — the caller retries the rest later.
   */
  async map(jobs: FigiJob[]): Promise<Map<string, FigiResolution>> {
    const out = new Map<string, FigiResolution>();
    const size = this.apiKey ? KEYED_BATCH : KEYLESS_BATCH;

    for (let i = 0; i < jobs.length; i += size) {
      const batch = jobs.slice(i, i + size);
      const answers = await this.post(batch);
      if (!answers) break;
      batch.forEach((job, k) => {
        const record = pickRecord(answers[k]?.data ?? []);
        if (record) out.set(job.idValue, interpretRecord(record));
      });
    }
    return out;
  }

  private async post(batch: FigiJob[]): Promise<Array<{ data?: FigiRecord[]; warning?: string; error?: string }> | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { 'X-OPENFIGI-APIKEY': this.apiKey } : {}),
        },
        body: JSON.stringify(batch),
        signal: controller.signal,
      });
      if (res.status === 429) {
        this.logger.warn('OpenFIGI rate limit reached; remaining identifiers will be retried later');
        return null;
      }
      if (!res.ok) {
        this.logger.warn(`OpenFIGI mapping failed: HTTP ${res.status}`);
        return null;
      }
      const body = await res.json();
      return Array.isArray(body) ? body : null;
    } catch (error) {
      this.logger.warn(`OpenFIGI unreachable: ${(error as Error).message}`);
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
