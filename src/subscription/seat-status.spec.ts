import { SubscriptionStatus as S } from '@prisma/client';
import { effectiveSeatStatus, isSeatLocked, seatDaysRemaining } from './seat-status';

const now = new Date('2026-12-08T12:00:00Z');
const past = new Date('2026-08-27T00:00:00Z');
const future = new Date('2026-12-10T00:00:00Z');

describe('seat status', () => {
  it('turns a trial past its end into EXPIRED, and a paid period past its end into PAST_DUE', () => {
    expect(effectiveSeatStatus({ subscriptionStatus: S.TRIALING, trialEndsAt: past, currentPeriodEnd: null }, now)).toBe(S.EXPIRED);
    expect(effectiveSeatStatus({ subscriptionStatus: S.TRIALING, trialEndsAt: future, currentPeriodEnd: null }, now)).toBe(S.TRIALING);
    expect(effectiveSeatStatus({ subscriptionStatus: S.ACTIVE, trialEndsAt: null, currentPeriodEnd: past }, now)).toBe(S.PAST_DUE);
    expect(effectiveSeatStatus({ subscriptionStatus: S.ACTIVE, trialEndsAt: null, currentPeriodEnd: future }, now)).toBe(S.ACTIVE);
  });

  it('keeps CANCELLED whatever the dates say', () => {
    expect(effectiveSeatStatus({ subscriptionStatus: S.CANCELLED, trialEndsAt: future, currentPeriodEnd: future }, now)).toBe(S.CANCELLED);
  });

  it('locks only seat roles in a lapsed state', () => {
    expect(isSeatLocked('PORTFOLIO_MANAGER', S.EXPIRED)).toBe(true);
    // An RM holds no seat of their own; the interceptor checks their principal's.
    expect(isSeatLocked('RESEARCH_ANALYST', S.PAST_DUE)).toBe(false);
    expect(isSeatLocked('PORTFOLIO_MANAGER', S.CANCELLED)).toBe(true);
    expect(isSeatLocked('PORTFOLIO_MANAGER', S.TRIALING)).toBe(false);
    expect(isSeatLocked('PORTFOLIO_MANAGER', S.ACTIVE)).toBe(false);
    // No status: a login that was never enrolled stays open.
    expect(isSeatLocked('PORTFOLIO_MANAGER', null)).toBe(false);
    // Admins and client-portal logins hold no seat.
    expect(isSeatLocked('SUPER_ADMIN', S.CANCELLED)).toBe(false);
    expect(isSeatLocked('VIEWER', S.EXPIRED)).toBe(false);
  });

  it('counts days left, rounded up, only while a window runs', () => {
    expect(seatDaysRemaining({ subscriptionStatus: S.TRIALING, trialEndsAt: future, currentPeriodEnd: null }, S.TRIALING, now)).toBe(2);
    expect(seatDaysRemaining({ subscriptionStatus: S.TRIALING, trialEndsAt: past, currentPeriodEnd: null }, S.EXPIRED, now)).toBeNull();
  });
});
