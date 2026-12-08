import { HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { of } from 'rxjs';
import { SeatLockInterceptor, forgetSeat } from './seat-lock.interceptor';

const past = new Date('2026-08-27T00:00:00Z');
const future = new Date(Date.now() + 10 * 86_400_000);

function setup(row: Record<string, unknown> | null, allowed = false) {
  const findUnique = jest.fn().mockResolvedValue(row);
  const prisma = { user: { findUnique } } as any;
  const reflector = { getAllAndOverride: jest.fn().mockReturnValue(allowed) } as unknown as Reflector;
  return { interceptor: new SeatLockInterceptor(reflector, prisma), findUnique };
}

function ctx(user: unknown) {
  return {
    getType: () => 'http',
    switchToHttp: () => ({ getRequest: () => ({ user }) }),
    getHandler: (): undefined => undefined,
    getClass: (): undefined => undefined,
  } as any;
}

const next = { handle: () => of('page') };

describe('SeatLockInterceptor', () => {
  beforeEach(() => ['pm', 'admin', 'viewer'].forEach(forgetSeat));

  it('refuses a manager whose trial ran out, with 402 and the SEAT_LAPSED code', async () => {
    const { interceptor } = setup({ role: 'PORTFOLIO_MANAGER', subscriptionStatus: 'TRIALING', trialEndsAt: past, currentPeriodEnd: null });
    const error = await interceptor.intercept(ctx({ id: 'pm', role: 'PORTFOLIO_MANAGER' }), next).catch((e) => e);
    expect(error).toBeInstanceOf(HttpException);
    expect((error as HttpException).getStatus()).toBe(402);
    expect((error as HttpException).getResponse()).toMatchObject({ code: 'SEAT_LAPSED', status: 'EXPIRED' });
  });

  it('lets a Super Admin impersonating a lapsed manager through', async () => {
    const { interceptor, findUnique } = setup({ role: 'PORTFOLIO_MANAGER', subscriptionStatus: 'CANCELLED', trialEndsAt: null, currentPeriodEnd: null });
    await expect(
      interceptor.intercept(ctx({ id: 'pm', role: 'PORTFOLIO_MANAGER', impersonatorId: 'admin' }), next),
    ).resolves.toBeDefined();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('lets a manager inside a trial through', async () => {
    const { interceptor } = setup({ role: 'PORTFOLIO_MANAGER', subscriptionStatus: 'TRIALING', trialEndsAt: future, currentPeriodEnd: null });
    await expect(interceptor.intercept(ctx({ id: 'pm', role: 'PORTFOLIO_MANAGER' }), next)).resolves.toBeDefined();
  });

  it('lets a lapsed manager reach routes marked AllowLapsedSeat', async () => {
    const { interceptor, findUnique } = setup({ role: 'PORTFOLIO_MANAGER', subscriptionStatus: 'CANCELLED', trialEndsAt: null, currentPeriodEnd: null }, true);
    await expect(interceptor.intercept(ctx({ id: 'pm', role: 'PORTFOLIO_MANAGER' }), next)).resolves.toBeDefined();
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('never looks up admins, client-portal logins, or requests with no user', async () => {
    const { interceptor, findUnique } = setup(null);
    await interceptor.intercept(ctx({ id: 'admin', role: 'SUPER_ADMIN' }), next);
    await interceptor.intercept(ctx({ id: 'viewer', role: 'VIEWER' }), next);
    await interceptor.intercept(ctx(undefined), next);
    expect(findUnique).not.toHaveBeenCalled();
  });

  it('opens again at once after forgetSeat, without waiting for the cache', async () => {
    const lapsed = { role: 'PORTFOLIO_MANAGER', subscriptionStatus: 'ACTIVE', trialEndsAt: null as Date | null, currentPeriodEnd: past };
    const { interceptor, findUnique } = setup(lapsed);
    await expect(interceptor.intercept(ctx({ id: 'pm', role: 'PORTFOLIO_MANAGER' }), next)).rejects.toBeInstanceOf(HttpException);
    findUnique.mockResolvedValue({ ...lapsed, currentPeriodEnd: future });
    forgetSeat('pm');
    await expect(interceptor.intercept(ctx({ id: 'pm', role: 'PORTFOLIO_MANAGER' }), next)).resolves.toBeDefined();
  });
});
