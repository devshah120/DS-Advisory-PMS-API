import { createHash } from 'crypto';
import { Injectable } from '@nestjs/common';
import { KiteFundHolding, KiteHolding, KiteTrade } from './zerodha.logic';

const REQUEST_TIMEOUT_MS = 20_000;

/** Zerodha refused a call. `sessionEnded` means the client must log in again. */
export class KiteError extends Error {
  constructor(
    message: string,
    readonly sessionEnded = false,
  ) {
    super(message);
  }
}

export interface KiteSession {
  userId: string;
  accessToken: string;
}

/**
 * The read-only part of Kite Connect v3. There is deliberately no order method:
 * Orbit360 reads an account and never trades in it.
 */
@Injectable()
export class KiteClient {
  /** Overridden only by tests, which run against a local stand-in. */
  private readonly base = process.env.KITE_API_BASE || 'https://api.kite.trade';

  loginUrl(apiKey: string, state: string): string {
    const back = encodeURIComponent(`state=${encodeURIComponent(state)}`);
    return `https://kite.zerodha.com/connect/login?v=3&api_key=${encodeURIComponent(apiKey)}&redirect_params=${back}`;
  }

  async createSession(apiKey: string, apiSecret: string, requestToken: string): Promise<KiteSession> {
    const checksum = createHash('sha256').update(apiKey + requestToken + apiSecret).digest('hex');
    const data = await this.call<{ user_id: string; access_token: string }>('/session/token', {
      method: 'POST',
      body: new URLSearchParams({ api_key: apiKey, request_token: requestToken, checksum }),
    });
    return { userId: String(data.user_id).toUpperCase(), accessToken: data.access_token };
  }

  async endSession(apiKey: string, token: string): Promise<void> {
    const q = new URLSearchParams({ api_key: apiKey, access_token: token });
    await this.call(`/session/token?${q}`, { method: 'DELETE' });
  }

  holdings(apiKey: string, token: string): Promise<KiteHolding[]> {
    return this.get('/portfolio/holdings', apiKey, token);
  }

  fundHoldings(apiKey: string, token: string): Promise<KiteFundHolding[]> {
    return this.get('/mf/holdings', apiKey, token);
  }

  /** Today's fills only. Kite keeps no history. */
  trades(apiKey: string, token: string): Promise<KiteTrade[]> {
    return this.get('/trades', apiKey, token);
  }

  async cash(apiKey: string, token: string): Promise<number | null> {
    const m = await this.get<{ available?: { cash?: number } }>('/user/margins/equity', apiKey, token);
    return m?.available?.cash ?? null;
  }

  private get<T>(path: string, apiKey: string, token: string): Promise<T> {
    return this.call<T>(path, { headers: { Authorization: `token ${apiKey}:${token}` } });
  }

  private async call<T>(path: string, init: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.base + path, {
        ...init,
        headers: { 'X-Kite-Version': '3', ...(init.headers as Record<string, string>) },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      // The cause can quote the URL, which on logout carries the token.
      throw new KiteError('Zerodha did not answer. Try again in a minute.');
    }
    const body: any = await res.json().catch((): null => null);
    if (!res.ok || body?.status !== 'success') {
      const ended = res.status === 403 && (!body?.error_type || body.error_type === 'TokenException');
      throw new KiteError(body?.message ? `Zerodha: ${body.message}` : `Zerodha answered with error ${res.status}.`, ended);
    }
    return body.data as T;
  }
}
