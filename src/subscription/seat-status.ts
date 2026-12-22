import { Role, SubscriptionStatus } from '@prisma/client';

/**
 * The roles that hold a billable seat. An RM / Analyst holds none: they work
 * under an Advisor's seat, and SeatLockInterceptor locks them when that seat
 * lapses (see RIDES_PRINCIPAL_SEAT). Every other login is never locked.
 */
export const SEAT_ROLES: ReadonlySet<string> = new Set([Role.PORTFOLIO_MANAGER]);

/** Roles whose access follows their principal's seat rather than one of their own. */
export const RIDES_PRINCIPAL_SEAT: ReadonlySet<string> = new Set([Role.RESEARCH_ANALYST]);

/** The states that close the app: no trial left, no paid period left, or switched off. */
const LOCKED: ReadonlySet<SubscriptionStatus> = new Set([
  SubscriptionStatus.EXPIRED,
  SubscriptionStatus.PAST_DUE,
  SubscriptionStatus.CANCELLED,
]);

export interface SeatDates {
  subscriptionStatus: SubscriptionStatus | null;
  trialEndsAt: Date | null;
  currentPeriodEnd: Date | null;
}

/**
 * The status the dates actually imply.
 *
 * The stored status is the last one written, so a trial that ran out overnight
 * still reads TRIALING until something rewrites it. Deriving it here on every
 * read means no sweep job has to run for a seat to lock on time.
 *
 * CANCELLED is an administrative decision and outranks any date.
 */
export function effectiveSeatStatus(u: SeatDates, now = new Date()): SubscriptionStatus | null {
  if (!u.subscriptionStatus) return null;
  if (u.subscriptionStatus === SubscriptionStatus.CANCELLED) return u.subscriptionStatus;
  if (u.subscriptionStatus === SubscriptionStatus.TRIALING) {
    return u.trialEndsAt && u.trialEndsAt.getTime() < now.getTime()
      ? SubscriptionStatus.EXPIRED
      : SubscriptionStatus.TRIALING;
  }
  if (u.subscriptionStatus === SubscriptionStatus.ACTIVE) {
    return u.currentPeriodEnd && u.currentPeriodEnd.getTime() < now.getTime()
      ? SubscriptionStatus.PAST_DUE
      : SubscriptionStatus.ACTIVE;
  }
  return u.subscriptionStatus;
}

/**
 * Whether this login may use the app. A seat with no status at all predates
 * billing (or is staff that never had one) and stays open: locking it would
 * shut out accounts nobody ever enrolled.
 */
export function isSeatLocked(role: string | null | undefined, status: SubscriptionStatus | null): boolean {
  return !!role && SEAT_ROLES.has(role) && !!status && LOCKED.has(status);
}

/** The deadline of whichever window is running, or null when none is. */
export function seatDeadline(u: SeatDates, status: SubscriptionStatus | null): Date | null {
  if (status === SubscriptionStatus.TRIALING || status === SubscriptionStatus.EXPIRED) return u.trialEndsAt;
  if (status === SubscriptionStatus.ACTIVE || status === SubscriptionStatus.PAST_DUE) return u.currentPeriodEnd;
  return null;
}

/** Whole days left, rounded up so "4 hours" reads as 1 day. Null when nothing is running. */
export function seatDaysRemaining(u: SeatDates, status: SubscriptionStatus | null, now = new Date()): number | null {
  if (status !== SubscriptionStatus.TRIALING && status !== SubscriptionStatus.ACTIVE) return null;
  const deadline = seatDeadline(u, status);
  if (!deadline) return null;
  return Math.max(0, Math.ceil((deadline.getTime() - now.getTime()) / 86_400_000));
}
