import { bookCurrencyOf } from '../common/trade-currency';
import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { HistoricalPriceService } from '../historical-price/historical-price.service';
import {
  JUN30_REBASE_DATE,
  isImportArtifact,
  isHouseBaselineDate,
  shareDelta,
} from '../analytics/calculators/flows';
import { CreateBaselineDto } from './dto/create-baseline.dto';

export interface AutoSeedSummary {
  created: string[];
  skipped: string[];
  failed: Array<{ clientId: string; reason: string }>;
}

/**
 * The Legacy Portfolio Baseline: the immutable opening position imported for
 * a client before the system started recording transactions.
 *
 * Deliberately has no `update()`. A baseline is a one-time import — every
 * downstream calculation (PortfolioReconstructionService, the performance
 * baseline, every historical snapshot) treats it as ground truth for its
 * date, so a normal-path edit would silently rewrite history for anything
 * already computed from it. The only way to change one after creation is
 * BaselineAdminService, which is a distinct, ADMIN-gated code path that
 * appends to the audit trail rather than overwriting it.
 */
@Injectable()
export class BaselineService {
  private readonly logger = new Logger(BaselineService.name);

  constructor(
    private prisma: PrismaService,
    private prices: HistoricalPriceService,
  ) {}

  async create(clientId: string, dto: CreateBaselineDto, createdBy?: string) {
    const client = await this.prisma.client.findUnique({ where: { id: clientId } });
    if (!client) throw new NotFoundException(`Client ${clientId} not found`);

    const existing = await this.prisma.portfolioBaseline.findUnique({ where: { clientId } });
    if (existing) {
      throw new ConflictException(
        `Client ${clientId} already has a baseline (set ${existing.createdAt.toISOString()}). ` +
          `A baseline is immutable once created — use the admin amendment path to correct it.`,
      );
    }

    return this.prisma.portfolioBaseline.create({
      data: {
        clientId,
        baselineDate: new Date(dto.baselineDate),
        openingPortfolioValue: dto.openingPortfolioValue,
        openingCash: dto.openingCash,
        remarks: dto.remarks,
        createdBy,
        lockedAt: new Date(),
        holdings: {
          create: dto.holdings.map((h) => ({
            ticker: h.ticker.trim().toUpperCase(),
            quantity: h.quantity,
            averageCost: h.averageCost,
            currency: h.currency,
            sector: h.sector,
            industry: h.industry,
          })),
        },
      },
      include: { holdings: true },
    });
  }

  async get(clientId: string) {
    const baseline = await this.prisma.portfolioBaseline.findUnique({
      where: { clientId },
      include: { holdings: true },
    });
    if (!baseline) throw new NotFoundException(`Client ${clientId} has no baseline`);
    return baseline;
  }

  async findOrNull(clientId: string) {
    return this.prisma.portfolioBaseline.findUnique({
      where: { clientId },
      include: { holdings: true },
    });
  }

