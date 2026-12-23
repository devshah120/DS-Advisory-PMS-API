import { bookCurrencyOf, nativeCurrencyOf } from '../common/trade-currency';
import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { Role } from '@prisma/client';
import { PrismaService } from '../common/prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { MarketService } from '../market/market.service';
import { Actor, clientWhere } from '../common/ownership-scope';
import { marketForSymbol } from '../common/market-scope';
import { isMutualFundSymbol } from '../common/asset-class';
import { SECTORS, isUnclassified, normalizeCustomSector } from '../common/sectors';
import {
  ASSET_CATEGORIES,
  ASSET_CATEGORY_LABEL,
  INSTRUMENT_TYPES,
  PRICING_MODES,
  PricingMode,
  effectivePricingMode,
  fixedPriceOf,
  identifierKind,
  isMissingName,
  isParOnly,
  isPricingMode,
} from '../common/security-master';
import { derive } from '../holdings/ledger-replay';
import { OpenFigiService, FigiJob, jobFor } from './openFigiService';
import { EdgarCusipService, isEquityClass } from './edgarCusipService';
import { SectorClassifierService, isUnmapped } from './sectorClassifierService';
import { UpdateSecurityDto } from './dto/update-security.dto';

/**
 * The manual layer of the security master, and the OpenFIGI layer under it.
 *
 * Three layers settle what a holding is called, where it is filed and what it
 * is worth, each giving way to the one above:
 *
 *   3. A person, through the Edit Security dialog. `isManualOverride` locks
 *      the record; nothing automated writes to it again.
 *   2. OpenFIGI, for a CUSIP or ISIN (or a US ticker Yahoo has lost): issuer
 *      name, asset class, and for a note or a fund its category.
 *   1. The market data the rest of the app already uses — Yahoo and the
 *      3-tier sector classifier.
 *
 * As with sectors, the unit is the SYMBOL: InstrumentProfile is the master,
 * and a save reaches every account that holds the security (see
 * ClassificationService for why per-row edits drift).
 */

/** What the Edit Security dialog shows and saves. */
export interface SecurityView {
  symbol: string;
  company: string;
  assetCategory: string | null;
  sector: string;
  industry: string;
  instrumentType: string | null;
  pricingMode: PricingMode;
  manualPrice: number | null;
  manualPriceSetAt: Date | null;
  /** A CUSIP: always valued at par, so the dialog offers no other pricing (see isParOnly). */
  parOnly: boolean;
  isManualOverride: boolean;
  figi: string | null;
  figiMarketSector: string | null;
  figiSecurityType: string | null;
  /** Accounts in the caller's book holding it: the reach of a save. */
  holderCount: number;
}

export interface SecurityOptions {
  sectors: string[];
  assetCategories: Array<{ value: string; label: string }>;
  instrumentTypes: readonly string[];
  pricingModes: readonly string[];
}

/** Per-symbol master fields the holdings read overlays onto each row. */
export interface MasterOverlay {
  company: string;
  sector: string;
  industry: string;
  isManualOverride: boolean;
  pricingMode: PricingMode;
  instrumentType: string | null;
  assetCategory: string | null;
}

export interface ResolveReport {
  examined: number;
  resolved: Array<{
    symbol: string;
    name: string;
    sector: string | null;
    assetCategory: string | null;
    instrumentType: string | null;
    /** Empty when the name came from EDGAR, which has no FIGI. */
    figi: string;
    source: 'OPENFIGI' | 'EDGAR';
  }>;
  unresolved: string[];
  dryRun: boolean;
}

/** How long an unanswered identifier is left before OpenFIGI is asked again. */
const FIGI_RETRY_MS = 7 * 24 * 60 * 60 * 1000;
/** Background retries after a failed quote: at most one per symbol in this window. */
const BACKGROUND_RETRY_MS = 6 * 60 * 60 * 1000;

