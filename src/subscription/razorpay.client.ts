import { createHmac, timingSafeEqual } from 'crypto';

const BASE = 'https://api.razorpay.com/v1';

export interface RazorpayCredentials {
  keyId: string;
  keySecret: string;
}

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  status: string;
}

export interface RazorpayPayment {
  id: string;
  order_id: string | null;
  amount: number;
  currency: string;
  /** created | authorized | captured | refunded | failed */
  status: string;
  error_description?: string | null;
}

export class RazorpayError extends Error {}

/**
 * The few Razorpay REST calls a seat payment needs, over plain fetch: create an
 * order, read a payment, capture it. Basic auth with the key pair; amounts are
 * in the smallest unit (paise).
 */
export class RazorpayClient {
  constructor(private creds: RazorpayCredentials) {}

  createOrder(input: { amount: number; currency: string; receipt: string; notes: Record<string, string> }) {
    return this.call<RazorpayOrder>('POST', '/orders', input);
  }

  payment(id: string) {
    return this.call<RazorpayPayment>('GET', `/payments/${encodeURIComponent(id)}`);
  }

  async orderPayments(orderId: string): Promise<RazorpayPayment[]> {
    const res = await this.call<{ items: RazorpayPayment[] }>('GET', `/orders/${encodeURIComponent(orderId)}/payments`);
    return res.items ?? [];
  }

  /** Only an authorized payment can be captured; one already captured is returned as it is. */
  capture(p: RazorpayPayment) {
    return this.call<RazorpayPayment>('POST', `/payments/${encodeURIComponent(p.id)}/capture`, {
      amount: p.amount,
      currency: p.currency,
    });
  }

  /**
   * Checkout's proof that this payment belongs to this order: an HMAC of
   * "order_id|payment_id" under the key secret. It shows the browser did not
   * invent the reply; whether money moved is still read from Razorpay itself.
   */
  signatureMatches(orderId: string, paymentId: string, signature: string): boolean {
    const expected = createHmac('sha256', this.creds.keySecret).update(`${orderId}|${paymentId}`).digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(signature);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private async call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const auth = Buffer.from(`${this.creds.keyId}:${this.creds.keySecret}`).toString('base64');
    let res: Response;
    try {
      res = await fetch(`${BASE}${path}`, {
        method,
        headers: { Authorization: `Basic ${auth}`, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new RazorpayError('Razorpay could not be reached. Please try again in a minute.');
    }
    const json = (await res.json().catch((): null => null)) as { error?: { description?: string } } | null;
    if (!res.ok) {
      if (res.status === 401) throw new RazorpayError('Razorpay refused the saved API keys. Check them under Subscription > Razorpay Keys.');
      throw new RazorpayError(json?.error?.description || `Razorpay answered ${res.status}`);
    }
    return json as T;
  }
}
