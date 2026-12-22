import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Role } from '@prisma/client';
import { Observable } from 'rxjs';

/**
 * Role-based access control: the one table that says what each role may do.
 *
 * The four business roles and how they map onto the stored Role enum:
 *
 *   Super Admin          SUPER_ADMIN        settings, billing, user management, everything
 *   Advisor / Principal  PORTFOLIO_MANAGER  every client in their book, approvals, exports
 *   RM / Analyst         RESEARCH_ANALYST   clients assigned to them only; no client delete,
 *                                           no full-book export, no approvals
 *   Client Read-Only     VIEWER             their household's dashboard and report downloads
 *
 * WHICH clients a role sees is common/ownership-scope.ts. WHAT it may do to
 * them is this file. Keep the two apart: a scope bug leaks data, a permission
 * bug lets someone act, and each is easier to review on its own.
 *
 * ADMIN is the legacy spelling of a full-access staff login. No account holds
 * it today; it keeps an Advisor's capabilities so an old row is never
 * silently stripped.
 */
export type Permission =
  /** Create, edit, deactivate logins; hand out roles. */
  | 'users.manage'
  /** Seat prices, Razorpay keys, renewals. */
  | 'billing.manage'
  /** Permanently delete a client and its whole ledger. */
  | 'clients.delete'
  /** Choose which RMs work a client. */
  | 'clients.assign'
  /** Approve review packs and corporate actions. */
  | 'approvals'
  /** Download the whole book at once (every client, every row). */
  | 'exports.full'
  /** Read the audit trail. */
  | 'audit.read'
  /** Any write to client data: trades, edits, imports, security overrides. */
  | 'book.write';

const ADVISOR: readonly Permission[] = [
  'clients.delete',
  'clients.assign',
  'approvals',
  'exports.full',
  'audit.read',
  'book.write',
];

export const ROLE_PERMISSIONS: Readonly<Record<Role, readonly Permission[]>> = {
  SUPER_ADMIN: ['users.manage', 'billing.manage', ...ADVISOR],
  ADMIN: ADVISOR,
  PORTFOLIO_MANAGER: ADVISOR,
  RESEARCH_ANALYST: ['book.write'],
  VIEWER: [],
};

export function can(role: unknown, permission: Permission): boolean {
  const list = ROLE_PERMISSIONS[String(role) as Role];
  return !!list && list.includes(permission);
}

/** Every permission a role holds, for the frontend's /users/me payload. */
export function permissionsFor(role: unknown): Permission[] {
  return [...(ROLE_PERMISSIONS[String(role) as Role] ?? [])];
}

const PERMISSION_KEY = 'rbac_permission';
const CLIENT_WRITABLE_KEY = 'rbac_client_login_writable';

/** The route needs this permission. Checked after authentication by AccessPolicyInterceptor. */
export const RequirePermission = (permission: Permission) => SetMetadata(PERMISSION_KEY, permission);

/**
 * Opens a write route to Client Read-Only logins. For things that belong to
 * the person rather than the book: their profile, password, second factor,
 * devices, and signing out. Nothing that touches client data may carry it.
 */
export const ClientLoginWritable = () => SetMetadata(CLIENT_WRITABLE_KEY, true);

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Enforces the table above on every request.
 *
 * Client logins are DEFAULT-DENY on writes: any POST/PUT/PATCH/DELETE is
 * refused unless the route is marked ClientLoginWritable. Before this, the
 * transactions, holdings and clients controllers had no role check at all,
 * so a client login could book trades into, or delete, its own mandate; the
 * ownership scope only kept it inside that mandate. A new write route is
 * therefore closed to clients without anyone having to remember to close it.
 *
 * An interceptor, not a global guard, for the same reason as the seat lock and
 * impersonation interceptors: global guards run before the controller's
 * JwtAuthGuard, so `req.user` would not exist yet.
 */
@Injectable()
export class AccessPolicyInterceptor implements NestInterceptor {
  constructor(private reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest();
    const user = req?.user as { role?: string } | undefined;
    // Unauthenticated routes (login, forgot password) have no user to judge.
    if (!user?.role) return next.handle();

    const targets = [context.getHandler(), context.getClass()];

    if (user.role === Role.VIEWER && !READ_METHODS.has(String(req.method).toUpperCase())) {
      const open = this.reflector.getAllAndOverride<boolean | undefined>(CLIENT_WRITABLE_KEY, targets);
      if (!open) {
        throw new ForbiddenException('Client logins are read-only. Ask your advisor to make this change.');
      }
    }

    const needed = this.reflector.getAllAndOverride<Permission | undefined>(PERMISSION_KEY, targets);
    if (needed && !can(user.role, needed)) {
      throw new ForbiddenException(DENIED_MESSAGE[needed] ?? 'You do not have permission to perform this action');
    }
    return next.handle();
  }
}

const DENIED_MESSAGE: Partial<Record<Permission, string>> = {
  'clients.delete': 'Only an Advisor / Principal can delete a client.',
  'clients.assign': 'Only an Advisor / Principal can assign RMs to a client.',
  approvals: 'Only an Advisor / Principal can approve this.',
  'exports.full': 'Only an Advisor / Principal can export the full book.',
  'audit.read': 'Only an Advisor / Principal can read the audit trail.',
  'users.manage': 'Only a Super Admin can manage users.',
  'billing.manage': 'Only a Super Admin can manage billing.',
};