@Injectable()
export class SecurityMasterService {
  private readonly logger = new Logger(SecurityMasterService.name);
  /** symbol → when a background resolve was last started, so a failing quote does not hammer OpenFIGI. */
  private readonly backgroundAttempts = new Map<string, number>();
  /** Background resolves run one at a time: OpenFIGI's keyless limit is 25 requests a minute. */
  private backgroundQueue: Promise<unknown> = Promise.resolve();

  constructor(
    private prisma: PrismaService,
    private market: MarketService,
    private figi: OpenFigiService,
    private classifier: SectorClassifierService,
    private edgar?: EdgarCusipService,
    // Optional only so module specs that don't load the global AuditModule
    // still compile the graph; in the app it is always present.
    @Optional() private audit?: AuditService,
  ) {}

  // ─── Layer 3: the Edit Security dialog ────────────────────────────────────

  async options(): Promise<SecurityOptions> {
    return {
      sectors: [...SECTORS, ...(await this.customSectorsInUse())],
      assetCategories: ASSET_CATEGORIES.map((value) => ({ value, label: ASSET_CATEGORY_LABEL[value] })),
      instrumentTypes: INSTRUMENT_TYPES,
      pricingModes: PRICING_MODES,
    };
  }

  async get(symbol: string, actor: Actor): Promise<SecurityView> {
    const ticker = this.ticker(symbol);
    const { holding, holderCount } = await this.assertHolds(ticker, actor);
    const profile = await this.prisma.instrumentProfile.findUnique({ where: { symbol: ticker } });
    return this.view(ticker, profile, holding, holderCount);
  }

