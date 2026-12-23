import { isMutualFundSymbol } from '../../common/asset-class';
import { Market } from '../../common/market-scope';
import { LOT_TRANSFER_TYPES } from './flows';

/**
 * FIFO tax-lot accounting — the engine behind the capital-gains report, the
 * Schedule 112A export and the Schedule FA (Table A3) generator.
 *
 * Pure, like everything else in this directory: a ledger in, gain rows out. No
 * Prisma, no clock, no config beyond the market code and the reference data
 * the caller passes in.
 *
 * WHY FIFO AND NOT AVERAGE COST
 *
 * `kpis.realizedGain()` used to compute realized gain on weighted average cost,
 * on the reasoning that it could then never disagree with `Holding.averageCost`.
 * That is a fine property for an internal KPI and the wrong answer for anything
 * a client files a return on:
 *
 *   • India — s.45 read with the depository delivery rules requires FIFO for
 *     listed equity held in demat. Average cost is not an available election.
 *   • US shares held by an Indian resident — the same FIFO identification is
 *     what the broker statement and the Indian return both follow.
 *
 * So a report built on average cost cannot tie to a contract note, a broker
 * statement, or an ITR. That is the whole purpose of this file, and it is why
 * the FIFO number REPLACES the average-cost one rather than sitting beside it —
 * two realized-gain figures in one system is precisely the drift this codebase
 * keeps warning about.
 *
 * WHAT A LOT IS
 *
 * Each BUY opens a lot carrying its own acquisition date and its own cost. A
 * SELL consumes the OLDEST open lot first, and splits across lots when the
 * quantity spans several: selling 150 against lots of 100 and 100 produces TWO
 * gain rows, not one. That per-lot granularity is what makes the output tie to
 * a broker statement line by line, and it is why the lots cannot be collapsed
 * into a single {qty, cost} blob per ticker.
 *
 * INTRADAY BEFORE DELIVERY
 *
 * A sale on the same trading day as a purchase of the same symbol squares off
 * that purchase FIRST, and the result is speculative business income
 * (s.43(5)), not a capital gain. Only what is left of the sale then reaches
 * into the delivery queue. Consuming the oldest lot instead would book a
 * long-term gain on shares the client never sold, and leave the shares bought
 * that morning in the queue as if they had been held overnight.
 *
 * DATES ARE INDIAN CALENDAR DAYS
 *
 * The ledger stores trade dates in two conventions — UTC midnight and 18:30
 * UTC, which is IST midnight (see the contract-note import). Raw millisecond
 * arithmetic on that mix is a day off whenever the two meet, which is enough
 * to flip a boundary lot's term, mis-detect an intraday pair, or file a
 * 1-April sale in the year before. Every date comparison here therefore runs
 * on the IST calendar day the instant falls on (`istDay`), which is the same
 * day under both conventions.
 */

/** The subset of a Transaction row the lot engine reads. */
export interface LotLedgerRow {
  type: string;
  ticker: string | null;
  quantity: number | null;
  price: number | null;
  amount: number;
  date: Date;
  /**
   * Lot-transfer rows only (a demerger's legs — see LOT_TRANSFER_TYPES). The
   * non-cash basis the row carries and the date its lot's holding period
   * started. Absent on trades, which take both from `amount` and `date`.
   */
  costBasis?: number | null;
  acquisitionDate?: Date | null;
}

/** Where a lot came from. Only a BUY lot can be squared off intraday. */
export type LotSource = 'BUY' | 'TRANSFER' | 'BONUS' | 'DEMERGER';

