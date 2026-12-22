import {
  CallHandler,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable } from 'rxjs';
import { PrismaService } from '../common/prisma/prisma.service';
import { RIDES_PRINCIPAL_SEAT, SEAT_ROLES, effectiveSeatStatus, isSeatLocked } from './seat-status';

const ALLOW_LAPSED_KEY = 'allow_lapsed_seat';

/**
 * Lets a route answer a login whose seat has lapsed: the routes it needs to see
 * why it is locked, renew, look after its own account, and sign out.
 */
export const AllowLapsedSeat = () => SetMetadata(ALLOW_LAPSED_KEY, true);

/** The code the frontend watches for to swap the page for the renewal screen. */
export const SEAT_LAPSED_CODE = 'SEAT_LAPSED';

/** How long one answer is trusted. An Extend or Mark paid also clears it at once. */
const CACHE_MS = 30_000;

const cache = new Map<string, { locked: boolean; status: string | null; at: number }>();

/** Forgets a seat's cached answer, so a renewal opens the app on the next request. */
export function forgetSeat(userId: string): void {
  cache.delete(userId);
}

/**
 * Closes the API to a Portfolio Manager or Research Analyst whose trial or paid
 * period has run out, or whose seat was cancelled.
 *
 * An interceptor rather than a guard on purpose: interceptors run after the
 * route's own guards, so `req.user` is already filled in by JwtAuthGuard, and
 * one global registration covers every controller without each module having
 * to provide the database to its guards. Requests with no user (sign-in, the
 * Zerodha callback, schedulers) pass untouched, and so do client-portal and
 * admin logins, which hold no seat.
 */
@Injectable()
export class SeatLockInterceptor implements NestInterceptor {
  constructor(
    private reflector: Reflector,
    private prisma: PrismaService,
  ) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    if (context.getType() !== 'http') return next.handle();
    const user = context.switchToHttp().getRequest()?.user as
      | { id?: string; role?: string; impersonatorId?: string | null }
      | undefined;
    if (!user?.id || !user.role) return next.handle();
    const ridesPrincipal = RIDES_PRINCIPAL_SEAT.has(user.role);
    if (!SEAT_ROLES.has(user.role) && !ridesPrincipal) return next.handle();
    // A Super Admin acting as the manager is still the admin, whose access no
    // seat governs: they may need to look at a lapsed manager's book.
    if (user.impersonatorId) return next.handle();

    const allowed = this.reflector.getAllAndOverride<boolean | undefined>(ALLOW_LAPSED_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (allowed) return next.handle();

    // An RM is locked out exactly when their Advisor is; an RM with no
    // principal has no clients to see anyway, so nothing is locked for them.
    const principalId = ridesPrincipal ? (user as { principalId?: string | null }).principalId : null;
    if (ridesPrincipal && !principalId) return next.handle();
    const seat = ridesPrincipal
      ? await this.seat(principalId as string, 'PORTFOLIO_MANAGER')
      : await this.seat(user.id, user.role);
    if (seat.locked) {
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          code: SEAT_LAPSED_CODE,
          status: seat.status,
          message: 'Your subscription has lapsed. Renew it to keep using the app.',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    return next.handle();
  }

  private async seat(userId: string, tokenRole: string) {
    const hit = cache.get(userId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit;

    const row = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, subscriptionStatus: true, trialEndsAt: true, currentPeriodEnd: true },
    });
    // No row: the AUTH_BYPASS identity in local development. It has no seat.
    const status = row ? effectiveSeatStatus(row) : null;
    // The role on the row wins over the token's, so a promotion opens the app at once.
    const entry = { locked: isSeatLocked(row?.role ?? tokenRole, status), status, at: Date.now() };
    cache.set(userId, entry);
    return entry;
  }
}