  /**
   * Saves the dialog. Writes the master with `isManualOverride`, mirrors name,
   * sector and a fixed price onto the caller's own Holding rows (a cache, as
   * ClassificationService explains), and drops the quote caches so the next
   * read values the security at the new price.
   */
  async update(symbol: string, dto: UpdateSecurityDto, actor: Actor): Promise<SecurityView & { holdingsUpdated: number }> {
    const ticker = this.ticker(symbol);
    const { holding, holderCount } = await this.assertHolds(ticker, actor);

    const company = dto.company.trim().replace(/\s+/g, ' ');
    if (!company) throw new BadRequestException('A security name is required');

    const sector = normalizeCustomSector(dto.sector, await this.customSectorsInUse());
    if (!sector) throw new BadRequestException('Choose a sector, or type a custom one (40 characters at most)');

    if (!isPricingMode(dto.pricingMode)) throw new BadRequestException('Unknown pricing mode');
    if (isParOnly(ticker) && dto.pricingMode !== 'PAR_FIXED') {
      throw new BadRequestException('A security held under its CUSIP is always valued at par (1.00), never at a market or manual price');
    }
    const pricingMode = dto.pricingMode;
    const manualPrice = pricingMode === 'MANUAL_PRICE' ? Number(dto.manualPrice) : null;
    if (pricingMode === 'MANUAL_PRICE' && (!Number.isFinite(manualPrice) || (manualPrice as number) < 0)) {
      throw new BadRequestException('A manual price must be zero or more');
    }

    const existing = await this.prisma.instrumentProfile.findUnique({ where: { symbol: ticker } });
    const now = new Date();
    const priceChanged =
      pricingMode !== (existing?.pricingMode ?? 'LIVE_MARKET') || manualPrice !== (existing?.manualPrice ?? null);

    const fields = {
      company,
      sector,
      assetCategory: dto.assetCategory,
      instrumentType: dto.instrumentType || null,
      pricingMode,
      manualPrice,
      ...(priceChanged ? { manualPriceSetAt: pricingMode === 'LIVE_MARKET' ? null : now } : {}),
      // The dialog asks for the price in the currency of the book on screen.
      ...(pricingMode === 'MANUAL_PRICE' ? { currency: nativeCurrencyOf(ticker, bookCurrencyOf(holding.client)) } : {}),
      isManualOverride: true,
      source: 'manual',
      reviewedAt: now,
      classificationSource: 'MANUAL',
      classifiedAt: now,
    };

    if (existing) {
      await this.prisma.instrumentProfile.update({ where: { symbol: ticker }, data: fields });
    } else {
      const kind = identifierKind(ticker);
      await this.prisma.instrumentProfile.create({
        data: {
          symbol: ticker,
          // Industry is not asked for: copying the sector into it would invent
          // a precision nobody supplied (see ClassificationService.setSector).
          industry: holding.industry || 'Unclassified',
          country: holding.country || 'Unknown',
          exchange: holding.exchange || 'Unknown',
          market: marketForSymbol(ticker),
          ...(kind === 'CUSIP' ? { cusip: ticker } : kind === 'ISIN' ? { isin: ticker } : {}),
          ...fields,
        },
      });
    }

    // Mirror onto the caller's own rows. The price is a cache too: readers
    // that value straight off Holding.marketValue (rather than through a
    // quote) must not keep showing the old figure.
    const rows = await this.prisma.holding.findMany({
      where: { ticker, client: clientWhere(actor) },
      select: { id: true, quantity: true, averageCost: true },
    });
    const price = fixedPriceOf({ symbol: ticker, pricingMode, manualPrice });
    for (const row of rows) {
      await this.prisma.holding.update({
        where: { id: row.id },
        data: {
          company,
          sector,
          ...(price != null ? { currentPrice: price, ...derive(row.quantity, row.averageCost, price) } : {}),
        },
      });
    }

    this.market.invalidate(ticker);
    this.logger.log(
      `Security ${ticker} edited by ${actor.id}: "${company}", ${sector}, ${pricingMode}` +
        `${price != null ? ` @ ${price}` : ''}; ${rows.length} holding row(s) refreshed`,
    );

    const profile = await this.prisma.instrumentProfile.findUnique({ where: { symbol: ticker } });

    // A price change is the audited event the trail exists for; a name, sector
    // or Cap/Type change is logged too, as a SECURITY_EDIT, since it moves a
    // line between allocation buckets on every client's report.
    const auditFields = (p: typeof existing) =>
      p
        ? {
            company: p.company,
            sector: p.sector,
            assetCategory: p.assetCategory ?? null,
            instrumentType: p.instrumentType ?? null,
            pricingMode: p.pricingMode ?? 'LIVE_MARKET',
            manualPrice: p.manualPrice ?? null,
            isManualOverride: !!p.isManualOverride,
          }
        : null;
    const before = auditFields(existing);
    const after = auditFields(profile);
    const changed = after
      ? (Object.keys(after) as Array<keyof typeof after>).filter((k) => before?.[k] !== after[k])
      : [];
    await this.audit?.record({
      actor,
      action: priceChanged ? 'PRICE_OVERRIDE' : 'SECURITY_EDIT',
      entityType: 'Security',
      entityId: ticker,
      entityLabel: company,
      before,
      after,
      summary: priceChanged
        ? `${ticker} priced ${pricingMode === 'LIVE_MARKET' ? 'live from the market' : pricingMode === 'PAR_FIXED' ? `at par (${price})` : `manually at ${price}`}` +
          ` (was ${existing?.pricingMode && existing.pricingMode !== 'LIVE_MARKET' ? `${existing.pricingMode === 'PAR_FIXED' ? 'par' : 'manual'} ${existing.manualPrice ?? ''}`.trim() : 'live'}); ${rows.length} holding row(s) repriced`
        : `${ticker} edited: ${changed.join(', ') || 'no change'}`,
    });

    return { ...this.view(ticker, profile, holding, holderCount), holdingsUpdated: rows.length };
  }