/**
 * How gains on an instrument are taxed, which decides both the holding period
 * and the section the gain is reported under.
 *
 *  - EQUITY          Indian listed equity shares and equity-oriented ETFs
 *                    (STT paid). STCG s.111A, LTCG s.112A, 31-Jan-2018
 *                    grandfathering, ₹1.25 lakh exemption. 12 months.
 *  - NON_EQUITY      Indian-listed gold, silver, international and hybrid
 *                    ETFs. STCG at slab, LTCG s.112 with no exemption and no
 *                    grandfathering. 12 months (listed units).
 *  - SPECIFIED_MF    Debt ETFs (LIQUIDBEES and the like). Units acquired on or
 *                    after 1-Apr-2023 are deemed short-term whatever the
 *                    holding period (s.50AA), taxed at slab.
 *  - FOREIGN_EQUITY  Shares listed outside India held by an Indian resident.
 *                    Unlisted in India, so 24 months; LTCG s.112 at 12.5%.
 */
export type TaxCategory = 'EQUITY' | 'NON_EQUITY' | 'SPECIFIED_MF' | 'FOREIGN_EQUITY';

/** An open (or partly consumed) parcel of shares, at one cost and one date. */
export interface OpenLot {
  ticker: string;
  /** Shares still unsold in this lot. */
  quantity: number;
  /** Per-share cost. Total cost is always quantity × unitCost — see splits. */
  unitCost: number;
  /**
   * When the holding period STARTS for this lot.
   *
   * Not merely provenance: this single field decides short vs. long term, and
   * therefore the tax rate. A split must preserve it (the clock does not restart
   * when shares subdivide); a bonus issue must NOT inherit it (those shares are
   * acquired on the bonus date and start their own clock).
   */
  acquiredOn: Date;
  /** True for zero-cost shares from a bonus issue. Carried into the gain row. */
  fromBonus: boolean;
  source: LotSource;
  /**
   * Converts a 31-Jan-2018 FMV quoted per ORIGINAL share into one per share of
   * this lot as it stands now: 1 ÷ the product of every split since purchase.
   *
   * The FMV is a historical quote, entered once per symbol as it traded that
   * day. A 1:2 split in 2021 halves what each surviving share is worth against
   * it; applying the raw quote would double the grandfathered cost and wipe
   * out a real gain.
   */
  fmvScale: number;
}

export type GainTerm = 'SHORT' | 'LONG' | 'INTRADAY';

/**
 * One depletion of one lot by one sale — a single line of the capital-gains
 * report, and the unit that ties to a broker statement.
 */
export interface RealizedGainRow {
  ticker: string;
  /** Shares taken out of this particular lot by this sale. */
  quantity: number;
  acquiredOn: Date;
  soldOn: Date;
  /** IST calendar days held. Display only: the TERM is decided in months. */
  holdingDays: number;
  term: GainTerm;
  taxCategory: TaxCategory;
  /** s.50AA: a specified-MF unit taxed as short-term whatever its age. */
  deemedShortTerm: boolean;
  /** Per-share figures, so the row reconciles by inspection. */
  costPerShare: number;
  proceedsPerShare: number;
  /** quantity × costPerShare, after any grandfathering substitution. */
  costBasis: number;
  /** quantity × proceedsPerShare. */
  proceeds: number;
  /** proceeds − costBasis. */
  gain: number;
  fromBonus: boolean;
  lotSource: LotSource;
  /** True when s.112A grandfathering raised the basis. See grandfatheredCost. */
  grandfathered: boolean;
  /** The actual cost before grandfathering, kept for the audit trail. */
  originalCostPerShare: number;
  /**
   * The lot falls under s.112A grandfathering: Indian listed equity, acquired
   * before 1-Feb-2018, sold long-term on or after 1-Apr-2018.
   */
  grandfatherEligible: boolean;
  /** FMV on 31-Jan-2018 per share of this lot (split-adjusted). Null when not applied. */
  fmvPerShare: number | null;
  /**
   * Grandfathering applies but no 31-Jan-2018 FMV is on file, so the row is
   * costed at actual cost — which can only OVERSTATE the gain. The UI must
   * ask for the figure rather than let the row pass as final.
   */
  fmvRequired: boolean;
}

