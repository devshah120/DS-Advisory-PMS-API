/**
 * npm run zerodha:status [-- <part of a client name>]
 *
 * Prints every linked Zerodha account's last comparison and the trades waiting.
 * Reads the database and writes nothing. It uses no credentials and does not
 * start the API, so it runs no scheduled job.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { istDay } from '../../holdings/ledger-replay';
import { replayProblem } from '../../reconciliation/reconciliation.service';
import { ReconcileReport, StoredFill, TradeStatus, buildTrades, istToday } from './zerodha.logic';

const when = (d: Date | null) => (d ? d.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : 'never');

async function main() {
  const filter = (process.argv[2] ?? '').toLowerCase();
  const prisma = new PrismaClient();
  try {
    const links = await prisma.brokerConnection.findMany();
    const clients = await prisma.client.findMany({
      where: { id: { in: links.map((l) => l.clientId) } },
      select: { id: true, name: true },
    });
    const names = new Map(clients.map((c) => [c.id, c.name]));
    console.log(`Zerodha accounts, ${istToday(new Date())}\n`);
    if (links.length === 0) console.log('None linked yet.');

    for (const l of links) {
      const name = names.get(l.clientId) ?? l.clientId;
      if (!name.toLowerCase().includes(filter)) continue;
      const loggedIn = !!l.tokenExpiresAt && l.tokenExpiresAt > new Date();
      console.log(`${name} (${l.zerodhaUserId ?? 'tradebook only'})`);
      console.log(`  Login ${loggedIn ? 'active' : 'needed'}. Last sync ${when(l.lastSyncAt)}. Auto-book ${l.autoBook ? 'on' : 'off'}.`);
      if (l.lastError) console.log(`  Problem: ${l.lastError}`);

      const [fills, ledger, baseline] = await Promise.all([
        prisma.brokerFill.findMany({ where: { clientId: l.clientId } }),
        prisma.transaction.findMany({
          where: { clientId: l.clientId, type: { in: ['BUY', 'SELL'] }, date: { gte: new Date('2026-06-30T00:00:00Z') } },
          select: { ticker: true, type: true, quantity: true, date: true },
        }),
        prisma.portfolioBaseline.findUnique({ where: { clientId: l.clientId }, select: { baselineDate: true } }),
      ]);
      const trades = buildTrades(
        fills as StoredFill[],
        ledger.map((t) => ({ ticker: t.ticker, type: t.type, quantity: t.quantity, day: istDay(t.date) })),
        new Date(),
        (day, side) => replayProblem(new Date(`${day}T00:00:00.000Z`), side, baseline?.baselineDate),
      );
      const done: TradeStatus[] = ['ON_LEDGER', 'IGNORED', 'INTRADAY'];
      const waiting = trades.filter((t) => !done.includes(t.status));
      console.log(`  Trades: ${trades.length} read, ${waiting.length} need attention.`);
      for (const t of waiting) {
        console.log(`    ${t.day} ${t.side} ${t.quantity} ${t.ticker ?? t.symbol} at ${t.price.toFixed(2)}: ${t.status}${t.note ? `. ${t.note}` : ''}${t.lastError ? ` Last attempt: ${t.lastError}` : ''}`);
      }

      const r = l.lastReport as unknown as ReconcileReport | null;
      if (!r) console.log('  Holdings: not compared yet.');
      else {
        console.log(`  Holdings at the close of ${r.asOf}: ${r.matched} match, ${r.mismatched} differ, ${r.unexplained} unexplained.`);
        for (const x of r.rows.filter((x) => x.status !== 'MATCHED')) {
          console.log(`    ${x.symbol}: Zerodha ${x.zerodha}, Orbit360 ${x.ggc}${x.explainedByTrades ? ' (trades waiting account for it)' : ''}`);
        }
      }
      console.log('');
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