  /**
   * Builds a baseline for `clientId` from data already in the system, instead of
   * requiring hand-typed holdings: current `Holding` rows, valued at their
   * `baselineDate` close (falls back to the holding's own `averageCost` when
   * no price bar exists for that date — the identical fallback order
   * `rebaseLedgerToJun30` already uses in analytics/calculators/flows.ts, so
   * the Current tab's rebase and this baseline agree on the same position's
   * opening value).
   *
   * Idempotent: if the client already has a baseline, it is returned
   * unchanged rather than re-created — safe to call from a "seed all
   * clients" sweep without double-creating or needing a pre-check per call.
   */
  async autoSeed(clientId: string, baselineDate: Date = JUN30_REBASE_DATE) {
    const existing = await this.findOrNull(clientId);
    if (existing) return existing;

    const client = await this.prisma.client.findUnique({
      where: { id: clientId },
      include: { holdings: true },
    });
    if (!client) throw new NotFoundException(`Client ${clientId} not found`);

    /**
     * Roll today's holdings BACK to the baseline date before seeding.
     *
     * `client.holdings` is the CURRENT book, which already includes every share
     * bought since the baseline. Copying those quantities into the baseline
     * asserts the client held them on 30-June — and then reconstruction
     * legitimately replays the post-baseline BUY on top, leaving the position at
     * DOUBLE its real size. That is not hypothetical: it put Mrugesh's BMY at
     * 226.98 shares against a true 113.49 (bought 3-Aug), and Om's IAU and SLV at
     * exactly twice their real quantity (both bought 30-Jul), overstating the
     * reconstructed book by $7,242 and $10,427 respectively.
     *
     * So we undo the genuine post-baseline share movements — BUY/SELL and the
     * corporate actions that change share count — while leaving the import
     * artifacts alone, since those describe the opening position we are trying to
     * reconstruct rather than activity on top of it.
     */
    const postBaseline = await this.prisma.transaction.findMany({
      where: { clientId, date: { gt: baselineDate } },
      orderBy: { date: 'asc' },
    });

    // The import-artifact filter only applies when seeding AT the shared
    // house baseline date. A no-legacy client seeded at their own first
    // transaction date must not have their own real BUYs misclassified as
    // bulk-import artifacts. See the doc comment on isImportArtifact.
    const isHouseBaseline = isHouseBaselineDate(baselineDate);

    const sharesAddedSince = new Map<string, number>();
    for (const t of postBaseline) {
      if (!t.ticker || !t.quantity) continue;
      if (isImportArtifact(t, isHouseBaseline)) continue;

      // The shared share-count rule (flows.shareDelta), so a corporate-action
      // row (a demerger allotment, a reverse split) rolls back as it replays.
      const delta = shareDelta(t);

      if (delta !== 0) {
        sharesAddedSince.set(t.ticker, (sharesAddedSince.get(t.ticker) ?? 0) + delta);
      }
    }

    const atBaseline = client.holdings
      .map((h) => ({ ...h, quantity: h.quantity - (sharesAddedSince.get(h.ticker) ?? 0) }))
      // A position entirely opened after the baseline rolls back to zero (or, with
      // rounding, a hair either side of it) and simply was not held on that date.
      .filter((h) => h.quantity > 1e-9);

    const holdings = await Promise.all(
      atBaseline.map(async (h) => {
        const close = await this.prices.closeOn(h.ticker, baselineDate, bookCurrencyOf(client));
        const price = close ?? h.averageCost;
        return {
          ticker: h.ticker,
          quantity: h.quantity,
          averageCost: price,
          currency: client.currency,
          sector: h.sector,
          industry: h.industry,
        };
      }),
    );

    /**
     * A client with no surviving position at the baseline date never held
     * anything on it — which, for the shared house date, includes every
     * account onboarded after 30-June with no legacy book at all (Prashant
     * Salecha HUF's first trade was 11-Aug; there is no 30-June balance to
     * recover). `backOutOpeningCash` assumes today's cash balance is the
     * result of replaying real flows FORWARD from an actual baseline-date
     * balance, and unwinds those flows to find it — but for such a client
     * every one of those "post-baseline" transactions IS the account's whole
     * history, not activity on top of a pre-existing balance. Running the
     * back-out anyway manufactures an opening balance sized to the account's
     * own future trading (₹21.46L of phantom capital for an account that
     * deposited and traded exactly that much from zero), which then seats a
     * cash position that both invents a household's opening value and gets
     * counted again when those same trades replay as real flows on top of
     * it — the exact mechanism that reported Prashant Salecha HUF's Q2 FY27
     * return as −60.94% instead of its true small gain.
     *
     * A client that DOES carry a real legacy book has at least one surviving
     * position after the rollback, so this only zeroes the no-legacy case —
     * a house-baseline client with holdings is unaffected.
     */
    const openingCash =
      holdings.length === 0
        ? 0
        : await this.backOutOpeningCash(clientId, baselineDate, client.cashBalance);

    const openingPortfolioValue =
      holdings.reduce((sum, h) => sum + h.quantity * h.averageCost, 0) + openingCash;

    const dto: CreateBaselineDto = {
      baselineDate: baselineDate.toISOString().slice(0, 10),
      openingPortfolioValue,
      openingCash,
      remarks: `Auto-seeded from Holdings + PriceBar on ${baselineDate.toISOString().slice(0, 10)}`,
      holdings,
    };

    return this.create(clientId, dto);
  }