  /**
   * Master fields for each symbol, for the holdings read to overlay. A manual
   * override's name and sector win over the Holding row, so another manager's
   * view (whose rows the save did not mirror onto) reads the same answer.
   */
  async overlays(tickers: string[]): Promise<Map<string, MasterOverlay>> {
    const out = new Map<string, MasterOverlay>();
    if (tickers.length === 0) return out;
    const profiles = await this.prisma.instrumentProfile.findMany({
      where: { symbol: { in: [...new Set(tickers)] } },
      select: {
        symbol: true,
        company: true,
        sector: true,
        industry: true,
        isManualOverride: true,
        pricingMode: true,
        instrumentType: true,
        assetCategory: true,
      },
    });
    for (const p of profiles) {
      out.set(p.symbol, {
        company: p.company,
        sector: p.sector,
        industry: p.industry,
        isManualOverride: !!p.isManualOverride,
        pricingMode: effectivePricingMode(p.symbol, p.pricingMode),
        instrumentType: p.instrumentType ?? null,
        assetCategory: p.assetCategory ?? null,
      });
    }
    return out;
  }

  /**
   * A name for the dialog's "Look up" link: OpenFIGI, then SEC EDGAR for a
   * CUSIP. Writes nothing — the person decides whether to take it.
   */
  async suggestName(
    symbol: string,
    actor: Actor,
  ): Promise<{ name: string | null; source: 'OPENFIGI' | 'EDGAR' | null; lastFiled?: string | null }> {
    const ticker = this.ticker(symbol);
    await this.assertHolds(ticker, actor);
    const kind = identifierKind(ticker);
    if (!kind && marketForSymbol(ticker) !== 'US') return { name: null, source: null };

    const figi = (await this.figi.map([jobFor(ticker, kind)])).get(ticker);
    if (figi?.name && !isMissingName(figi.name, ticker)) return { name: figi.name, source: 'OPENFIGI' };
    if (kind === 'CUSIP' && this.edgar) {
      const issuer = await this.edgar.issuer(ticker);
      if (issuer && !isMissingName(issuer.name, ticker)) return { name: issuer.name, source: 'EDGAR', lastFiled: issuer.lastFiled };
    }
    return { name: null, source: null };
  }

  // ─── Layer 2: OpenFIGI, then SEC EDGAR ─────────────────────────────────────

