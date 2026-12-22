import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { ASSET_CATEGORIES, INSTRUMENT_TYPES, PAR_PRICE, PricingMode, fixedPriceOf, isParOnly } from '../common/security-master';

/** A security whose price a person fixed in the Edit Security dialog. */
export interface PriceOverride {
  symbol: string;
  mode: Exclude<PricingMode, 'LIVE_MARKET'>;
  price: number;
  company: string;
  sector: string;
  industry: string;
  country: string;
  exchange: string;
  currency: string;
}

interface Snapshot {
  prices: Map<string, PriceOverride>;
  instrumentTypes: Map<string, string>;
  assetCategories: Map<string, string>;
  expiresAt: number;
}

/**
 * The security-master answers MarketService has to honour, held in memory:
 *
 *   - MANUAL_PRICE / PAR_FIXED prices, which `lookup` returns in place of a
 *     quote — so every reader that values a holding (holdings, families,
 *     dashboard, snapshots, the clients list) values it at the person's price
 *     without each having to know overrides exist.
 *   - Cap/Type lines ('Bond ETF', 'Individual Bond / CD', 'Delisted'…) and
 *     asset classes (EQUITY | FIXED_INCOME | COMMODITIES | CASH), which
 *     `marketCaps` attaches so every holdings export prints and groups by them.
 *
 * Both sets are a handful of rows, so one query per TTL serves every lookup;
 * the edit endpoint calls `invalidate()` so a save shows on the next read.
 */
@Injectable()
export class MasterOverrideStore {
  private readonly logger = new Logger(MasterOverrideStore.name);
  private static readonly TTL_MS = 60 * 1000;

  private cache: Snapshot | null = null;
  private inflight: Promise<Snapshot> | null = null;

  constructor(private prisma: PrismaService) {}

  async price(symbol: string): Promise<PriceOverride | null> {
    const key = symbol.trim().toUpperCase();
    const found = (await this.snapshot()).prices.get(key);
    if (found) return found;
    // A CUSIP is valued at par even before anyone has opened it in the Edit
    // Security dialog (see isParOnly): the market is never asked.
    if (isParOnly(key)) {
      return {
        symbol: key,
        mode: 'PAR_FIXED',
        price: PAR_PRICE,
        company: key,
        sector: 'Unclassified',
        industry: 'Unclassified',
        country: 'United States',
        exchange: 'Unknown',
        currency: 'USD',
      };
    }
    return null;
  }

  async instrumentTypes(): Promise<Map<string, string>> {
    return (await this.snapshot()).instrumentTypes;
  }

  async assetCategories(): Promise<Map<string, string>> {
    return (await this.snapshot()).assetCategories;
  }

  invalidate(): void {
    this.cache = null;
  }

  private async snapshot(): Promise<Snapshot> {
    if (this.cache && this.cache.expiresAt > Date.now()) return this.cache;
    // One load shared by the burst of lookups a holdings read fires at once.
    this.inflight ??= this.load().finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async load(): Promise<Snapshot> {
    try {
      const rows = await this.prisma.instrumentProfile.findMany({
        where: {
          OR: [
            { pricingMode: { in: ['MANUAL_PRICE', 'PAR_FIXED'] } },
            { instrumentType: { in: [...INSTRUMENT_TYPES] } },
            { assetCategory: { in: [...ASSET_CATEGORIES] } },
          ],
        },
        select: {
          symbol: true,
          pricingMode: true,
          manualPrice: true,
          instrumentType: true,
          assetCategory: true,
          company: true,
          sector: true,
          industry: true,
          country: true,
          exchange: true,
          currency: true,
        },
      });
      const prices = new Map<string, PriceOverride>();
      const instrumentTypes = new Map<string, string>();
      const assetCategories = new Map<string, string>();
      for (const r of rows) {
        const key = r.symbol.toUpperCase();
        if (r.instrumentType) instrumentTypes.set(key, r.instrumentType);
        if (r.assetCategory) assetCategories.set(key, r.assetCategory);
        const price = fixedPriceOf(r);
        if (price == null) continue;
        prices.set(key, {
          symbol: r.symbol,
          mode: isParOnly(r.symbol) ? 'PAR_FIXED' : (r.pricingMode as PriceOverride['mode']),
          price,
          company: r.company,
          sector: r.sector,
          industry: r.industry,
          country: r.country,
          exchange: r.exchange,
          currency: r.currency,
        });
      }
      this.cache = { prices, instrumentTypes, assetCategories, expiresAt: Date.now() + MasterOverrideStore.TTL_MS };
      return this.cache;
    } catch (error) {
      // An unreadable master must not take every quote down with it: the
      // market price is the right fallback. Not cached, so the next read retries.
      this.logger.warn(`Security-master overrides unavailable: ${(error as Error).message}`);
      return { prices: new Map(), instrumentTypes: new Map(), assetCategories: new Map(), expiresAt: 0 };
    }
  }
}
