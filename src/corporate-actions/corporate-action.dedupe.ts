/**
 * Deduplication, source merging and conflict detection — PART 7, 32 and 33.
 *
 * The problem this file solves: the same APH 2-for-1 split arrives from FMP on
 * Monday and from an SEC filing on Tuesday. Those must become ONE corporate
 * action carrying TWO sources. Two rows would mean two processing runs, and
 * the second would double the client's shares — the idempotency key on the
 * ledger stops that from corrupting a book, but only by failing loudly, and a
 * failed run at 2am is a worse outcome than never creating the duplicate.
 *
 * Pure functions throughout, for the same reason as ratio.ts: "are these the
 * same event?" is a judgement that should be provable in a unit test.
 */
import { createHash } from 'crypto';
import type { CorporateActionType } from '@prisma/client';
import { agrees } from '../common/decimal';
import { shareMultiplier } from './ratio';
import {
  NormalizedCorporateAction,
  SOURCE_TIERS,
  SourceConflict,
  SourceReference,
  SourceTier,
} from './corporate-action.types';

/**
 * The identity fields, per PART 7: symbol, action type, record date, effective
 * date, and the ratio.
 *
 * ── Why dates are bucketed to the day ──────────────────────────────────────
 * Feeds report dates as bare ISO days, as midnight UTC, or as midnight in the
 * exchange's own timezone. Hashing a raw Date would make 2026-09-03T00:00:00Z
 * and 2026-09-03T04:30:00+05:30 different events despite being the same day.
 * Truncating to YYYY-MM-DD in UTC is what makes the key stable across feeds.
 *
 * ── Why the ratio is rounded ───────────────────────────────────────────────
 * One provider sends 0.3333333333, another 0.33333333333333. Rounded to 6
 * decimals both become 0.333333 — tighter than any real ratio needs and loose
 * enough to survive a provider's float formatting.
 *
 * ── Why recordDate is optional in the key ──────────────────────────────────
 * Many feeds omit it. Including a missing value as the literal string 'none'
 * rather than skipping the field keeps the key positional, so an action WITH a
 * record date never collides with one that lacks it — those genuinely might be
 * different events, and merging them would be worse than duplicating them.
 */
export function fingerprintOf(
  action: Pick<
    NormalizedCorporateAction,
    'symbol' | 'actionType' | 'recordDate' | 'effectiveDate' | 'oldRatio' | 'newRatio'
  >,
): string {
  const parts = [
    action.symbol.trim().toUpperCase(),
    action.actionType,
    dayKey(action.recordDate),
    dayKey(action.effectiveDate),
    ratioKey(action.oldRatio),
    ratioKey(action.newRatio),
  ];

  // Hashed rather than stored as a readable composite so the value is a fixed
  // 32 chars whatever the symbol length, which keeps the unique index small.
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32);
}

function dayKey(date: Date | null | undefined): string {
  if (!date || Number.isNaN(date.getTime())) return 'none';
  return date.toISOString().slice(0, 10);
}

function ratioKey(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'none';
  return value.toFixed(6);
}

/**
 * Types for which the ex-date identifies the event when sources disagree on
 * the other dates.
 *
 * A dividend's effective date is its pay date when the source has one (FMP)
 * and its ex-date when it does not (Yahoo). Two reports of one dividend then
 * fingerprint differently, and they are weeks apart, which is well outside
 * the validator's ±3-day duplicate check. The ex-date is the one date every
 * source reports, and a security has one distribution of a given type per
 * ex-date.
 */
export const EX_DATE_IDENTIFIED: ReadonlySet<CorporateActionType> = new Set([
  'DIVIDEND',
  'SPECIAL_DIVIDEND',
  'CASH_DISTRIBUTION',
  'RETURN_OF_CAPITAL',
  'STOCK_SPLIT',
  'REVERSE_SPLIT',
  'BONUS_ISSUE',
  'STOCK_DIVIDEND',
] as CorporateActionType[]);

const DAY_MS = 24 * 60 * 60 * 1000;
const IST_OFFSET_MS = 330 * 60 * 1000;

/**
 * Every stored instant that means the same calendar day as `date`, for a query.
 *
 * Date-only values are stored either at UTC midnight or at IST midnight (18:30Z
 * the evening before). The range runs from IST midnight to just before the next
 * IST midnight, so it contains both encodings of the day and neither encoding
 * of the days on either side.
 */
