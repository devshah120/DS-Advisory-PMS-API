import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { BillingCycle, SubscriptionPayment, SubscriptionStatus } from '@prisma/client';
import { PrismaService } from '../common/prisma/prisma.service';
import { MailService } from '../mail/mail.service';
import { RazorpayClient, RazorpayError, RazorpayPayment } from './razorpay.client';
import { forgetSeat } from './seat-lock.interceptor';
import { SEAT_ROLES, effectiveSeatStatus } from './seat-status';
import { SubscriptionService } from './subscription.service';

/** Orders older than this are abandoned checkouts, not payments still in flight. */
const PENDING_WINDOW_MS = 48 * 60 * 60 * 1000;
/** How often one login may make the server ask Razorpay about its open orders. */
const SETTLE_GAP_MS = 2 * 60 * 1000;

const lastSettle = new Map<string, number>();

const toPaise = (amount: number) => Math.round(amount * 100);

/**
 * A manager paying for their own seat through Razorpay Checkout.
 *
 * The browser opens Checkout on an order made here, then hands back the
 * payment id and signature. Access is granted only after Razorpay itself says
 * the payment for that order, of that amount, was captured. If the browser
 * closes before it reports back, `settlePending` finds the payment on the next
 * visit, so a paid manager is never left locked.
 */
@Injectable()
export class SeatPaymentService {
  private readonly logger = new Logger(SeatPaymentService.name);

  constructor(
    private prisma: PrismaService,
    private subscriptions: SubscriptionService,
    private mail: MailService,
  ) {}

  /** A Razorpay order for the chosen plan, and what Checkout needs to open on it. */
  async start(userId: string, cycle: BillingCycle) {
    const user = await this.seatHolder(userId);
    if (effectiveSeatStatus(user) === SubscriptionStatus.CANCELLED) {
      throw new BadRequestException('Your seat was paused by your administrator. Please ask them to restore it.');
    }
    const [plan, creds] = await Promise.all([this.subscriptions.getSettings(), this.subscriptions.getRazorpayCredentials()]);
    if (!creds) throw new BadRequestException('Online payment is not set up yet. Please ask your administrator.');
    const amount = cycle === BillingCycle.YEARLY ? plan.yearlyAmount : plan.monthlyAmount;
    if (!(amount > 0)) throw new BadRequestException('This plan is not offered.');

    const order = await this.razorpay(() =>
      new RazorpayClient(creds).createOrder({
        amount: toPaise(amount),
        currency: plan.currency,
        // Razorpay caps a receipt at 40 characters.
        receipt: `seat_${userId.slice(-12)}_${Date.now()}`,
        notes: { userId, cycle, email: user.email },
      }),
    );
    await this.prisma.subscriptionPayment.create({
      data: { userId, amount, currency: plan.currency, cycle, razorpayOrderId: order.id, status: 'created' },
    });

    return {
      keyId: creds.keyId,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      description: `${cycle === BillingCycle.YEARLY ? 'Yearly' : 'Monthly'} seat`,
      prefill: { name: `${user.firstName} ${user.lastName}`.trim(), email: user.email },
    };
  }

  /** Checkout's reply after a payment. Grants access once Razorpay confirms the money. */
  async confirm(userId: string, input: { orderId: string; paymentId: string; signature: string }) {
    const row = await this.prisma.subscriptionPayment.findFirst({ where: { userId, razorpayOrderId: input.orderId } });
    if (!row) throw new NotFoundException('That payment does not belong to this account');
    const creds = await this.subscriptions.getRazorpayCredentials();
    if (!creds) throw new BadRequestException('Online payment is not set up');
    const client = new RazorpayClient(creds);
    if (!client.signatureMatches(input.orderId, input.paymentId, input.signature)) {
      throw new BadRequestException('The payment reply could not be verified');
    }

    const payment = await this.razorpay(() => client.payment(input.paymentId));
    const applied = await this.settle(client, row, payment);
    if (!applied) {
      throw new BadRequestException(
        payment.status === 'failed'
          ? payment.error_description || 'The payment failed. No money was taken.'
          : 'Razorpay has not confirmed this payment yet. If money was taken, access opens within a few minutes.',
      );
    }
    return this.subscriptions.mySeat(userId, (await this.seatHolder(userId)).role);
  }

