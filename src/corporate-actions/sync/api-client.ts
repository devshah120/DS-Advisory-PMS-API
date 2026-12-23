import { Injectable, Logger } from '@nestjs/common';
import { ApiProvider, QuotaService } from './quota.service';

const TIMEOUT_MS = 15_000;
const ATTEMPTS = 4;

export interface ApiResult<T> {
  ok: boolean;
  /** Set when `ok`. */
  body?: T;
  /** Set when not. */
  reason?: 'not_found' | 'quota' | 'failed';
  message?: string;
}

export interface ApiRequest {
  provider: ApiProvider;
  url: string;
  headers?: Record<string, string>;
  /** Calls allowed today; null for no daily limit. */
  cap: number | null;
  /** Least time between two calls. */
  spacingMs: number;
}

/**
 * One GET with everything a free API needs: spacing, a daily count, a timeout,
 * and retries that wait longer each time when the service is busy. Every
 * attempt is counted, because every attempt is billed.
 *
 * The API key travels in the URL, so no error or log line here ever carries it.
 */
@Injectable()
export class ApiClient {
  private readonly logger = new Logger(ApiClient.name);
  private readonly turns = new Map<ApiProvider, { free: Promise<void>; last: number }>();

  constructor(private quota: QuotaService) {}

  async getJson<T>(request: ApiRequest): Promise<ApiResult<T>> {
    const { provider, cap } = request;
    let message = '';
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      await this.turn(provider, request.spacingMs);
      if (!(await this.quota.take(provider, cap))) {
        return { ok: false, reason: 'quota', message: `Today's ${cap} calls are used` };
      }
      let wait = 2_000 * 2 ** (attempt - 1);
      try {
        const response = await this.fetch(request.url, { headers: { Accept: 'application/json', ...request.headers }, signal: AbortSignal.timeout(TIMEOUT_MS) });
        if (response.ok) return { ok: true, body: (await response.json()) as T };
        if (response.status === 404) return { ok: false, reason: 'not_found', message: 'Not listed by this source' };
        message = `HTTP ${response.status}`;
        // 402 is EODHD's "daily limit reached".
        if (response.status === 402 && cap !== null) {
          await this.quota.exhaust(provider, cap, 'The provider says today’s allowance is used');
          return { ok: false, reason: 'quota', message: "Today's allowance is used" };
        }
        if (response.status !== 429 && response.status < 500) {
          message = response.status === 401 || response.status === 403 ? `The API key was refused (${message})` : message;
          break;
        }
        const after = Number(response.headers.get('retry-after'));
        if (after > 0) wait = Math.min(after * 1000, 60_000);
      } catch (error) {
        message = (error as Error).name === 'TimeoutError' ? 'No answer within 15 seconds' : 'Could not be reached';
      }
      if (attempt < ATTEMPTS) await this.sleep(wait);
    }
    await this.quota.noteError(provider, message);
    this.logger.warn(`${provider}: ${message}`);
    return { ok: false, reason: 'failed', message };
  }

  /** Calls to one provider line up behind each other, at least `spacing` apart. */
  private async turn(provider: ApiProvider, spacing: number): Promise<void> {
    const queue = this.turns.get(provider) ?? { free: Promise.resolve(), last: (await this.quota.usage(provider)).lastCallAt?.getTime() ?? 0 };
    // Two first calls can both get here; the one that set the queue wins.
    const mine = this.turns.get(provider) ?? queue;
    this.turns.set(provider, mine);
    const previous = mine.free;
    let release!: () => void;
    mine.free = new Promise((r) => (release = r));
    await previous;
    try {
      const wait = mine.last + spacing - this.now();
      if (wait > 0) await this.sleep(Math.min(wait, spacing));
      mine.last = this.now();
    } finally {
      release();
    }
  }

  // Replaced in tests.
  protected fetch(url: string, init: RequestInit): Promise<Response> {
    return fetch(url, init);
  }
  protected sleep(ms: number): Promise<void> {
    return new Promise((r) => setTimeout(r, ms));
  }
  protected now(): number {
    return Date.now();
  }
}
