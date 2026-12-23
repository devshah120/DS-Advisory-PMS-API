import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';

export type ApiProvider = 'massive' | 'sec_edgar' | 'eodhd' | 'alphavantage';
export type CsvSource = 'nse_csv' | 'bse_csv';

/** A provider's day runs from midnight UTC. EODHD's does too. */
export const usageDay = (at = new Date()): string => at.toISOString().slice(0, 10);
const usageId = (provider: string, day: string) => `${provider}:${day}`;

/**
 * Counts every request sent to a free data API, so a daily allowance is never
 * overrun: not by a restart, and not by two runs at once. One row per provider
 * per day; the count and its limit are checked in a single write.
 */
@Injectable()
export class QuotaService {
  /** When each provider was called, for "calls in the last minute". */
  private readonly recent = new Map<string, number[]>();

  constructor(private prisma: PrismaService) {}

  /** Takes one call from today's allowance. False when none is left. */
  async take(provider: ApiProvider, cap: number | null): Promise<boolean> {
    const now = new Date();
    const id = await this.row(provider, now);
    const { count } = await this.prisma.apiQuotaUsage.updateMany({
      where: { id, ...(cap === null ? {} : { callsUsed: { lt: cap } }) },
      data: { callsUsed: { increment: 1 }, lastCallAt: now },
    });
    if (count > 0) this.recent.set(provider, [...this.within(provider, now.getTime()), now.getTime()]);
    return count > 0;
  }

  async noteError(provider: ApiProvider, message: string): Promise<void> {
    const now = new Date();
    await this.prisma.apiQuotaUsage.update({ where: { id: await this.row(provider, now) }, data: { lastError: message.slice(0, 500), lastErrorAt: now } });
  }

  /** The provider itself says the day's allowance is gone, whatever was counted here. */
  async exhaust(provider: ApiProvider, cap: number, message: string): Promise<void> {
    const now = new Date();
    const id = await this.row(provider, now);
    await this.prisma.apiQuotaUsage.updateMany({ where: { id, callsUsed: { lt: cap } }, data: { callsUsed: cap } });
    await this.noteError(provider, message);
  }

  /** Notes an exchange file someone dropped in. */
  async noteFile(source: CsvSource, note: string): Promise<void> {
    const now = new Date();
    await this.prisma.apiQuotaUsage.update({
      where: { id: await this.row(source, now) },
      data: { callsUsed: { increment: 1 }, lastCallAt: now, note },
    });
  }

  callsInLastMinute(provider: ApiProvider): number {
    return this.within(provider, Date.now()).length;
  }

  /** Today's row, and the latest day the provider was used at all. */
  async usage(provider: ApiProvider | CsvSource) {
    const [today, latest] = await Promise.all([
      this.prisma.apiQuotaUsage.findUnique({ where: { id: usageId(provider, usageDay()) } }),
      this.prisma.apiQuotaUsage.findFirst({ where: { provider, callsUsed: { gt: 0 } }, orderBy: { usageDate: 'desc' } }),
    ]);
    return { used: today?.callsUsed ?? 0, lastCallAt: latest?.lastCallAt ?? null, lastError: today?.lastError ?? null, note: latest?.note ?? null };
  }

  private within(provider: string, now: number): number[] {
    return (this.recent.get(provider) ?? []).filter((t) => t > now - 60_000);
  }

  private async row(provider: string, now: Date): Promise<string> {
    const day = usageDay(now);
    const id = usageId(provider, day);
    try {
      await this.prisma.apiQuotaUsage.upsert({ where: { id }, create: { id, provider, usageDate: new Date(`${day}T00:00:00.000Z`) }, update: {} });
    } catch (error) {
      // Two calls opened the day's row together. One of them did it.
      if ((error as { code?: string }).code !== 'P2002') throw error;
    }
    return id;
  }
}
