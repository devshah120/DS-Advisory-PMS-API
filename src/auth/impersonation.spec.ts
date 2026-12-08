import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Reflector } from '@nestjs/core';
import { of } from 'rxjs';
// SecurityService pulls in otplib, which ships ESM that Jest does not transform. Not used here.
jest.mock('../users/security.service', () => ({ SecurityService: class {} }));

import { AuthService } from './auth.service';
import { ImpersonationInterceptor } from './impersonation';

const jwt = new JwtService({ secret: 'test-secret', signOptions: { expiresIn: 900 } });

function service(target: Record<string, unknown> | null) {
  const prisma = { user: { findUnique: jest.fn().mockResolvedValue(target) } } as any;
  return new AuthService(prisma, jwt, {} as any, {} as any);
}

const manager = { id: 'pm', email: 'pm@x', firstName: 'P', lastName: 'M', role: 'PORTFOLIO_MANAGER', active: true };

describe('AuthService.impersonate', () => {
  it("issues a two-hour token for the manager that names the admin, with no refresh token", async () => {
    const res = await service(manager).impersonate('admin', 'pm');
    const payload = jwt.verify(res.accessToken) as any;
    expect(payload).toMatchObject({ sub: 'pm', role: 'PORTFOLIO_MANAGER', imp: 'admin' });
    expect(payload.exp - payload.iat).toBe(2 * 60 * 60);
    expect(res).not.toHaveProperty('refreshToken');
  });

  it('refuses admins and client-portal logins', async () => {
    await expect(service({ ...manager, role: 'SUPER_ADMIN' }).impersonate('admin', 'pm')).rejects.toBeInstanceOf(BadRequestException);
    await expect(service({ ...manager, role: 'VIEWER' }).impersonate('admin', 'pm')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a deactivated login and yourself', async () => {
    await expect(service({ ...manager, active: false }).impersonate('admin', 'pm')).rejects.toBeInstanceOf(UnauthorizedException);
    await expect(service(manager).impersonate('pm', 'pm')).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('ImpersonationInterceptor', () => {
  const ctx = (user: unknown) =>
    ({
      getType: () => 'http',
      switchToHttp: () => ({ getRequest: () => ({ user }) }),
      getHandler: (): undefined => undefined,
      getClass: (): undefined => undefined,
    }) as any;
  const next = { handle: () => of('ok') };
  const closedRoute = new ImpersonationInterceptor({ getAllAndOverride: () => true } as unknown as Reflector);
  const openRoute = new ImpersonationInterceptor({ getAllAndOverride: (): undefined => undefined } as unknown as Reflector);

  it('blocks personal routes while impersonating, and only then', () => {
    expect(() => closedRoute.intercept(ctx({ id: 'pm', impersonatorId: 'admin' }), next)).toThrow(ForbiddenException);
    expect(closedRoute.intercept(ctx({ id: 'pm', impersonatorId: null }), next)).toBeDefined();
    expect(openRoute.intercept(ctx({ id: 'pm', impersonatorId: 'admin' }), next)).toBeDefined();
  });
});
