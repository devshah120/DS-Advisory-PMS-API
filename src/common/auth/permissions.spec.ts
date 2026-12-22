import { ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { of } from 'rxjs';
import {
  AccessPolicyInterceptor,
  ClientLoginWritable,
  RequirePermission,
  can,
  permissionsFor,
} from './permissions';
import {
  Actor,
  canAccessClient,
  clientScope,
  clientOwnershipForCreate,
} from '../ownership-scope';

/** A fake Nest context for one route: its handler carries the decorators under test. */
function ctx(role: string | undefined, method: string, decorate: Array<MethodDecorator> = []) {
  class C {
    handler() {}
  }
  for (const d of decorate) d(C.prototype, 'handler', Object.getOwnPropertyDescriptor(C.prototype, 'handler')!);
  return {
    getType: () => 'http',
    getHandler: () => C.prototype.handler,
    getClass: () => C,
    switchToHttp: () => ({ getRequest: () => ({ method, user: role ? { id: 'u', role } : undefined }) }),
  } as any;
}

const next = { handle: () => of('ran') };
const run = (c: any) => new AccessPolicyInterceptor(new Reflector()).intercept(c, next);

describe('RBAC permission matrix', () => {
  it('gives the Super Admin settings, billing and user management on top of everything', () => {
    for (const p of ['users.manage', 'billing.manage', 'clients.delete', 'approvals', 'exports.full', 'audit.read'] as const) {
      expect(can(Role.SUPER_ADMIN, p)).toBe(true);
    }
  });

  it('lets an Advisor / Principal delete, approve, export and read the audit trail, but not manage users or billing', () => {
    expect(can(Role.PORTFOLIO_MANAGER, 'clients.delete')).toBe(true);
    expect(can(Role.PORTFOLIO_MANAGER, 'approvals')).toBe(true);
    expect(can(Role.PORTFOLIO_MANAGER, 'exports.full')).toBe(true);
    expect(can(Role.PORTFOLIO_MANAGER, 'audit.read')).toBe(true);
    expect(can(Role.PORTFOLIO_MANAGER, 'users.manage')).toBe(false);
    expect(can(Role.PORTFOLIO_MANAGER, 'billing.manage')).toBe(false);
  });

  it('stops an RM / Analyst deleting clients, exporting the full book, approving or assigning', () => {
    expect(can(Role.RESEARCH_ANALYST, 'book.write')).toBe(true);
    for (const p of ['clients.delete', 'exports.full', 'approvals', 'clients.assign', 'audit.read'] as const) {
      expect(can(Role.RESEARCH_ANALYST, p)).toBe(false);
    }
  });

  it('gives a Client Read-Only login no permissions at all', () => {
    expect(permissionsFor(Role.VIEWER)).toEqual([]);
  });

  it('fails closed for an unknown role', () => {
    expect(can('SOMETHING_NEW', 'book.write')).toBe(false);
    expect(permissionsFor(undefined)).toEqual([]);
  });
});

describe('AccessPolicyInterceptor', () => {
  it('refuses every write from a client login by default', () => {
    for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(() => run(ctx(Role.VIEWER, m))).toThrow(ForbiddenException);
    }
  });

  it('lets a client login read, and write to routes marked ClientLoginWritable', () => {
    expect(() => run(ctx(Role.VIEWER, 'GET'))).not.toThrow();
    expect(() => run(ctx(Role.VIEWER, 'PATCH', [ClientLoginWritable()]))).not.toThrow();
  });

  it('leaves staff writes alone when no permission is required', () => {
    expect(() => run(ctx(Role.RESEARCH_ANALYST, 'POST'))).not.toThrow();
    expect(() => run(ctx(Role.PORTFOLIO_MANAGER, 'DELETE'))).not.toThrow();
  });

  it('refuses a client delete to an RM and allows it to an Advisor', () => {
    const del = [RequirePermission('clients.delete')];
    expect(() => run(ctx(Role.RESEARCH_ANALYST, 'DELETE', del))).toThrow('Only an Advisor / Principal can delete a client.');
    expect(() => run(ctx(Role.PORTFOLIO_MANAGER, 'DELETE', del))).not.toThrow();
    expect(() => run(ctx(Role.SUPER_ADMIN, 'DELETE', del))).not.toThrow();
  });

  it('does not judge unauthenticated routes (login, forgot password)', () => {
    expect(() => run(ctx(undefined, 'POST', [RequirePermission('approvals')]))).not.toThrow();
  });
});

describe('RM / Analyst and household scoping', () => {
  const rm: Actor = { id: 'u_rm', role: Role.RESEARCH_ANALYST, principalId: 'u_pm', scopeClientIds: ['c_1'] };

  it('lets an RM into an assigned client of their principal only', () => {
    expect(canAccessClient(rm, { id: 'c_1', ownerId: 'u_pm' })).toBe(true);
    // Same principal, not assigned.
    expect(canAccessClient(rm, { id: 'c_2', ownerId: 'u_pm' })).toBe(false);
    // Assigned id but the client now belongs to someone else: stale assignment grants nothing.
    expect(canAccessClient(rm, { id: 'c_1', ownerId: 'u_other' })).toBe(false);
    // A row that selected its assignees is judged on them.
    expect(canAccessClient(rm, { id: 'c_9', ownerId: 'u_pm', assignedUserIds: ['u_rm'] })).toBe(true);
    expect(canAccessClient(rm, { id: 'c_1', ownerId: 'u_pm', assignedUserIds: [] })).toBe(false);
  });

  it('gives an RM with no principal nothing', () => {
    const orphan: Actor = { id: 'u_rm', role: Role.RESEARCH_ANALYST, scopeClientIds: ['c_1'] };
    expect(canAccessClient(orphan, { id: 'c_1', ownerId: 'u_pm' })).toBe(false);
  });

  it("files an RM's new client under their principal and assigns it to them", () => {
    expect(clientOwnershipForCreate(rm, 'u_someone_else')).toEqual({ ownerId: 'u_pm', assignedUserIds: ['u_rm'] });
    expect(() => clientOwnershipForCreate({ id: 'u_rm', role: Role.RESEARCH_ANALYST })).toThrow(ForbiddenException);
  });

  it("widens a client login to its household, and no further", () => {
    const viewer: Actor = { id: 'u_v', role: Role.VIEWER, clientId: 'c_1', scopeClientIds: ['c_1', 'c_2'] };
    expect(clientScope(viewer)).toEqual({ id: { in: ['c_1', 'c_2'] } });
    expect(canAccessClient(viewer, { id: 'c_2' })).toBe(true);
    expect(canAccessClient(viewer, { id: 'c_3' })).toBe(false);
  });

  it('keeps a client in no household on its single mandate', () => {
    const viewer: Actor = { id: 'u_v', role: Role.VIEWER, clientId: 'c_1', scopeClientIds: ['c_1'] };
    expect(clientScope(viewer)).toEqual({ id: 'c_1' });
  });
});