export interface LotEngineResult {
  gains: RealizedGainRow[];
  /** Lots still open at the end of the replay — the unrealized side. */
  openLots: OpenLot[];
  /**
   * Sales that found no open lot to consume, in whole or in part.
   *
   * NOT silently dropped. A sale with no matching purchase means the ledger is
   * incomplete (the bulk import loaded holdings with no buy history, which is a
   * documented condition of this book — see flows.IMPORT_CUTOVER_DATE). Reporting
   * a gain computed against a basis we do not have would put a fabricated number
   * on a tax statement, so the shortfall is surfaced instead.
   */
  unmatchedSales: Array<{ ticker: string; quantity: number; date: Date; proceeds: number }>;
}

/* ── Calendar ──────────────────────────────────────────────────────────── */

const MS_PER_DAY = 24 * 60 * 60 * 1000;
/** IST is UTC+05:30 all year — no daylight saving to account for. */
const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

/** The IST calendar day an instant falls on, as a day number since the epoch. */
export function istDay(d: Date): number {
  return Math.floor((d.getTime() + IST_OFFSET_MS) / MS_PER_DAY);
}

/** The IST calendar day an instant falls on, as YYYY-MM-DD. */
export function istDayKey(d: Date): string {
  return new Date(istDay(d) * MS_PER_DAY).toISOString().slice(0, 10);
}

/**
 * Calendar days between two instants, counted on the IST calendar.
 *
 * Calendar-day based rather than millisecond based: the ledger mixes UTC
 * midnight and IST midnight stamps, and floor((b − a) / 1 day) across that mix
 * comes out a day short.
 */
export function holdingDaysBetween(acquiredOn: Date, soldOn: Date): number {
  return istDay(soldOn) - istDay(acquiredOn);
}

/**
 * The holding period, in months, beyond which a gain is long-term.
 *
 * The statutes speak in MONTHS, not days. s.2(42A) makes listed equity
 * short-term if "held for not more than twelve months", and foreign shares —
 * unlisted in India — not more than twenty-four. The two tests disagree with
 * a 365-day rule whenever a 29 February sits inside the window: 1-Mar-2023 to
 * 1-Mar-2024 is 366 days but exactly twelve months, so still short-term.
 *
 * Kept as separate entries because they are separate rules: a change to one
 * must not silently move the other.
 */
const LONG_TERM_MONTHS: Record<TaxCategory, number> = {
  EQUITY: 12,
  NON_EQUITY: 12,
  SPECIFIED_MF: 12,
  FOREIGN_EQUITY: 24,
};

/** The category an instrument falls in when the caller supplies none. */
export function defaultTaxCategory(market: Market): TaxCategory {
  return market === 'INDIA' ? 'EQUITY' : 'FOREIGN_EQUITY';
}

