/**
 * Books the HEG Limited demerger (NCLT scheme, record date 7-Sep-2026):
 *
 *   HEG.NS  →  HEGAM.NS       HEG Advanced Materials Limited, 27.60% of cost
 *           +  HEGRAPHITE.NS  HEG Limited (graphite business), 72.40% of cost
 *   1 resulting share per parent share; HEGRAPHITE listed 27-Nov-2026.
 *
 * Runs the Event Center's own code path (DemergerService), so a seeded action
 * is indistinguishable from one entered on the form, and can be amended or
 * rolled back there.
 *
 *   npm run seed:heg-demerger            dry run: findings and every client's lots
 *   npm run seed:heg-demerger -- --apply book it
 *
 * ⚠ Deploy the API first. The rows this writes use enum values (DEMERGER,
 * DEMERGER_ALLOTMENT, DEMERGER_COST_ADJUSTMENT) that an older build's Prisma
 * client cannot read, and it fails any query that returns them.
 */
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CorporateActionsModule } from '../../corporate-actions/corporate-actions.module';
import { DemergerService } from '../../corporate-actions/demerger.service';
import type { DemergerDto } from '../../corporate-actions/dto/demerger.dto';

const HEG: DemergerDto = {
  market: 'INDIA',
  parentTicker: 'HEG',
  parentCompany: 'HEG Limited',
  renamedParentTicker: 'HEGAM',
  renamedParentCompany: 'HEG Advanced Materials Limited',
  resultingTicker: 'HEGRAPHITE',
  resultingCompany: 'HEG Limited',
  recordDate: '2026-09-07',
  listingDate: '2026-11-27',
  entitlementRatio: 1,
  parentCostPct: 27.6,
  resultingCostPct: 72.4,
  notes:
    'Scheme of arrangement: graphite electrode business demerged into HEG Limited (HEGRAPHITE); ' +
    'the listed parent continues as HEG Advanced Materials Limited (HEGAM).',
};

const ACTOR = { id: 'system:seed-heg-demerger', role: 'SUPER_ADMIN' } as const;

async function main() {
  const apply = process.argv.includes('--apply');
  const app = await NestFactory.createApplicationContext(CorporateActionsModule, {
    logger: ['error', 'warn'],
  });

  try {
    const demergers = app.get(DemergerService);
    const prisma = app.get(PrismaService);

    const preview = await demergers.preview(HEG, ACTOR);
    console.log(`\nHEG demerger — ${apply ? 'APPLY' : 'dry run'}`);
    for (const f of preview.findings) console.log(`  ${f.severity.padEnd(7)} ${f.code}: ${f.message}`);

    for (const c of preview.clients) {
      console.log(`\n  ${c.clientName} (${c.clientId}) — ${c.status}`);
      console.log(
        `    parent ${c.parentShares} sh, average cost ${fmt(c.parentAverageCostBefore)} → ${fmt(c.parentAverageCostAfter)}`,
      );
      console.log(`    resulting ${c.resultingShares} sh at ${fmt(c.resultingAverageCost)}`);
      for (const lot of c.lots) {
        console.log(
          `    lot ${lot.type.padEnd(25)} ${lot.ticker.padEnd(14)} ${String(lot.quantity).padStart(6)} sh  ` +
            `cost ${fmt(lot.costBasis).padStart(12)}  acquired ${lot.acquisitionDate}`,
        );
      }
      if (c.note) console.log(`    note: ${c.note}`);
    }

    if (!preview.valid || preview.blocked) {
      console.log('\nNot bookable as it stands — see the findings above. Nothing written.');
      process.exitCode = 1;
      return;
    }
    if (!apply) {
      console.log('\nDry run only. Re-run with --apply to book it.');
      return;
    }

    const result = await demergers.create(HEG, ACTOR, true);
    if (result.error || result.demerger.status !== 'PROCESSED') {
      console.error(`\nBooking failed (${result.demerger.status}): ${result.error ?? result.demerger.notes}`);
      process.exitCode = 1;
      return;
    }

    console.log(
      `\nBooked ${result.demerger.id}: ${result.processing?.clientsProcessed} client(s), ` +
        `${result.processing?.transactionsCreated} ledger row(s); reconciliation ` +
        `${result.processing?.reconciliation.status}.`,
    );
    const holdings = await prisma.holding.findMany({
      where: { ticker: { in: ['HEG.NS', 'HEGAM.NS', 'HEGRAPHITE.NS'] } },
      select: { ticker: true, quantity: true, averageCost: true, client: { select: { name: true } } },
      orderBy: [{ clientId: 'asc' }, { ticker: 'asc' }],
    });
    for (const h of holdings) {
      console.log(`  ${h.client.name.padEnd(16)} ${h.ticker.padEnd(14)} ${h.quantity} sh @ ${fmt(h.averageCost)}`);
    }
  } finally {
    await app.close();
  }
}

function fmt(n: number): string {
  return n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 4 });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