  /**
   * Asks OpenFIGI about every open holding whose symbol is a CUSIP or ISIN and
   * still lacks a name or a sector (`symbols` narrows it; `force` ignores the
   * 7-day back-off), then SEC EDGAR's 13F filings for a CUSIP OpenFIGI does
   * not know. A manual override is touched only for OpenFIGI to fill a name
   * that is still the bare code (nobody chose that); EDGAR never writes to one.
   * The weekly job, the backfill script and the desk's button all land here.
   */
  async resolveIdentifiers(
    opts: { symbols?: string[]; force?: boolean; dryRun?: boolean; includeTickers?: boolean } = {},
  ): Promise<ResolveReport> {
    const dryRun = !!opts.dryRun;
    const holdings = await this.prisma.holding.findMany({
      where: opts.symbols ? { ticker: { in: opts.symbols } } : {},
      select: { ticker: true, company: true, sector: true, quantity: true },
    });
    const open = holdings.filter((h) => Math.abs(h.quantity) > 1e-9);
    const symbols = [...new Set(open.map((h) => h.ticker))];
    const profiles = new Map(
      (await this.prisma.instrumentProfile.findMany({ where: { symbol: { in: symbols } } })).map((p) => [p.symbol, p]),
    );

    const jobs: FigiJob[] = [];
    for (const symbol of symbols) {
      if (isMutualFundSymbol(symbol)) continue;
      const profile = profiles.get(symbol);
      if (profile?.isManualOverride && !isMissingName(profile.company, symbol)) continue;
      const kind = identifierKind(symbol);
      // A plain ticker is asked about only when a failed quote triggered this
      // (includeTickers), and only on the US composite OpenFIGI can map it to.
      if (!kind && !(opts.includeTickers && marketForSymbol(symbol) === 'US')) continue;

      const rows = open.filter((h) => h.ticker === symbol);
      const name = profile?.company ?? rows[0]?.company;
      const sector = profile?.sector ?? rows.find((h) => !isUnmapped(h.sector))?.sector ?? '';
      if (!isMissingName(name, symbol) && !isUnmapped(sector)) continue;

      const checked = profile?.figiCheckedAt?.getTime() ?? 0;
      if (!opts.force && Date.now() - checked < FIGI_RETRY_MS) continue;
      jobs.push(jobFor(symbol, kind));
    }

    const report: ResolveReport = { examined: jobs.length, resolved: [], unresolved: [], dryRun };
    if (jobs.length === 0) return report;

    const answers = await this.figi.map(jobs);
    for (const job of jobs) {
      const symbol = job.idValue;
      const r = answers.get(symbol);
      if (!r) {
        // OpenFIGI drops delisted stocks; a 13F that once held it still names it.
        // Not onto a record a person set by hand: EDGAR's name can be a reissued
        // CUSIP's old issuer, which the dialog shows with its date for them to judge.
        const locked = !!profiles.get(symbol)?.isManualOverride;
        const issuer = job.idType === 'ID_CUSIP' && this.edgar && !locked ? await this.edgar.issuer(symbol) : null;
        if (issuer && !isMissingName(issuer.name, symbol)) {
          const assetCategory = isEquityClass(issuer.titleOfClass) ? 'EQUITY' : null;
          report.resolved.push({ symbol, name: issuer.name, sector: null, assetCategory, instrumentType: null, figi: '', source: 'EDGAR' });
          if (!dryRun) await this.writeName(symbol, issuer.name, assetCategory, `EDGAR ${issuer.source}`);
          continue;
        }
        report.unresolved.push(symbol);
        // Back off on a known profile; a symbol with none is backed off in
        // memory only, rather than creating an empty profile that would then
        // outrank its Holding rows.
        if (!dryRun && profiles.has(symbol)) {
          await this.prisma.instrumentProfile.update({ where: { symbol }, data: { figiCheckedAt: new Date() } });
        }
        continue;
      }

      // A listed equity or fund: FIGI gives the ticker, the classifier the sector.
      let sector = r.sector;
      let industry = r.industry;
      if (!sector && r.ticker) {
        const c = await this.classifier.classify(r.ticker, r.name).catch((): null => null);
        if (c) {
          sector = c.sector;
          industry = c.industry;
        }
      }

      report.resolved.push({
        symbol,
        name: r.name,
        sector,
        assetCategory: r.assetCategory,
        instrumentType: r.instrumentType,
        figi: r.figi,
        source: 'OPENFIGI',
      });
      if (!dryRun) await this.writeFigi(symbol, profiles.get(symbol) ?? null, { ...r, sector, industry });
    }

    this.logger.log(
      `OpenFIGI${dryRun ? ' (dry run)' : ''}: ${report.examined} asked, ` +
        `${report.resolved.length} resolved, ${report.unresolved.length} unresolved`,
    );
    return report;
  }

  /**
   * Called when a live quote fails: tries OpenFIGI for that symbol in the
   * background, at most once per symbol per few hours, one at a time. Never
   * throws and never delays the read that noticed the failure.
   */
  resolveInBackground(symbol: string): void {
    const ticker = this.ticker(symbol);
    if (isMutualFundSymbol(ticker)) return;
    if (!identifierKind(ticker) && marketForSymbol(ticker) !== 'US') return;
    const last = this.backgroundAttempts.get(ticker) ?? 0;
    if (Date.now() - last < BACKGROUND_RETRY_MS) return;
    this.backgroundAttempts.set(ticker, Date.now());

    this.backgroundQueue = this.backgroundQueue
      .then(() => this.resolveIdentifiers({ symbols: [ticker], includeTickers: true }))
      .catch((error) => this.logger.warn(`Background OpenFIGI resolve of ${ticker} failed: ${(error as Error).message}`));
  }

