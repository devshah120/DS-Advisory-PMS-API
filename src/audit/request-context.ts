import { AsyncLocalStorage } from 'async_hooks';
import { Injectable, NestMiddleware } from '@nestjs/common';

/**
 * Who is calling from where, for the audit trail, without threading `req`
 * through every service signature. Set once per HTTP request by
 * RequestContextMiddleware; empty for schedulers and CLI scripts, which is
 * exactly when there is no IP to record.
 */
export interface RequestContext {
  ip?: string;
  userAgent?: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

export function currentRequestContext(): RequestContext {
  return storage.getStore() ?? {};
}

@Injectable()
export class RequestContextMiddleware implements NestMiddleware {
  use(req: any, _res: unknown, next: () => void) {
    const forwarded = req.headers?.['x-forwarded-for'];
    const ip =
      (typeof forwarded === 'string' ? forwarded.split(',')[0].trim() : '') ||
      req.ip ||
      req.socket?.remoteAddress ||
      undefined;
    const ua = req.headers?.['user-agent'];
    storage.run({ ip, userAgent: typeof ua === 'string' ? ua.slice(0, 300) : undefined }, next);
  }
}
