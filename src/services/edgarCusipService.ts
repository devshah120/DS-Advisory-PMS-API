import { Injectable, Logger } from '@nestjs/common';
import { titleCaseName } from './openFigiService';

/**
 * SEC EDGAR as a name source for a US CUSIP that OpenFIGI does not know.
 *
 * Every institutional manager files a quarterly 13F listing its holdings by
 * CUSIP beside the issuer's name, and EDGAR's full-text search indexes those
 * filings. So a CUSIP any fund ever held (a delisted stock included, which is
 * exactly what OpenFIGI tends to miss) can be named by finding a 13F that
 * lists it and reading that row. Found this way: 247918105 → Delta Financial
 * Corp (bankrupt 2007), which OpenFIGI answers "No identifier found".
 *
 * It gives a NAME only: no ticker, sector or price. Bonds, CDs and private
 * funds never appear in a 13F, so they stay with the Edit Security dialog.
 *
 * SEC fair access: the archive answers 403 to a User-Agent without a contact,
 * so the lookup runs only when SEC_USER_AGENT is set ("Firm Name ops@firm.com").
 * At most a few requests per CUSIP, far under the 10-a-second limit.
 */

const SEARCH = 'https://efts.sec.gov/LATEST/search-index';
const ARCHIVE = 'https://www.sec.gov/Archives/edgar/data';
const TIMEOUT_MS = 10_000;
/** 13F documents read per CUSIP: enough for the names to agree, few enough to stay polite. */
const DOCS_PER_CUSIP = 3;
/** How far back the "still listed lately?" search looks. */
const RECENT_YEARS = 3;

export interface EdgarIssuer {
  name: string;
  /** The 13F's title of class, as filed ('COM', 'Common', 'EQUITY', 'CL A'…). */
  titleOfClass: string | null;
  /** The filing the name was read from, for the log. */
  source: string;
  /**
   * The newest 13F seen listing the CUSIP (YYYY-MM-DD). An old date is a
   * warning: CUSIPs of dead issuers get reissued, so a 2015 stock name may not
   * be what holds the number today.
   */
  lastFiled: string | null;
}

/** One search hit: enough to build the document's archive URL. */
export interface EdgarHit {
  cik: string;
  adsh: string;
  file: string;
  fileDate: string | null;
}

/** `{_id: 'adsh:file', _source: {ciks, adsh}}` → the archive URL's parts. */
export function hitsOf(body: unknown): EdgarHit[] {
  const hits = (body as any)?.hits?.hits;
  if (!Array.isArray(hits)) return [];
  const out: EdgarHit[] = [];
  for (const h of hits) {
    const id = String(h?._id ?? '');
    const file = id.includes(':') ? id.slice(id.indexOf(':') + 1) : '';
    const cik = String(h?._source?.ciks?.[0] ?? '').replace(/^0+/, '');
    const adsh = String(h?._source?.adsh ?? '');
    const fileDate = typeof h?._source?.file_date === 'string' ? h._source.file_date : null;
    if (file && cik && adsh) out.push({ cik, adsh, file, fileDate });
  }
  return out;
}

export function archiveUrl(hit: EdgarHit): string {
  return `${ARCHIVE}/${hit.cik}/${hit.adsh.replace(/-/g, '')}/${hit.file}`;
}

const decode = (s: string) =>
  s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;|&#39;/g, "'").trim();

/**
 * The issuer row for `cusip` in a 13F document: the XML information table
 * (2013 on) or the fixed-width text table before it. Null when the CUSIP is
 * only mentioned, not listed.
 */
export function issuerRowFor(doc: string, cusip: string): { name: string; titleOfClass: string | null } | null {
  const target = cusip.toUpperCase();

  // XML: <infoTable><nameOfIssuer/><titleOfClass/><cusip/>…, with or without a namespace prefix.
  const tables = doc.match(/<(?:\w+:)?infoTable\b[\s\S]*?<\/(?:\w+:)?infoTable>/gi) ?? [];
  for (const t of tables) {
    const tag = (name: string) => new RegExp(`<(?:\\w+:)?${name}>([\\s\\S]*?)</(?:\\w+:)?${name}>`, 'i').exec(t)?.[1];
    if ((tag('cusip') ?? '').trim().toUpperCase() !== target) continue;
    const name = decode(tag('nameOfIssuer') ?? '');
    if (name) return { name, titleOfClass: decode(tag('titleOfClass') ?? '') || null };
  }

  // Text: 'DELTA FINANCIAL CORP           Common   247918105   155 …' — the
  // columns before the CUSIP, split on runs of spaces.
  for (const line of doc.split(/\r?\n/)) {
    const at = line.toUpperCase().indexOf(target);
    if (at <= 0) continue;
    const cols = line.slice(0, at).replace(/<[^>]+>/g, ' ').split(/\s{2,}|\t+/).map((c) => c.trim()).filter(Boolean);
    if (cols.length === 0) continue;
    const name = decode(cols[0]);
    if (/[A-Z]{2}/i.test(name)) return { name, titleOfClass: cols[1] ? decode(cols[1]) : null };
  }
  return null;
}

