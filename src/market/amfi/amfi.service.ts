import { Injectable, Logger } from '@nestjs/common';
import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { isMutualFundSymbol } from '../../common/asset-class';
import {
  AmfiScheme,
  SchemeIndexEntry,
  SchemeMatch,
  indexSchemes,
  matchSchemeName,
  nameFacets,
  nameSimilarity,
  parseAmfiDate,
  parseNavAll,
} from './amfi-master';

/** One NAV, as a bar: funds have no splits, so the raw and adjusted close agree. */
export interface NavBar {
  date: string;
  nav: number;
}

interface Master {
  schemes: AmfiScheme[];
  byIsin: Map<string, AmfiScheme>;
  byCode: Map<string, AmfiScheme>;
  index: SchemeIndexEntry[];
  loadedAt: number;
}

const NAV_ALL_URL = 'https://portal.amfiindia.com/spages/NAVAll.txt';
const MFAPI = 'https://api.mfapi.in/mf';
const REQUEST_TIMEOUT_MS = 20_000;

/**
 * The price source for mutual funds. Yahoo carries Indian funds only under
 * opaque Morningstar ids, and not all of them, so funds are priced from the
 * industry's own publication instead:
 *
 *  - AMFI's NAVAll.txt — every plan's latest NAV, ISINs and AMFI code, once a
 *    day. Also the master list a statement's scheme names are resolved against.
 *  - mfapi.in — the full NAV history of one scheme code, which is what valuing
 *    a fund on a past date (the 30-June baseline, a quarter's opening value)
 *    needs.
 *
 * MarketService routes every `INF…` symbol here, so holdings, the valuation
 * replay, PriceBar backfill and the exports price funds through the same calls
 * they price stocks through.
 */
@Injectable()
export class AmfiService {
  private readonly logger = new Logger(AmfiService.name);

  private master: Master | null = null;
  private loading: Promise<Master> | null = null;
  /** NAVs publish once a day, late evening; six hours keeps today's current. */
  private static readonly MASTER_TTL_MS = 6 * 60 * 60 * 1000;
  /**
   * Last good copy on local disk, so an AMFI outage at boot still prices funds
   * from yesterday's file instead of failing every holdings read. It is the
   * public NAV list — no client data — so a temp file is fine.
   */
  private static readonly DISK_CACHE = join(tmpdir(), 'atlas-amfi-navall.txt');

  private readonly historyCache = new Map<string, { value: NavBar[]; expiresAt: number }>();
  private static readonly HISTORY_TTL_MS = 6 * 60 * 60 * 1000;