  /**
   * `client.cashBalance` is today's live buying-power balance — it already
   * reflects every BUY/SELL/deposit/withdrawal/fee/dividend recorded since
   * the baseline date. Seeding the baseline's `openingCash` with that figure
   * directly double-counts: PortfolioReconstructionService starts from
   * `openingCash` and replays the SAME post-baseline transactions on top of
   * it, subtracting their cash effect a second time — which is why the
   * reconstructed cash on a later date went negative even though the live
   * balance is not.
   *
   * The fix is to back those same transactions' net cash effect OUT of
   * today's balance first, using the identical sign convention
   * PortfolioReconstructionService.applyTransaction uses, so that replaying
   * them forward from `openingCash` lands back on today's real balance.
   */
  private async backOutOpeningCash(
    clientId: string,
    baselineDate: Date,
    currentCashBalance: number,
  ): Promise<number> {
    const ledger = await this.prisma.transaction.findMany({
      where: { clientId, date: { gt: baselineDate } },
    });

    const isHouseBaseline = isHouseBaselineDate(baselineDate);

    let netCashSinceBaseline = 0;
    for (const t of ledger) {
      /**
       * Skip the bulk-import BUY rows for the same reason
       * PortfolioReconstructionService skips them on replay: they restate the
       * opening position rather than record a purchase, and the holdings half of
       * this baseline already captures them.
       *
       * These two filters have to agree. `openingCash` is defined as "the balance
       * that, replayed forward, lands on today's real balance" — so if
       * reconstruction no longer subtracts these rows going forward, backing them
       * out here would over-credit the opening balance by the full cost of the
       * book and push the reconstructed cash just as far positive as it used to
       * sit negative.
       */
      if (isImportArtifact(t, isHouseBaseline)) continue;

      switch (t.type) {
        case 'BUY':
        case 'FEES':
        case 'CASH_WITHDRAWAL':
          netCashSinceBaseline -= Math.abs(t.amount);
          break;
        case 'SELL':
        case 'DIVIDEND':
        case 'CASH_DEPOSIT':
          netCashSinceBaseline += Math.abs(t.amount);
          break;
        // SPLIT / BONUS / TRANSFER move no cash — see applyTransaction.
        default:
          break;
      }
    }

    return currentCashBalance - netCashSinceBaseline;
  }

  async autoSeedAllClients(baselineDate: Date = JUN30_REBASE_DATE): Promise<AutoSeedSummary> {
    const clients = await this.prisma.client.findMany({
      where: { status: 'ACTIVE' },
      select: { id: true, name: true },
    });

    const summary: AutoSeedSummary = { created: [], skipped: [], failed: [] };

    for (const client of clients) {
      try {
        const alreadyExisted = await this.findOrNull(client.id);
        await this.autoSeed(client.id, baselineDate);
        (alreadyExisted ? summary.skipped : summary.created).push(client.name);
      } catch (error) {
        // One client's failure (e.g. no holdings, no client record) must not
        // block the rest — matches the same tolerance pattern used by
        // SnapshotScheduler.runForAllClients.
        this.logger.warn(`Auto-seed failed for ${client.name} (${client.id}): ${(error as Error).message}`);
        summary.failed.push({ clientId: client.id, reason: (error as Error).message });
      }
    }

    return summary;
  }
}
