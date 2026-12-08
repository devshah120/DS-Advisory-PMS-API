import { createHmac } from 'crypto';
import { BadRequestException } from '@nestjs/common';
import { SeatPaymentService } from './seat-payment.service';

const SECRET = 'test_secret';
const sign = (orderId: string, paymentId: string) => createHmac('sha256', SECRET).update(`${orderId}|${paymentId}`).digest('hex');

const row = {
  id: 'pay1',
  userId: 'pm',
  amount: 900,
  currency: 'INR',
  cycle: 'MONTHLY',
  razorpayOrderId: 'order_1',
  status: 'created',
};

function setup(user: Record<string, unknown>, payment: Record<string, unknown>, claimed = 1) {
  const prisma = {
    subscriptionPayment: {
      findFirst: jest.fn().mockResolvedValue(row),
      update: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([]),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue({ role: 'PORTFOLIO_MANAGER', subscriptionStatus: 'ACTIVE', ...user }),
      findUniqueOrThrow: jest.fn().mockResolvedValue({ email: 'pm@x', firstName: 'P', lastName: 'M', ...user }),
      update: jest.fn().mockResolvedValue({}),
      findMany: jest.fn().mockResolvedValue([]),
    },
    $runCommandRaw: jest.fn().mockResolvedValue({ n: claimed, nModified: claimed }),
  } as any;
  const subscriptions = {
    getRazorpayCredentials: jest.fn().mockResolvedValue({ keyId: 'rzp_test_x', keySecret: SECRET }),
    mySeat: jest.fn().mockResolvedValue({ locked: false }),
  } as any;
  const mail = { sendSeatPaid: jest.fn().mockResolvedValue(undefined) } as any;
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ id: 'pay_1', order_id: 'order_1', amount: 90000, currency: 'INR', status: 'captured', ...payment }),
  }) as any;
  return { service: new SeatPaymentService(prisma, subscriptions, mail), prisma };
}

const reply = { orderId: 'order_1', paymentId: 'pay_1', signature: sign('order_1', 'pay_1') };

describe('SeatPaymentService.confirm', () => {
  it('opens a lapsed seat for a month from today once Razorpay says captured', async () => {
    const { service, prisma } = setup({ subscriptionStatus: 'ACTIVE', currentPeriodEnd: new Date('2026-08-25') }, {});
    const before = Date.now();
    await service.confirm('pm', reply);
    const data = prisma.user.update.mock.calls[0][0].data;
    expect(data.subscriptionStatus).toBe('ACTIVE');
    const end = (data.currentPeriodEnd as Date).getTime();
    expect(end - before).toBeGreaterThan(27 * 86_400_000);
    expect(end - before).toBeLessThan(32 * 86_400_000);
  });

  it('adds paid time after time already owed, so paying early loses nothing', async () => {
    const owedUntil = new Date(Date.now() + 5 * 86_400_000);
    const { service, prisma } = setup({ subscriptionStatus: 'TRIALING', trialEndsAt: owedUntil, currentPeriodEnd: null }, {});
    await service.confirm('pm', reply);
    const start = prisma.subscriptionPayment.update.mock.calls[0][0].data.periodStart as Date;
    expect(start.getTime()).toBe(owedUntil.getTime());
  });

  it('refuses a reply whose signature was not made with the key secret', async () => {
    const { service, prisma } = setup({}, {});
    await expect(service.confirm('pm', { ...reply, signature: 'f'.repeat(64) })).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('refuses a payment of a different amount than the order', async () => {
    const { service, prisma } = setup({}, { amount: 100 });
    await expect(service.confirm('pm', reply)).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });

  it('does not open the seat for a failed payment, and records the failure', async () => {
    const { service, prisma } = setup({}, { status: 'failed', error_description: 'Card declined' });
    await expect(service.confirm('pm', reply)).rejects.toThrow('Card declined');
    expect(prisma.user.update).not.toHaveBeenCalled();
    expect(prisma.subscriptionPayment.update.mock.calls[0][0].data.status).toBe('failed');
  });

  it('extends only once when the same payment is settled twice', async () => {
    const { service, prisma } = setup({ currentPeriodEnd: null }, {}, 0);
    await service.confirm('pm', reply);
    expect(prisma.user.update).not.toHaveBeenCalled();
  });
});