/** Share-class words a filer tacks onto the issuer ('DELTA FINANCIAL CORP COM'). */
const CLASS_SUFFIX = /\s+(COM(MON)?( STK| STOCK| SHS| NEW)?|SHS|CL [A-Z]|ORD|NEW)$/i;

/** 'DELTA FINANCIAL CORP COM' → 'Delta Financial Corp'. */
export function cleanIssuerName(raw: string): string {
  let name = raw.replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 2 && CLASS_SUFFIX.test(name); i++) name = name.replace(CLASS_SUFFIX, '').trim();
  return titleCaseName(name);
}

/** The name most filings agree on; ties go to the first read. */
export function agreedName(names: string[]): string | null {
  const counts = new Map<string, { name: string; n: number }>();
  for (const name of names) {
    const key = name.toUpperCase().replace(/[^A-Z0-9]/g, '');
    const seen = counts.get(key);
    if (seen) seen.n++;
    else counts.set(key, { name, n: 1 });
  }
  let best: { name: string; n: number } | null = null;
  for (const c of counts.values()) if (!best || c.n > best.n) best = c;
  return best?.name ?? null;
}

/** A 13F title of class that is a company's stock, so the line is an equity. */
export function isEquityClass(titleOfClass: string | null): boolean {
  return /^(COM|COMMON|EQUITY|SHS|ORD|CL [A-Z]|COM NEW|COMMON STOCK)\b/i.test((titleOfClass ?? '').trim());
}

@Injectable()
export class EdgarCusipService {
  private readonly logger = new Logger(EdgarCusipService.name);
  private readonly userAgent = process.env.SEC_USER_AGENT?.trim() || null;
  private warned = false;

  get enabled(): boolean {
    return !!this.userAgent;
  }

  /** The issuer EDGAR's 13F filings list under `cusip`, or null (unknown, or EDGAR unreachable). */
  async issuer(cusip: string): Promise<EdgarIssuer | null> {
    if (!this.userAgent) {
      if (!this.warned) {
        this.logger.warn('SEC_USER_AGENT is not set; the EDGAR CUSIP lookup is off (SEC refuses anonymous requests)');
        this.warned = true;
      }
      return null;
    }
    const q = new URLSearchParams({ q: `"${cusip}"`, forms: '13F-HR' });
    const body = await this.getJson(`${SEARCH}?${q}`);
    const all = hitsOf(body);
    if (all.length === 0) return null;
    // The page is ranked by relevance, not date, so its newest filing can be
    // years short of the real last mention; a second, date-bounded search
    // answers "listed in the last few years?" exactly.
    const newest = (hits: EdgarHit[]) => hits.map((h) => h.fileDate).filter((d): d is string => !!d).sort().pop() ?? null;
    const since = new Date(Date.now() - RECENT_YEARS * 365.25 * 86_400_000).toISOString().slice(0, 10);
    const recentQ = new URLSearchParams({ q: `"${cusip}"`, forms: '13F-HR', dateRange: 'custom', startdt: since, enddt: new Date().toISOString().slice(0, 10) });
    const lastFiled = newest(hitsOf(await this.getJson(`${SEARCH}?${recentQ}`))) ?? newest(all);

    const rows: Array<EdgarIssuer> = [];
    for (const hit of all.slice(0, DOCS_PER_CUSIP)) {
      const url = archiveUrl(hit);
      const doc = await this.getText(url);
      const row = doc ? issuerRowFor(doc, cusip) : null;
      if (row) rows.push({ name: cleanIssuerName(row.name), titleOfClass: row.titleOfClass, source: url, lastFiled });
    }
    const name = agreedName(rows.map((r) => r.name));
    return name ? (rows.find((r) => r.name === name) ?? null) : null;
  }

  private async getJson(url: string): Promise<unknown> {
    const text = await this.getText(url, 'application/json');
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  private async getText(url: string, accept = '*/*'): Promise<string | null> {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': this.userAgent as string, Accept: accept },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) {
        this.logger.warn(`EDGAR ${res.status} for ${url}`);
        return null;
      }
      return await res.text();
    } catch (error) {
      this.logger.warn(`EDGAR unreachable (${url}): ${(error as Error).message}`);
      return null;
    }
  }
}