export function sameDayRange(date: Date): { gte: Date; lt: Date } {
  const day = new Date(date.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  const utcMidnight = Date.parse(`${day}T00:00:00.000Z`);
  return {
    gte: new Date(utcMidnight - IST_OFFSET_MS),
    lt: new Date(utcMidnight + DAY_MS - IST_OFFSET_MS),
  };
}

/** How close two figures must be to count as the same one. */
export const FIGURE_TOLERANCE = 0.005;

/** Cash dividends by either name, and everything that multiplies a share count. */
const CASH_FAMILY: CorporateActionType[] = ['DIVIDEND', 'SPECIAL_DIVIDEND'];
export const RATIO_FAMILY: CorporateActionType[] = ['STOCK_SPLIT', 'REVERSE_SPLIT', 'BONUS_ISSUE', 'STOCK_DIVIDEND'];

/** Types another source may have filed the same event under. */
export function typesThatMatch(type: CorporateActionType): CorporateActionType[] {
  return [CASH_FAMILY, RATIO_FAMILY].find((family) => family.includes(type)) ?? [type];
}

/** A rename has no ex-date anyone agrees on; sources date it days apart. */
const EVENT_WINDOW_DAYS: Partial<Record<CorporateActionType, number>> = { TICKER_CHANGE: 7 };
export const eventWindowDays = (type: CorporateActionType): number => EVENT_WINDOW_DAYS[type] ?? 1;

const calendarDay = (d: Date): number => Math.floor((d.getTime() + IST_OFFSET_MS) / DAY_MS);
/** Whole calendar days between two date-only values, whichever midnight each was stored at. */
export const dayGap = (a: Date, b: Date): number => Math.abs(calendarDay(a) - calendarDay(b));

type EventFigures = {
  actionType: CorporateActionType;
  exDate?: Date | null;
  effectiveDate: Date;
  oldRatio?: number | null;
  newRatio?: number | null;
  cashAmount?: number | null;
  newSymbol?: string | null;
};

/** Whether two reports give the same figure. Null when either gives none. */
function figuresAgree(a: EventFigures, b: EventFigures): boolean | null {
  if (RATIO_FAMILY.includes(a.actionType)) {
    const [x, y] = [a, b].map((e) => shareMultiplier(e.actionType, e.oldRatio, e.newRatio));
    return x === null || y === null ? null : agrees(x, y, FIGURE_TOLERANCE);
  }
  if (a.actionType === 'TICKER_CHANGE') {
    return a.newSymbol && b.newSymbol ? a.newSymbol.toUpperCase() === b.newSymbol.toUpperCase() : null;
  }
  if (a.cashAmount == null || b.cashAmount == null) return null;
  return agrees(a.cashAmount, b.cashAmount, FIGURE_TOLERANCE);
}

/**
 * The stored event a report describes, out of the same symbol's events.
 *
 * Same ex-date to within a day, because feeds disagree by one. Under the same
 * type that is enough: if the figures differ it is one event with a conflict,
 * which a person resolves. Under a DIFFERENT type of the same family the
 * figures must agree too. Yahoo files a 1:1 bonus as a 2-for-1 split, and
 * those are one event; a split and a bonus that both went ex that day are two.
 */
export function findSameEvent<T extends EventFigures>(candidates: readonly T[], incoming: EventFigures): T | null {
  const dateOf = (e: EventFigures) => e.exDate ?? e.effectiveDate;
  const ranked = candidates
    .filter((c) => typesThatMatch(incoming.actionType).includes(c.actionType))
    .map((c) => ({ c, gap: dayGap(dateOf(c), dateOf(incoming)), same: c.actionType === incoming.actionType, agree: figuresAgree(c, incoming) }))
    .filter(({ gap, same, agree }) => gap <= eventWindowDays(incoming.actionType) && (same ? incoming.actionType !== 'TICKER_CHANGE' || agree !== false : agree === true))
    .sort((a, b) => Number(b.agree === true) - Number(a.agree === true) || Number(b.same) - Number(a.same) || a.gap - b.gap);
  return ranked[0]?.c ?? null;
}

/**
 * Whether two normalised actions describe the same real-world event.
 *
 * Fingerprint equality is the primary test. The looser `nearDuplicate` below
 * exists because feeds disagree by a day or two on which date is the "ex" and
 * which the "effective" — a fingerprint match is proof, but a miss is not
 * proof of difference.
 */
export function isSameEvent(
  a: NormalizedCorporateAction,
  b: NormalizedCorporateAction,
): boolean {
  return fingerprintOf(a) === fingerprintOf(b);
}

/**
 * A softer match for actions the fingerprint would separate: same symbol, same
 * type, and an effective date within `toleranceDays`.
 *
 * Used ONLY to raise a review flag, never to merge automatically. Two splits
 * of the same stock three days apart are almost certainly one event reported
 * twice — but "almost certainly" is not a licence to silently combine them,
 * because the failure mode (dropping a real second action) is invisible.
 */
export function isNearDuplicate(
  a: NormalizedCorporateAction,
  b: NormalizedCorporateAction,
  toleranceDays = 3,
): boolean {
  if (a.symbol.trim().toUpperCase() !== b.symbol.trim().toUpperCase()) return false;
  if (a.actionType !== b.actionType) return false;

  const gap = Math.abs(a.effectiveDate.getTime() - b.effectiveDate.getTime());
  return gap <= toleranceDays * 24 * 60 * 60 * 1000;
}

/** Ranks a tier for priority comparison; unknown tiers sort last. */
export function tierRank(tier: SourceTier): number {
  return SOURCE_TIERS[tier]?.rank ?? 99;
}

/**
 * The best tier a stored confidence score could have come from. Only for a
 * row written outside ingest() (a repair script, say) that never recorded its
 * sources: 100 reads as COMPANY_IR, 90 as PRIMARY_API.
 */
export function tierForScore(score: number): SourceTier {
  const byRank = (Object.entries(SOURCE_TIERS) as Array<[SourceTier, { rank: number; confidence: number }]>)
    .sort((a, b) => a[1].rank - b[1].rank);
  return byRank.find(([, t]) => t.confidence <= score)?.[0] ?? 'UNVERIFIED';
}

/** True when `candidate` outranks `incumbent` and should become the primary source. */
export function outranks(candidate: SourceTier, incumbent: SourceTier): boolean {
  return tierRank(candidate) < tierRank(incumbent);
}

/**
 * Builds the SourceReference for one provider's report.
 *
 * `payload` captures the figures that source reported, which is what makes a
 * later conflict describable field-by-field instead of as a bare boolean.
 */
export function toSourceReference(action: NormalizedCorporateAction): SourceReference {
  return {
    source: action.source,
    tier: action.tier,
    url: action.sourceUrl ?? null,
    reference: action.sourceReference ?? null,
    fetchedAt: new Date().toISOString(),
    payload: {
      actionType: action.actionType,
      oldRatio: action.oldRatio ?? null,
      newRatio: action.newRatio ?? null,
      // What the ratio does to a share count, so a split and a bonus that
      // describe the same event can be compared.
      multiplier: shareMultiplier(action.actionType, action.oldRatio, action.newRatio),
      cashAmount: action.cashAmount ?? null,
      // Yahoo gives no record date; its adapter repeats the ex-date. That must
      // not read as a disagreement with a source that knows the real one.
      recordDate: action.source === 'yahoo' ? null : action.recordDate?.toISOString() ?? null,
      exDate: action.exDate?.toISOString() ?? null,
      // A cash distribution's effective date IS its pay date. A source with no
      // pay date falls back to the ex-date, which says nothing about when the
      // cash lands, so it is left out rather than read as a disagreement with
      // a source that knows (Yahoo's ex-date against FMP's pay date).
      effectiveDate:
        CASH_TYPES.has(action.actionType) && !action.paymentDate
          ? null
          : action.effectiveDate.toISOString(),
      paymentDate: action.paymentDate?.toISOString() ?? null,
      newSymbol: action.newSymbol ?? null,
    },
  };
}

/**
 * Merges a newly-fetched report into the sources already recorded (PART 7).
 *
 * Rules:
 *  - A source that has reported before is REPLACED by its newer report, not
 *    appended twice — otherwise a nightly scheduler grows the array without
 *    bound.
 *  - The array is kept sorted by tier, so `sources[0]` is always the primary
 *    and the UI's "Primary / Secondary" labels need no extra logic.
 */
export function mergeSources(
  existing: SourceReference[],
  incoming: SourceReference,
): SourceReference[] {
  const others = existing.filter((s) => s.source !== incoming.source);
  return [...others, incoming].sort((a, b) => tierRank(a.tier) - tierRank(b.tier));
}

/**
 * Fields that must agree between sources for an action to process
 * automatically. A disagreement on any of these is a DATA_CONFLICT (PART 32).
 *
 * Deliberately excludes announcementDate and company name: providers routinely
 * differ on when a thing was "announced" and on whether a company is called
 * "Amphenol Corp" or "Amphenol Corporation", and neither changes a single
 * share of anyone's position. Flagging those would train the desk to dismiss
 * conflict warnings, which is worse than not raising them.
 */
const MATERIAL_FIELDS = ['cashAmount', 'recordDate', 'effectiveDate', 'newSymbol'] as const;

/**
 * Compares every source's reported payload and returns the fields they
 * disagree on.
 *
 * A field is only compared where at least two sources actually reported it —
 * one source having a record date and another leaving it null is INCOMPLETE
 * data, not CONFLICTING data, and conflating the two would block processing on
 * half the feed's normal output.
 */
export function detectConflicts(sources: SourceReference[]): SourceConflict[] {
  if (sources.length < 2) return [];

  const conflicts: SourceConflict[] = [];

  // Ratios are compared by what they do to a share count: 1:2 and 5:10 agree,
  // and so do a 1:1 bonus and a 2-for-1 split.
  const ratios = sources
    .map((s) => ({ source: s.source, payload: s.payload ?? {}, multiplier: multiplierOf(s) }))
    .filter((r): r is typeof r & { multiplier: number } => r.multiplier !== null);
  if (ratios.some((r) => !agrees(r.multiplier, ratios[0].multiplier, FIGURE_TOLERANCE))) {
    const sameBase = ratios.every((r) => r.payload.oldRatio === ratios[0].payload.oldRatio);
    conflicts.push({
      field: 'newRatio',
      values: ratios.map((r) => ({ source: r.source, value: sameBase ? r.payload.newRatio : `${r.multiplier}×` })),
    });
  }

  for (const field of MATERIAL_FIELDS) {
    const reported = sources
      .map((s) => ({ source: s.source, value: s.payload?.[field] ?? null }))
      .filter((entry) => entry.value !== null && entry.value !== undefined);

    if (reported.length < 2) continue;

    if (reported.some((entry) => !sameValue(entry.value, reported[0].value))) {
      conflicts.push({ field, values: reported });
    }
  }

  return conflicts;
}

/** A source's multiplier. Reports stored before the field existed were all splits. */
function multiplierOf(s: SourceReference): number | null {
  const p = s.payload ?? {};
  if (typeof p.multiplier === 'number') return p.multiplier;
  return shareMultiplier((p.actionType as CorporateActionType) ?? 'STOCK_SPLIT', p.oldRatio as number, p.newRatio as number);
}

/** Numbers within 0.5% and dates within a day are the same report, differently rounded. */
function sameValue(a: unknown, b: unknown): boolean {
  if (typeof a === 'number' && typeof b === 'number') return agrees(a, b, FIGURE_TOLERANCE);
  if (typeof a === 'string' && typeof b === 'string' && ISO_DATE.test(a) && ISO_DATE.test(b)) {
    return dayGap(new Date(a), new Date(b)) <= 1;
  }
  return comparableValue(a) === comparableValue(b);
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}/;

/** True when a source has sent again exactly what is already on file, so there is nothing to record. */
export function isRepeat(stored: readonly SourceReference[], incoming: SourceReference): boolean {
  const prior = stored.find((s) => s.source === incoming.source);
  if (!prior) return false;
  const figures = (s: SourceReference) => JSON.stringify(Object.entries(s.payload ?? {}).sort(([a], [b]) => a.localeCompare(b)));
  return figures(prior) === figures(incoming);
}

/** Recorded because our own holdings imply it, not because anyone reported it. */
const INFERRED_SOURCES = new Set(['snapshot_inferred']);
/** How many independent sources reported an event. */
export const reportingSources = (sources: readonly SourceReference[]): number =>
  new Set(sources.map((s) => s.source).filter((s) => !INFERRED_SOURCES.has(s))).size;

/**
 * Normalises a value for equality comparison.
 *
 * Dates collapse to their UTC day for the same reason the fingerprint does,
 * and numbers to 6 decimals — otherwise 2 and 2.0000000001 read as a conflict
 * and every action from two providers would land in the review queue.
 */
function comparableValue(value: unknown): string {
  if (value === null || value === undefined) return 'none';
  if (typeof value === 'number') return value.toFixed(6);
  if (typeof value === 'string') {
    // An ISO timestamp compares by day; anything else by its trimmed self.
    const asDate = Date.parse(value);
    if (!Number.isNaN(asDate) && /^\d{4}-\d{2}-\d{2}/.test(value)) {
      return new Date(asDate).toISOString().slice(0, 10);
    }
    return value.trim().toUpperCase();
  }
  return String(value);
}

/**
 * PART 33's confidence score.
 *
 * Starts from the best source's tier and then DEDUCTS for the things that make
 * a well-sourced action still risky to process blind:
 *
 *  - an unresolved conflict caps the score at 50, well under any sane
 *    threshold, so PART 32's "do not automatically process" is enforced by the
 *    number as well as by the explicit `hasConflict` flag. Belt and braces,
 *    because this is the failure that corrupts holdings.
 *  - a missing ratio on a ratio-driven action is a 30-point deduction: the
 *    processor cannot run without it, so it should never approach the
 *    threshold.
 *  - a missing effective or record date costs 10 each.
 *
 * Corroboration ADDS 5 (capped at 100) when two independent sources agree, and
 * never leaves the score below 90: two free feeds that agree are stronger
 * evidence than one paid one.
 */
export function calculateConfidence(input: {
  sources: SourceReference[];
  actionType: CorporateActionType;
  oldRatio?: number | null;
  newRatio?: number | null;
  cashAmount?: number | null;
  recordDate?: Date | null;
  effectiveDate?: Date | null;
  conflicts?: SourceConflict[];
}): number {
  if (input.sources.length === 0) return 0;

  const best = input.sources.reduce((lowest, s) =>
    tierRank(s.tier) < tierRank(lowest.tier) ? s : lowest,
  );

  let score = SOURCE_TIERS[best.tier]?.confidence ?? 40;

  if (reportingSources(input.sources) >= 2 && (input.conflicts?.length ?? 0) === 0) {
    score = Math.min(100, Math.max(score + 5, 90));
  }

  if (RATIO_TYPES.has(input.actionType)) {
    const usable =
      Number.isFinite(input.oldRatio ?? NaN) &&
      Number.isFinite(input.newRatio ?? NaN) &&
      (input.oldRatio ?? 0) > 0 &&
      (input.newRatio ?? 0) > 0;
    if (!usable) score -= 30;
  }

  if (CASH_TYPES.has(input.actionType) && !Number.isFinite(input.cashAmount ?? NaN)) {
    score -= 30;
  }

  if (!input.effectiveDate) score -= 10;
  if (!input.recordDate && ENTITLEMENT_TYPES.has(input.actionType)) score -= 10;

  if ((input.conflicts?.length ?? 0) > 0) score = Math.min(score, 50);

  return Math.max(0, Math.min(100, Math.round(score)));
}

/** Action types whose processing depends on a ratio. */
export const RATIO_TYPES: ReadonlySet<CorporateActionType> = new Set([
  'STOCK_SPLIT',
  'REVERSE_SPLIT',
  'BONUS_ISSUE',
  'STOCK_DIVIDEND',
  'RIGHTS_ISSUE',
  'SPIN_OFF',
] as CorporateActionType[]);

/** Action types whose processing depends on a per-share cash figure. */
export const CASH_TYPES: ReadonlySet<CorporateActionType> = new Set([
  'DIVIDEND',
  'SPECIAL_DIVIDEND',
  'CASH_DISTRIBUTION',
  'RETURN_OF_CAPITAL',
] as CorporateActionType[]);

/**
 * Action types where WHO holds the shares on a given date determines who gets
 * paid — so a missing record date is materially worse than for, say, a ticker
 * change.
 */
export const ENTITLEMENT_TYPES: ReadonlySet<CorporateActionType> = new Set([
  'DIVIDEND',
  'SPECIAL_DIVIDEND',
  'BONUS_ISSUE',
  'STOCK_DIVIDEND',
  'RIGHTS_ISSUE',
  'SPIN_OFF',
  'CASH_DISTRIBUTION',
  'RETURN_OF_CAPITAL',
  'DEMERGER',
] as CorporateActionType[]);