  /** Lands one FIGI answer on the master and fills the gaps on every holder's rows. */
  private async writeFigi(
    symbol: string,
    existing: Awaited<ReturnType<PrismaService['instrumentProfile']['findUnique']>>,
    r: { name: string; figi: string; marketSector: string; securityType: string; assetCategory: string | null; instrumentType: string | null; sector: string | null; industry: string | null },
  ): Promise<void> {
    const now = new Date();
    // Re-read: a person may have saved the dialog while OpenFIGI was answering.
    const fresh = await this.prisma.instrumentProfile.findUnique({ where: { symbol } });
    if (fresh?.isManualOverride) {
      // Their sector, Cap/Type and price stand; only a name they left as the code is filled.
      await this.writeName(symbol, r.name, null, 'OpenFIGI');
      return;
    }
    const current = fresh ?? existing;

    const fillName = !current || isMissingName(current.company, symbol);
    const fillSector = !!r.sector && (!current || isUnmapped(current.sector));
    const kind = identifierKind(symbol);

    const fields = {
      figi: r.figi,
      figiMarketSector: r.marketSector || null,
      figiSecurityType: r.securityType || null,
      figiCheckedAt: now,
      ...(fillName ? { company: r.name } : {}),
      ...(fillSector
        ? {
            sector: r.sector as string,
            industry: r.industry || 'Unclassified',
            classificationSource: 'OPENFIGI',
            classifiedAt: now,
            source: 'auto',
            reviewedAt: null,
          }
        : {}),
      ...(r.assetCategory && !current?.assetCategory ? { assetCategory: r.assetCategory } : {}),
      ...(r.instrumentType && !current?.instrumentType ? { instrumentType: r.instrumentType } : {}),
      ...(kind === 'CUSIP' && !current?.cusip ? { cusip: symbol } : {}),
      ...(kind === 'ISIN' && !current?.isin ? { isin: symbol } : {}),
    };

    if (current) {
      await this.prisma.instrumentProfile.update({ where: { symbol }, data: fields });
    } else {
      const holding = await this.prisma.holding.findFirst({ where: { ticker: symbol } });
      await this.prisma.instrumentProfile.create({
        data: {
          symbol,
          company: r.name,
          sector: r.sector ?? 'Unclassified',
          industry: r.industry ?? 'Unclassified',
          country: holding?.country || 'Unknown',
          exchange: holding?.exchange || 'Unknown',
          market: marketForSymbol(symbol),
          ...fields,
        },
      });
    }

    // Firm-wide, like the classifier: this is a fact about the security. Only
    // gaps are filled — a row someone already named or filed keeps its answer.
    const rows = await this.prisma.holding.findMany({
      where: { ticker: symbol },
      select: { id: true, company: true, sector: true },
    });
    for (const row of rows) {
      const data = {
        ...(fillName && isMissingName(row.company, symbol) ? { company: r.name } : {}),
        ...(fillSector && isUnmapped(row.sector) ? { sector: r.sector as string, industry: r.industry || 'Unclassified' } : {}),
      };
      if (Object.keys(data).length) await this.prisma.holding.update({ where: { id: row.id }, data });
    }
    this.market.invalidate(symbol);
  }

