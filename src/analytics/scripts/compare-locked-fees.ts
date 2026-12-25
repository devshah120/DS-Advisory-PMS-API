/**
 * npm run fees:compare [-- <quarter>]        default Q3-CY26
 *
 * Lists every locked fee of a quarter beside what it comes to with the current
 * calculation. Written for the two faults fixed on 25-Dec-2026: opening values
 * taken from an out-of-date stored valuation, and real 1-July purchases left
 * out of Q3.
 *
 * Changes nothing. A locked fee is what the client was invoiced; correcting one
 * is a separate decision. The database connection refuses every write, so even
 * a price fetched from the market along the way is used and not saved. It does
 * not start the API, so it runs no scheduled job.
 */
import 'dotenv/config';
import { Logger } from '@nestjs/common';
import { ReadOnlyPrismaService } from '../../common/prisma/read-only-prisma.service';
import { HistoricalPriceService } from '../../historical-price/historical-price.service';
import { BaselineService } from '../../legacy-baseline/baseline.service';
import { MarketService } from '../../market/market.service';
import { MasterOverrideStore } from '../../market/master-override.store';
import { BenchmarkHistoryService } from '../../portfolio-reconstruction/benchmark-history.service';
import { PortfolioHistoryService } from '../../portfolio-reconstruction/portfolio-history.service';
import { PortfolioReconstructionService } from '../../portfolio-reconstruction/portfolio-reconstruction.service';
import { ReconstructedPortfolio } from '../../portfolio-reconstruction/types';
import { LockedFeeComparison, compareLockedFee } from '../../reports/locked-fee-comparison';
import { ReportsService } from '../../reports/reports.service';

/** Notes which positions had no settled price, so the report can say so. */
class NotingHistoryService extends PortfolioHistoryService {
  readonly priceNotes = new Map<string, string[]>();

  async getPortfolioAsOf(clientId: string, date: Date): Promise<ReconstructedPortfolio> {
    const book = await super.getPortfolioAsOf(clientId, date);
    const priced = (status: string) =>
      book.positions.filter((p) => p.priceStatus === status).map((p) => p.ticker);
    const missing = priced('missing');
    const older = priced('stale');
    this.priceNotes.set(clientId, [
      ...(missing.length ? [`No price found, valued at cost: ${missing.join(', ')}.`] : []),
      ...(older.length ? [`Closing price not confirmed, nearest one used: ${older.join(', ')}.`] : []),
    ]);
    return book;
  }
}

const NAME_WIDTH = 30;
const AMOUNT_WIDTH = 15;

const money = (n: number | null, currency: string, signed = false): string => {
  if (n === null) return 'n/a';
  const text = Math.abs(n).toLocaleString(currency === 'INR' ? 'en-IN' : 'en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  if (Number(n.toFixed(2)) === 0) return text;
  return `${n < 0 ? '-' : signed ? '+' : ''}${text}`;
};

const line = (name: string, cells: string[]): string =>
  `${(name.length > NAME_WIDTH ? `${name.slice(0, NAME_WIDTH - 3)}...` : name).padEnd(NAME_WIDTH)}` +
  cells.map((c) => c.padStart(AMOUNT_WIDTH)).join('');

function printBook(currency: string, rows: LockedFeeComparison[], firstDay: string): void {
  const size = (r: LockedFeeComparison) => (r.difference === null ? Infinity : Math.abs(r.difference));
  const sorted = [...rows].sort((a, b) => size(b) - size(a) || a.clientName.localeCompare(b.clientName));
  const compared = rows.filter((r) => r.difference !== null);
  const differ = compared.filter((r) => r.difference !== 0).length;

  const failed = rows.length - compared.length;
  console.log(
    `\n${currency}: ${rows.length} locked, ${differ} ${differ === 1 ? 'differs' : 'differ'}` +
      `${failed ? `, ${failed} could not be compared` : ''}\n`,
  );
  const heading = line('Client', ['Billed', 'Corrected', 'Difference', 'Opening', firstDay, 'Later trades']);
  console.log(heading);
  console.log('-'.repeat(heading.length));

  for (const r of sorted) {
    const causes = r.causes
      ? [r.causes.opening, r.causes.firstDay, r.causes.laterTrades].map((n) => money(n, currency, true))
      : [];
    console.log(
      line(r.clientName, [
        money(r.billed, currency),
        money(r.corrected, currency),
        money(r.difference, currency, true),
        ...causes,
      ]),
    );
    for (const note of r.notes) console.log(`    ${note}`);
  }

  const total = (pick: (r: LockedFeeComparison) => number) => compared.reduce((s, r) => s + pick(r), 0);
  console.log('-'.repeat(heading.length));
  console.log(
    line(failed ? 'Total of those compared' : 'Total', [
      money(total((r) => r.billed), currency),
      money(total((r) => r.corrected!), currency),
      money(total((r) => r.difference!), currency, true),
    ]),
  );
}

async function main(): Promise<void> {
  const quarter = (process.argv[2] ?? 'Q3-CY26').toUpperCase();
  Logger.overrideLogger(['error']);

  const prisma = new ReadOnlyPrismaService();
  try {
    const prices = new HistoricalPriceService(
      prisma,
      new MarketService(undefined, new MasterOverrideStore(prisma)),
    );
    const history = new NotingHistoryService(
      prisma,
      new PortfolioReconstructionService(prisma, new BaselineService(prisma, prices), prices),
      new BenchmarkHistoryService(prisma, prices),
    );

    console.log(`Locked fees for ${quarter} against the current calculation. Nothing is changed.`);
    const pairs = await new ReportsService(prisma, history).recalculateLocked(quarter);
    if (pairs.length === 0) {
      console.log('\nNo fees are locked for this quarter.');
      return;
    }

    const rows = pairs.map(({ billed, recalculated }) => {
      const compared = compareLockedFee(billed, recalculated);
      return { ...compared, notes: [...compared.notes, ...(history.priceNotes.get(billed.clientId) ?? [])] };
    });

    const { quarterStart, quarterEnd } = pairs[0].billed;
    const firstDay = new Date(quarterStart).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'long',
      timeZone: 'UTC',
    });
    for (const currency of [...new Set(rows.map((r) => r.currency))].sort()) {
      printBook(currency, rows.filter((r) => r.currency === currency), `${firstDay} trades`);
    }

    console.log(`
Difference: + means the client was billed too little, - too much.
Opening: the portfolio's value on the day before the quarter began.
Later trades: trades entered or changed since the fee was locked, and purchases
made with cash that the opening value already included.
Each fee uses the rate it was billed at, even if the client's rate has changed since.`);

    const locked = new Set(rows.map((r) => r.clientId));
    const unlocked = (
      await prisma.client.findMany({
        where: { status: 'ACTIVE' },
        select: { id: true, name: true, inceptionDate: true },
        orderBy: { name: 'asc' },
      })
    ).filter((c) => !locked.has(c.id) && c.inceptionDate.toISOString().slice(0, 10) <= quarterEnd);
    if (unlocked.length) {
      console.log(`\nNo locked fee for this quarter: ${unlocked.map((c) => c.name).join(', ')}.`);
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exitCode = 1;
});