/** The same calendar date `months` later, clamped to month end (29-Feb + 12 → 28-Feb). */
function addMonthsKey(dayKey: string, months: number): string {
  const [y, m, d] = dayKey.split('-').map(Number);
  const targetMonth = m - 1 + months;
  const ty = y + Math.floor(targetMonth / 12);
  const tm = ((targetMonth % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(ty, tm + 1, 0)).getUTCDate();
  return new Date(Date.UTC(ty, tm, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

/**
 * Short or long, by the statutory month test: long only when the sale falls
 * AFTER the same calendar date `n` months on. Exactly twelve months is still
 * short-term ("not more than twelve months").
 */
export function classifyTerm(
  acquiredOn: Date,
  soldOn: Date,
  category: TaxCategory,
  /**
   * Mutual fund units held with the fund house are not listed, so outside
   * equity-oriented funds they take the twenty-four months of any unlisted
   * asset, where a listed gold or debt ETF takes twelve.
   */
  unlistedFund = false,
): Exclude<GainTerm, 'INTRADAY'> {
  const months = unlistedFund && category !== 'EQUITY' ? 24 : LONG_TERM_MONTHS[category];
  const threshold = addMonthsKey(istDayKey(acquiredOn), months);
  return istDayKey(soldOn) > threshold ? 'LONG' : 'SHORT';
}

/** s.50AA applies to specified-MF units acquired on or after this day. */
const SPECIFIED_MF_FROM = '2023-04-01';

/* ── Grandfathering ────────────────────────────────────────────────────── */

/**
 * Section 112A grandfathering — India only.
 *
 * For listed equity ACQUIRED before 1-Feb-2018 and sold on or after
 * 1-Apr-2018, the cost of acquisition is the HIGHER of the actual cost and the
 * fair market value on 31-Jan-2018 — but that substituted value is then CAPPED
 * at the sale consideration, so the rule can never manufacture a loss that did
 * not happen.
 *
 * Formally: cost = max(actual, min(FMV_31Jan2018, saleConsideration)).
 *
 * The cap is the half that is easy to miss. Without it, a share bought at ₹100,
 * peaking at ₹500 on 31-Jan-2018 and sold at ₹300 would report a ₹200 LOSS
 * against a real ₹200 GAIN — an error that flows straight onto a return.
 *
 * Applied per share, on the per-share figures, so it composes with a partial
 * lot depletion without further adjustment. Compared on IST calendar days, so
 * a purchase on 31-Jan-2018 qualifies whichever way its time was stamped.
 */
export const GRANDFATHER_ACQUIRED_BEFORE = '2018-02-01';
export const GRANDFATHER_SOLD_FROM = '2018-04-01';

/** Acquired and sold on the right sides of the s.112A grandfathering dates. */
export function grandfatherDatesApply(acquiredOn: Date, soldOn: Date): boolean {
  return (
    istDayKey(acquiredOn) < GRANDFATHER_ACQUIRED_BEFORE &&
    istDayKey(soldOn) >= GRANDFATHER_SOLD_FROM
  );
}

export function grandfatheredCost(
  actualCostPerShare: number,
  fmv31Jan2018: number | undefined,
  proceedsPerShare: number,
  acquiredOn: Date,
  soldOn: Date,
  market: Market,
): { costPerShare: number; grandfathered: boolean } {
  const eligible =
    market === 'INDIA' && fmv31Jan2018 !== undefined && grandfatherDatesApply(acquiredOn, soldOn);

  if (!eligible) return { costPerShare: actualCostPerShare, grandfathered: false };

  const substituted = Math.max(
    actualCostPerShare,
    Math.min(fmv31Jan2018!, proceedsPerShare),
  );

  return {
    costPerShare: substituted,
    grandfathered: substituted !== actualCostPerShare,
  };
}

/* ── Engine ────────────────────────────────────────────────────────────── */

export interface LotEngineOptions {
  market: Market;
  /**
   * ticker → fair market value per share on 31-Jan-2018, for s.112A, quoted
   * per share AS IT TRADED THAT DAY (the engine adjusts for later splits).
   * Absent entries leave the basis at actual cost and flag the row
   * `fmvRequired` rather than guess: a wrong FMV misstates the client's tax.
   */
  fmv31Jan2018?: Map<string, number>;
  /** ticker → tax category. Absent tickers take `defaultTaxCategory(market)`. */
  taxCategories?: Map<string, TaxCategory>;
}

/**
 * Per-share cost of a ledger row.
 *
 * `amount` is the authoritative total (it is what the cash calculations use), so
 * unit cost is derived from it rather than trusting `price`, which is nullable
 * and, on imported rows, frequently absent. Falling back to `price` only when
 * amount is unusable keeps a partially-populated row from producing a zero basis
 * — a zero basis makes the entire proceeds taxable, which is the direction that
 * hurts the client.
 */
function unitCostOf(row: LotLedgerRow, quantity: number): number {
  if (quantity <= 0) return 0;
  const fromAmount = Math.abs(row.amount) / quantity;
  if (Number.isFinite(fromAmount) && fromAmount > 0) return fromAmount;
  return row.price ?? 0;
}

/**
 * Same-day ordering rank.
 *
 * A corporate action dated the same day as a sale must be applied to the lots
 * BEFORE the sale consumes them, or the sale prices shares that had not yet
 * subdivided. Every acquisition — BUY, TRANSFER, BONUS, demerger allotment —
 * precedes every SELL of the day, which is also what lets a sale find the
 * day's purchases for intraday matching. Ties beyond that keep timestamp, then
 * input order (Array.sort is stable).
 */
const SAME_DAY_RANK: Record<string, number> = {
  SPLIT: 0,
  REVERSE_SPLIT: 0,
  BONUS: 1,
  BUY: 2,
  TRANSFER: 2,
  SELL: 3,
};

/**
 * A demerger's rows go first of all on their day, closing row before the
 * rows that reopen and allot — see `sameInstantRank` in flows.ts, which every
 * other replay uses for the same reason.
 */
function lotRank(row: LotLedgerRow): number {
  if (LOT_TRANSFER_TYPES.has(row.type)) return (row.quantity ?? 0) < 0 ? -2 : -1;
  return SAME_DAY_RANK[row.type] ?? 9;
}

/** A lot drained by repeated subtraction can land on 1e-15 rather than 0. */
function depleted(lot: OpenLot, taken: number): boolean {
  return lot.quantity <= Math.max(1e-9, taken * 1e-12);
}

/**
 * Replay a ledger through FIFO lots.
 */
export function replayLots(
  ledger: LotLedgerRow[],
  opts: LotEngineOptions,
): LotEngineResult {
  const { market, fmv31Jan2018, taxCategories } = opts;
  const categoryOf = (ticker: string): TaxCategory =>
    taxCategories?.get(ticker) ?? defaultTaxCategory(market);

  // IST day first, so a UTC-midnight BUY and an IST-midnight SELL of the same
  // trading day meet in the right order; then rank; then the instant.
  const sorted = [...ledger].sort((a, b) => {
    const byDay = istDay(a.date) - istDay(b.date);
    if (byDay !== 0) return byDay;
    const byRank = lotRank(a) - lotRank(b);
    if (byRank !== 0) return byRank;
    return a.date.getTime() - b.date.getTime();
  });

  /** ticker → open lots, oldest first. FIFO consumes from the front. */
  const book = new Map<string, OpenLot[]>();
  const gains: RealizedGainRow[] = [];
  const unmatchedSales: LotEngineResult['unmatchedSales'] = [];

  const lotsFor = (ticker: string): OpenLot[] => {
    const existing = book.get(ticker);
    if (existing) return existing;
    const created: OpenLot[] = [];
    book.set(ticker, created);
    return created;
  };

  /** One gain row for `taken` shares of `lot`, sold by `row`. */
  const realize = (
    lot: OpenLot,
    taken: number,
    row: LotLedgerRow,
    proceedsPerShare: number,
    intraday: boolean,
  ): void => {
    const ticker = lot.ticker;
    const category = categoryOf(ticker);

    let term: GainTerm;
    let deemedShortTerm = false;
    if (intraday) {
      term = 'INTRADAY';
    } else if (category === 'SPECIFIED_MF' && istDayKey(lot.acquiredOn) >= SPECIFIED_MF_FROM) {
      term = 'SHORT';
      deemedShortTerm = true;
    } else {
      term = classifyTerm(lot.acquiredOn, row.date, category, isMutualFundSymbol(ticker));
    }

    // s.112A grandfathering: Indian listed equity, long-term, on the right
    // sides of the 2018 dates. A short-term or non-equity lot never qualifies.
    const grandfatherEligible =
      market === 'INDIA' &&
      category === 'EQUITY' &&
      term === 'LONG' &&
      grandfatherDatesApply(lot.acquiredOn, row.date);
    const quotedFmv = grandfatherEligible ? fmv31Jan2018?.get(ticker) : undefined;
    const fmvPerShare = quotedFmv !== undefined ? quotedFmv * lot.fmvScale : null;

    const { costPerShare, grandfathered } = grandfatheredCost(
      lot.unitCost,
      fmvPerShare ?? undefined,
      proceedsPerShare,
      lot.acquiredOn,
      row.date,
      market,
    );

    const costBasis = costPerShare * taken;
    const proceeds = proceedsPerShare * taken;

    gains.push({
      ticker,
      quantity: taken,
      acquiredOn: lot.acquiredOn,
      soldOn: row.date,
      holdingDays: holdingDaysBetween(lot.acquiredOn, row.date),
      term,
      taxCategory: category,
      deemedShortTerm,
      costPerShare,
      proceedsPerShare,
      costBasis,
      proceeds,
      gain: proceeds - costBasis,
      fromBonus: lot.fromBonus,
      lotSource: lot.source,
      grandfathered,
      originalCostPerShare: lot.unitCost,
      grandfatherEligible,
      fmvPerShare,
      fmvRequired: grandfatherEligible && fmvPerShare === null,
    });
  };

  for (const row of sorted) {
    if (!row.ticker) continue;
    const ticker = row.ticker;
    const qty = row.quantity ?? 0;

    // A TRANSFER in is an acquisition like any other: it opens a lot at its
    // stated cost. Excluded from CASH flows (it moves no money) but very much
    // included here, because the shares it brought in have a basis and a date.
    if ((row.type === 'BUY' || row.type === 'TRANSFER') && qty > 0) {
      lotsFor(ticker).push({
        ticker,
        quantity: qty,
        unitCost: unitCostOf(row, qty),
        acquiredOn: row.date,
        fromBonus: false,
        source: row.type === 'BUY' ? 'BUY' : 'TRANSFER',
        fmvScale: 1,
      });
      continue;
    }

    /**
     * A split multiplies the share count and leaves TOTAL cost untouched, so the
     * per-share cost falls by the same ratio. Applied per lot, and each lot KEEPS
     * its original acquisition date: subdividing a share does not restart its
     * holding period. Treating split shares as newly acquired would reclassify a
     * long-term holding as short-term and roughly double the rate.
     *
     * `quantity` is the signed share DELTA, as StockSplitProcessor writes it
     * and as reconstruction, ledger-replay and flows.shareDelta read it: a
     * 2-for-1 on 39.931 shares is stored as +39.931, a 1-for-10 reverse split
     * on 100 as −90. The multiplier is therefore (held + delta) ÷ held,
     * measured on the lots open at that moment. (This engine once read the
     * column as the ratio itself, which turned that APH split into a 40.9×
     * multiplication of every lot.)
     */
    if ((row.type === 'SPLIT' || row.type === 'REVERSE_SPLIT') && qty !== 0) {
      const lots = lotsFor(ticker);
      const held = lots.reduce((s, l) => s + l.quantity, 0);
      const factor = held > 1e-9 ? (held + qty) / held : 0;
      if (factor > 0) {
        for (const lot of lots) {
          lot.quantity *= factor;
          lot.unitCost /= factor;
          lot.fmvScale /= factor;
        }
      }
      continue;
    }

    /**
     * A bonus issue hands over shares at NO cost, and — unlike a split — those
     * shares are acquired ON THE BONUS DATE. They start their own holding-period
     * clock, so they open a distinct zero-cost lot rather than diluting the
     * parent lots' basis.
     *
     * This is the case a naive implementation gets wrong in the client's
     * disfavour twice over: fold bonus shares into the parent lot and they
     * inherit an older date (understating tax on a quick sale), while spreading
     * the parent's cost across them understates the gain on the parent.
     *
     * `quantity` is the number of bonus shares received.
     */
    if (row.type === 'BONUS' && qty > 0) {
      lotsFor(ticker).push({
        ticker,
        quantity: qty,
        unitCost: 0,
        acquiredOn: row.date,
        fromBonus: true,
        source: 'BONUS',
        fmvScale: 1,
      });
      continue;
    }

    /**
     * A demerger moves lots without a sale. Its closing row takes the parent's
     * pre-demerger lots out (oldest first, like a sale, but realising nothing:
     * no consideration was received). Its reopening and allotment rows each
     * put one lot back, at the cost apportioned to it and dated from the
     * ORIGINAL purchase. The record date is when the shares appeared, not when
     * the holding period began, and treating it as the start would turn every
     * long-term lot into a short-term one.
     */
    if (LOT_TRANSFER_TYPES.has(row.type) && qty < 0) {
      const lots = lotsFor(ticker);
      let remaining = -qty;
      while (remaining > 1e-9 && lots.length > 0) {
        const taken = Math.min(remaining, lots[0].quantity);
        lots[0].quantity -= taken;
        remaining -= taken;
        if (depleted(lots[0], taken)) lots.shift();
      }
      continue;
    }

    if (LOT_TRANSFER_TYPES.has(row.type) && qty > 0) {
      // Placed by ACQUISITION date, not appended: a carried-over lot bought in
      // 2024 is older than a 2026 purchase already in the queue (an ex-date
      // trade stamped at IST midnight replays just before the scheme's rows),
      // and FIFO must sell it first.
      //
      // fmvScale stays 1: a demerged lot's 31-Jan-2018 FMV is the APPORTIONED
      // figure for the symbol it now trades under, entered as such.
      const lots = lotsFor(ticker);
      const acquiredOn = row.acquisitionDate ?? row.date;
      const at = lots.findIndex((l) => l.acquiredOn.getTime() > acquiredOn.getTime());
      lots.splice(at === -1 ? lots.length : at, 0, {
        ticker,
        quantity: qty,
        unitCost: Math.abs(row.costBasis ?? 0) / qty,
        acquiredOn,
        fromBonus: false,
        source: row.type.startsWith('DEMERGER') ? 'DEMERGER' : 'TRANSFER',
        fmvScale: 1,
      });
      continue;
    }

    if (row.type === 'SELL' && qty > 0) {
      const lots = lotsFor(ticker);
      const proceedsPerShare = unitCostOf(row, qty);
      const saleDay = istDay(row.date);
      let remaining = qty;

      // 1. Intraday: square off the same day's PURCHASES first, oldest of the
      //    day first. Same-day lots sit at the back of the queue (everything
      //    in front is older), so this walks it without disturbing FIFO order.
      for (let i = 0; i < lots.length && remaining > 1e-9; ) {
        const lot = lots[i];
        if (lot.source !== 'BUY' || istDay(lot.acquiredOn) !== saleDay) {
          i += 1;
          continue;
        }
        const taken = Math.min(remaining, lot.quantity);
        realize(lot, taken, row, proceedsPerShare, true);
        lot.quantity -= taken;
        remaining -= taken;
        if (depleted(lot, taken)) lots.splice(i, 1);
        else i += 1;
      }

      // 2. Delivery: drain the oldest lot, then the next, until the sale is filled.
      while (remaining > 1e-9 && lots.length > 0) {
        const lot = lots[0];
        const taken = Math.min(remaining, lot.quantity);
        realize(lot, taken, row, proceedsPerShare, false);
        lot.quantity -= taken;
        remaining -= taken;

        // The epsilon is relative to the lot's own size so it holds for both
        // 10-share and 10,000,000-share parcels.
        if (depleted(lot, taken)) lots.shift();
      }

      // Whatever the open lots could not cover has no basis we can defend.
      if (remaining > 1e-9) {
        unmatchedSales.push({
          ticker,
          quantity: remaining,
          date: row.date,
          proceeds: proceedsPerShare * remaining,
        });
      }
    }
  }

  const openLots = [...book.values()].flat().filter((l) => l.quantity > 1e-9);

  return { gains, openLots, unmatchedSales };
}

/** Total realized gain — the FIFO replacement for the average-cost figure. */
export function totalRealizedGain(gains: RealizedGainRow[]): number {
  return gains.reduce((s, g) => s + g.gain, 0);
}