  /**
   * Looks for payments made on this login's recent orders that never reported
   * back (a closed tab, a dropped connection). Cheap when there are none, and
   * asks Razorpay at most once every two minutes per login.
   */
  async settlePending(userId: string): Promise<void> {
    const last = lastSettle.get(userId) ?? 0;
    if (Date.now() - last < SETTLE_GAP_MS) return;
    const rows = await this.prisma.subscriptionPayment.findMany({
      where: { userId, status: 'created', createdAt: { gte: new Date(Date.now() - PENDING_WINDOW_MS) } },
    });
    if (rows.length === 0) return;
    lastSettle.set(userId, Date.now());
    const creds = await this.subscriptions.getRazorpayCredentials();
    if (!creds) return;
    const client = new RazorpayClient(creds);
    for (const row of rows) {
      try {
        const payments = await client.orderPayments(row.razorpayOrderId!);
        const paid = payments.find((p) => p.status === 'captured') ?? payments.find((p) => p.status === 'authorized');
        if (paid) await this.settle(client, row, paid);
      } catch (error) {
        this.logger.warn(`Could not check Razorpay order ${row.razorpayOrderId}: ${(error as Error).message}`);
      }
    }
  }

  /**
   * Grants the period a payment bought, once. Returns false when the payment
   * did not go through. The amount and order are checked against what was
   * asked for, so a payment for another order cannot unlock this seat.
   */
  private async settle(client: RazorpayClient, row: SubscriptionPayment, payment: RazorpayPayment): Promise<boolean> {
    if (row.status === 'captured') return true;
    if (payment.order_id !== row.razorpayOrderId || payment.amount !== toPaise(row.amount) || payment.currency !== row.currency) {
      this.logger.error(`Razorpay payment ${payment.id} does not match order ${row.razorpayOrderId}`);
      throw new BadRequestException('This payment does not match the order it claims to pay');
    }
    if (payment.status === 'authorized') payment = await this.razorpay(() => client.capture(payment));
    if (payment.status === 'failed') {
      await this.prisma.subscriptionPayment.update({ where: { id: row.id }, data: { status: 'failed', razorpayPaymentId: payment.id } });
      return false;
    }
    if (payment.status !== 'captured') return false;

    // Claimed with one conditional write, so the Checkout reply and a
    // background settle racing on the same payment extend the seat only once.
    // Raw because Prisma's updateMany on MongoDB reads before it writes.
    const now = new Date();
    const claim = (await this.prisma.$runCommandRaw({
      update: 'subscription_payments',
      updates: [
        {
          q: { _id: row.id, status: { $ne: 'captured' } },
          u: { $set: { status: 'captured', razorpayPaymentId: payment.id, updatedAt: { $date: now.toISOString() } } },
        },
      ],
    })) as { nModified?: number; n?: number };
    if (!claim.nModified) return true;

    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: row.userId } });
    // Paid time starts when the time already owed ends, so paying early loses nothing.
    const owed = [user.currentPeriodEnd, user.subscriptionStatus === SubscriptionStatus.TRIALING ? user.trialEndsAt : null]
      .filter((d): d is Date => !!d && d.getTime() > now.getTime())
      .map((d) => d.getTime());
    const start = new Date(Math.max(now.getTime(), ...owed));
    const end = new Date(start);
    if (row.cycle === BillingCycle.YEARLY) end.setFullYear(end.getFullYear() + 1);
    else end.setMonth(end.getMonth() + 1);

    await this.prisma.user.update({
      where: { id: row.userId },
      data: {
        subscriptionStatus: SubscriptionStatus.ACTIVE,
        currentPeriodEnd: end,
        billingCycle: row.cycle,
        renewalRequestedAt: null,
        renewalRequestedCycle: null,
      },
    });
    await this.prisma.subscriptionPayment.update({ where: { id: row.id }, data: { periodStart: start, periodEnd: end } });
    forgetSeat(row.userId);
    this.logger.log(`Seat payment ${payment.id} captured for ${user.email}; access to ${end.toISOString()}`);

    void this.notifyAdmins(user, row, end).catch((error) =>
      this.logger.warn(`Payment by ${user.email} applied but not emailed: ${(error as Error).message}`),
    );
    return true;
  }

  private async notifyAdmins(user: { firstName: string; lastName: string; email: string }, row: SubscriptionPayment, until: Date) {
    const admins = await this.prisma.user.findMany({ where: { role: 'SUPER_ADMIN', active: true }, select: { email: true } });
    await this.mail.sendSeatPaid(
      admins.map((a) => a.email),
      { name: `${user.firstName} ${user.lastName}`.trim(), email: user.email, amount: row.amount, currency: row.currency, cycle: row.cycle, until },
    );
  }

  private async seatHolder(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');
    if (!SEAT_ROLES.has(user.role) || !user.subscriptionStatus) {
      throw new BadRequestException('This login has no subscription to pay for');
    }
    return user;
  }

  private async razorpay<T>(call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      if (error instanceof RazorpayError) throw new BadRequestException(error.message);
      throw error;
    }
  }
}