  async getMaster(): Promise<Master> {
    if (this.master && Date.now() - this.master.loadedAt < AmfiService.MASTER_TTL_MS) {
      return this.master;
    }
    if (!this.loading) {
      this.loading = this.loadMaster().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  private async loadMaster(): Promise<Master> {
    let text: string | null = null;
    try {
      const res = await fetch(NAV_ALL_URL, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
      if (res.ok) text = await res.text();
      else this.logger.warn(`AMFI NAVAll.txt returned ${res.status}`);
    } catch (error) {
      this.logger.warn(`AMFI NAVAll.txt fetch failed: ${(error as Error).message}`);
    }

    let schemes = text ? parseNavAll(text) : [];
    if (schemes.length > 1000) {
      fs.writeFile(AmfiService.DISK_CACHE, text!).catch((): void => undefined);
    } else {
      // Fetch failed or returned something that is not the NAV file: keep what
      // is already in memory, else fall back to the last copy on disk.
      if (this.master) return { ...this.master, loadedAt: Date.now() - AmfiService.MASTER_TTL_MS / 2 };
      try {
        schemes = parseNavAll(await fs.readFile(AmfiService.DISK_CACHE, 'utf8'));
      } catch {
        schemes = [];
      }
    }

    const byIsin = new Map<string, AmfiScheme>();
    const byCode = new Map<string, AmfiScheme>();
    for (const s of schemes) {
      byCode.set(s.schemeCode, s);
      for (const isin of s.isins) {
        // A wound-up plan can linger with an old NAV under an ISIN a live plan
        // now uses; the one with the newer NAV date is the one to price.
        const prior = byIsin.get(isin);
        if (!prior || (s.navDate ?? '') > (prior.navDate ?? '')) byIsin.set(isin, s);
      }
    }

    this.master = { schemes, byIsin, byCode, index: indexSchemes(schemes), loadedAt: Date.now() };
    if (!schemes.length) {
      // Retry soon rather than in six hours.
      this.master.loadedAt = Date.now() - AmfiService.MASTER_TTL_MS + 5 * 60 * 1000;
    }
    return this.master;
  }

  async byIsin(isin: string): Promise<AmfiScheme | null> {
    return (await this.getMaster()).byIsin.get(isin.trim().toUpperCase()) ?? null;
  }

  /**
   * Adds `name`, the scheme's AMFI name, to every row holding a fund: a fund is
   * held under its ISIN, which no reader recognises. Other rows are untouched,
   * and an unreachable AMFI leaves the ISIN rather than failing the report.
   */
  async withFundNames<T extends object>(
    rows: readonly T[],
    symbolOf: (row: T) => string,
  ): Promise<Array<T & { name?: string }>> {
    if (!rows.some((r) => isMutualFundSymbol(symbolOf(r)))) return [...rows];
    const master = await this.getMaster().catch((): null => null);
    return rows.map((r) => {
      const name = isMutualFundSymbol(symbolOf(r)) ? master?.byIsin.get(symbolOf(r))?.name : undefined;
      return name ? { ...r, name } : r;
    });
  }

  async byCode(code: string): Promise<AmfiScheme | null> {
    return (await this.getMaster()).byCode.get(code.trim()) ?? null;
  }

  /** Resolves a scheme name, as printed on a statement, to its AMFI plan. */
  async matchName(name: string): Promise<SchemeMatch | null> {
    return matchSchemeName(name, (await this.getMaster()).index);
  }

  /**
   * Free-text search for the preview's "pick the scheme" box: a looser bar
   * than auto-resolution, ranked, plans with an ISIN only.
   */
  async search(query: string, limit = 12): Promise<AmfiScheme[]> {
    const q = query.trim();
    if (q.length < 2) return [];
    const master = await this.getMaster();

    const upper = q.toUpperCase();
    const exact = master.byIsin.get(upper) ?? master.byCode.get(q);
    if (exact) return [exact];

    const want = nameFacets(q);
    if (!want.core) return [];
    const words = want.core.split(' ');
    const ranked = master.index
      .filter((e) => e.scheme.isins.length > 0)
      .filter((e) => !want.plan || !e.facets.plan || e.facets.plan === want.plan)
      .filter((e) => !want.option || !e.facets.option || e.facets.option === want.option)
      .map((e) => {
        const containsAll = e.cores.some((c) => words.every((w) => c.includes(w)));
        const sim = Math.max(...e.cores.map((c) => nameSimilarity(want.core, c)));
        return { e, score: (containsAll ? 1 : 0) + sim };
      })
      .sort((a, b) => b.score - a.score || (b.e.scheme.navDate ?? '').localeCompare(a.e.scheme.navDate ?? ''));

    // A fund renamed since the statement ("Axis Bluechip", now Axis Large Cap)
    // has no close match. A person is choosing here, so show the nearest names
    // rather than nothing: the fund house alone narrows it to a short list.
    const close = ranked.filter((r) => r.score >= 0.55);
    return (close.length ? close : ranked.filter((r) => r.score >= 0.3))
      .slice(0, limit)
      .map((r) => r.e.scheme);
  }

  /**
   * NAV history of the plan an ISIN belongs to, oldest first, from `fromDate`.
   * Null when the ISIN is unknown or no history could be fetched.
   */
  async history(isin: string, fromDate: string): Promise<NavBar[] | null> {
    const scheme = await this.byIsin(isin);
    if (!scheme) return null;

    let all = this.historyCache.get(scheme.schemeCode);
    if (!all || all.expiresAt < Date.now()) {
      const bars = await this.fetchHistory(scheme.schemeCode);
      if (!bars) return null;
      all = { value: bars, expiresAt: Date.now() + AmfiService.HISTORY_TTL_MS };
      this.historyCache.set(scheme.schemeCode, all);
    }

    let bars = all.value.filter((b) => b.date >= fromDate);
    // mfapi can trail AMFI by a day; the master's NAV is the newer reading.
    if (scheme.nav != null && scheme.navDate && !bars.some((b) => b.date >= scheme.navDate!)) {
      bars = [...bars, { date: scheme.navDate, nav: scheme.nav }];
    }
    return bars;
  }

  private async fetchHistory(schemeCode: string): Promise<NavBar[] | null> {
    try {
      const res = await fetch(`${MFAPI}/${encodeURIComponent(schemeCode)}`, {
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (!res.ok) return null;
      const body = (await res.json()) as { data?: Array<{ date?: string; nav?: string }> };
      const bars: NavBar[] = [];
      for (const row of body.data ?? []) {
        const date = parseAmfiDate(row.date ?? '');
        const nav = Number(row.nav);
        if (date && Number.isFinite(nav) && nav > 0) bars.push({ date, nav });
      }
      bars.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
      return bars.length ? bars : null;
    } catch (error) {
      this.logger.warn(`NAV history for scheme ${schemeCode} failed: ${(error as Error).message}`);
      return null;
    }
  }
}
