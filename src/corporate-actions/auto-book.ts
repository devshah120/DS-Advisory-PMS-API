/**
 * Which actions the daily run may book on its own (user decision, 2026-12-24).
 *
 * Ordinary cash dividends, and splits that a second source or the market's own
 * price move confirms. Everything else waits in the Corporate Actions Hub for
 * a person to press Apply, because it either depends on a choice each client
 * made (rights, buybacks), or on terms no free feed carries (a demerger's cost
 * split, a merger's cash part).
 *
 * This replaces the rule of 2026-11-18, under which every due action booked
 * itself once it scored high enough.
 */
import type { CorporateAction } from '@prisma/client';
import { dayGap, RATIO_FAMILY, reportingSources } from './corporate-action.dedupe';
import { SourceReference } from './corporate-action.types';

/** A dividend reported by Yahoo alone scores 75, and Yahoo covers most of the book. */
export const DIVIDEND_MINIMUM_CONFIDENCE = 75;

export type AutoBookVerdict =
  | { book: true }
  /** Book it if the ex-date price move agrees with the ratio. */
  | { book: 'IF_PRICE_CONFIRMS' }
  | { book: false; reason: string };

type Candidate = Pick<
  CorporateAction,
  'id' | 'actionType' | 'exDate' | 'effectiveDate' | 'hasConflict' | 'conflicts' | 'confidenceScore' | 'sources' | 'details' | 'currency' | 'market' | 'status'
>;

const no = (reason: string): AutoBookVerdict => ({ book: false, reason });
const detail = (a: Pick<CorporateAction, 'details'>, key: string): unknown => (a.details as Record<string, unknown> | null)?.[key];

/** Why an action needs a person, in the words the review queue shows. Null when nothing is wrong with it. */
export function reviewReason(action: Pick<Candidate, 'hasConflict' | 'conflicts' | 'details'>): string | null {
  if (action.hasConflict) return 'Sources disagree';
  const flagged = detail(action, 'needsReview');
  if (typeof flagged === 'string' && flagged) return flagged;
  // A conflict a person settled stays theirs to apply.
  if (Array.isArray(action.conflicts) && action.conflicts.length > 0) return 'Sources disagreed; settled by hand';
  return null;
}

/** `siblings` are the same security's other live actions. */
export function autoBookVerdict(action: Candidate, siblings: readonly Candidate[]): AutoBookVerdict {
  const reason = reviewReason(action);
  if (reason) return no(reason);

  if (action.actionType === 'DIVIDEND') {
    const kind = detail(action, 'distributionType');
    if (kind && kind !== 'recurring' && kind !== 'unknown') return no(`A ${kind} dividend`);
    const book = action.market === 'INDIA' ? 'INR' : 'USD';
    if (action.currency && action.currency !== book) return no(`Declared in ${action.currency}, not ${book}`);
    if (action.confidenceScore < DIVIDEND_MINIMUM_CONFIDENCE) return no(`Confidence ${action.confidenceScore} is below ${DIVIDEND_MINIMUM_CONFIDENCE}`);
    return { book: true };
  }

  if (action.actionType === 'STOCK_SPLIT' || action.actionType === 'REVERSE_SPLIT') {
    const on = action.exDate ?? action.effectiveDate;
    const sibling = siblings.find((s) => s.id !== action.id && RATIO_FAMILY.includes(s.actionType) && dayGap(s.exDate ?? s.effectiveDate, on) <= 1);
    if (sibling) return no('Another split or bonus has the same ex-date');
    const sources = Array.isArray(action.sources) ? (action.sources as unknown as SourceReference[]) : [];
    return reportingSources(sources) >= 2 ? { book: true } : { book: 'IF_PRICE_CONFIRMS' };
  }

  return no('Applied by hand');
}