  /**
   * Fills a missing name (and, when unset, the asset class) from a name-only
   * source: EDGAR, or OpenFIGI on a locked record. Never replaces a real name,
   * and never touches a locked record's other fields.
   */
  private async writeName(symbol: string, name: string, assetCategory: string | null, source: string): Promise<void> {
    const current = await this.prisma.instrumentProfile.findUnique({ where: { symbol } });
    const fillName = !current || isMissingName(current.company, symbol);
    if (fillName || (assetCategory && current && !current.assetCategory && !current.isManualOverride)) {
      const fields = {
        figiCheckedAt: new Date(),
        ...(fillName ? { company: name } : {}),
        ...(assetCategory && !current?.assetCategory && !current?.isManualOverride ? { assetCategory } : {}),
      };
      if (current) {
        await this.prisma.instrumentProfile.update({ where: { symbol }, data: fields });
      } else {
        const holding = await this.prisma.holding.findFirst({ where: { ticker: symbol } });
        const kind = identifierKind(symbol);
        await this.prisma.instrumentProfile.create({
          data: {
            symbol,
            company: name,
            sector: 'Unclassified',
            industry: 'Unclassified',
            country: holding?.country || 'Unknown',
            exchange: holding?.exchange || 'Unknown',
            market: marketForSymbol(symbol),
            ...(kind === 'CUSIP' ? { cusip: symbol } : kind === 'ISIN' ? { isin: symbol } : {}),
            ...fields,
          },
        });
      }
    }
    if (!fillName) return;

    const rows = await this.prisma.holding.findMany({ where: { ticker: symbol }, select: { id: true, company: true } });
    for (const row of rows) {
      if (isMissingName(row.company, symbol)) await this.prisma.holding.update({ where: { id: row.id }, data: { company: name } });
    }
    this.market.invalidate(symbol);
    this.logger.log(`Named ${symbol} "${name}" from ${source}`);
  }

  // ─── helpers ───────────────────────────────────────────────────────────────

  private ticker(symbol: string): string {
    const ticker = decodeURIComponent(symbol ?? '').trim().toUpperCase();
    if (!ticker) throw new BadRequestException('A symbol is required');
    return ticker;
  }

  /**
   * The caller must hold the security to edit it. The master is firm-wide, so
   * without this a manager could rename or reprice a name only another
   * manager's clients hold. Client logins cannot edit the master at all.
   */
  private async assertHolds(ticker: string, actor: Actor) {
    if (String(actor.role) === Role.VIEWER) throw new ForbiddenException('Client logins cannot edit securities');
    const rows = await this.prisma.holding.findMany({
      where: { ticker, client: clientWhere(actor) },
      select: { company: true, sector: true, industry: true, country: true, exchange: true, quantity: true, client: { select: { market: true } } },
    });
    if (rows.length === 0) throw new NotFoundException(`No holding in ${ticker} in your book`);
    const holderCount = rows.filter((r) => Math.abs(r.quantity) > 1e-9).length;
    return { holding: rows[0], holderCount };
  }

  /** Custom sectors already on the master, so the dialog offers them and a retype snaps onto them. */
  private async customSectorsInUse(): Promise<string[]> {
    const rows = await this.prisma.instrumentProfile.findMany({
      where: { isManualOverride: true },
      select: { sector: true },
    });
    const known = new Set(SECTORS.map((s) => s.toLowerCase()));
    return [...new Set(rows.map((r) => r.sector.trim()))]
      .filter((s) => s && !known.has(s.toLowerCase()) && !isUnclassified(s) && s.toLowerCase() !== 'fixed income & cash')
      .sort((a, b) => a.localeCompare(b));
  }

  private view(
    ticker: string,
    profile: Awaited<ReturnType<PrismaService['instrumentProfile']['findUnique']>>,
    holding: { company: string; sector: string; industry: string },
    holderCount: number,
  ): SecurityView {
    return {
      symbol: ticker,
      company: profile?.company ?? holding.company,
      assetCategory: profile?.assetCategory ?? null,
      sector: profile?.sector ?? holding.sector,
      industry: profile?.industry ?? holding.industry,
      instrumentType: profile?.instrumentType ?? null,
      pricingMode: effectivePricingMode(ticker, profile?.pricingMode),
      manualPrice: profile?.manualPrice ?? null,
      manualPriceSetAt: profile?.manualPriceSetAt ?? null,
      parOnly: isParOnly(ticker),
      isManualOverride: !!profile?.isManualOverride,
      figi: profile?.figi ?? null,
      figiMarketSector: profile?.figiMarketSector ?? null,
      figiSecurityType: profile?.figiSecurityType ?? null,
      holderCount,
    };
  }
}
