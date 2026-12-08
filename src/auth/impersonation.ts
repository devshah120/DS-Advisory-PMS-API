import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  NestInterceptor,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Observable } from 'rxjs';

const KEY = 'not_while_impersonating';

/**
 * Closes a route to a Super Admin who is signed in as someone else. For the
 * things that belong to the person, not their book: their email, password,
 * second factor, devices, and paying for their seat.
 */
export const NotWhileImpersonating = () => SetMetadata(KEY, true);

/** Enforces NotWhileImpersonating. Global; runs after the route's guards have set `req.user`. */
@Injectable()
export class ImpersonationInterceptor implements NestInterceptor {
  constructor(private reflector: Reflector) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const user = context.switchToHttp().getRequest()?.user as { impersonatorId?: string | null } | undefined;
    if (!user?.impersonatorId) return next.handle();
    const closed = this.reflector.getAllAndOverride<boolean | undefined>(KEY, [context.getHandler(), context.getClass()]);
    if (closed) {
      throw new ForbiddenException(
        "This belongs to the person, not their book, so it can't be done while impersonating. Go back to Super Admin first.",
      );
    }
    return next.handle();
  }
}
