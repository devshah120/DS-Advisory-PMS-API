/**
 * Books every corporate action that is due, exactly as the 02:00 UTC sweep
 * does, without fetching from the providers first. For when an action should
 * not wait for tonight (a fix just deployed, a split stuck at "Not processed").
 *
 *   npm run process:due-actions            dry run: what would book, and why not
 *   npm run process:due-actions -- --apply book them (CorporateActionScheduler.processDue)
 *
 * The dry run writes nothing. It reads the same gates processDue applies and,
 * for a single-source split, the same price check (split-confirmation.ts).
 */
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { PrismaService } from '../../common/prisma/prisma.service';
import { CorporateActionsModule } from '../../corporate-actions/corporate-actions.module';
import { CorporateActionService, EVE_SPLIT_TYPES } from '../../corporate-actions/corporate-action.service';
import { CorporateActionScheduler, minimumConfidenceFor } from '../../corporate-actions/corporate-action.scheduler';
import { HistoricalPriceService } from '../../historical-price/historical-price.service';
import { confirmSplitByPrice } from '../../corporate-actions/split-confirmation';

const OPEN = ['DETECTED', 'PENDING_VALIDATION', 'VALIDATED', 'PENDING_APPROVAL', 'APPROVED', 'FAILED'] as const;

async function main() {
  const apply = process.argv.includes('--apply');
  const app = await NestFactory.createApplicationContext(CorporateActionsModule, { logger: ['error', 'warn'] });

  try {
    const prisma = app.get(PrismaService);
    const service = app.get(CorporateActionService);

    if (apply) {
      const result = await app.get(CorporateActionScheduler).processDue();
      console.log(`\nBooked ${result.processed} action(s); ${result.waiting} still ahead of their date.`);
      for (const e of result.errors) console.log(`  not booked: ${e}`);
      return;
    }

    const prices = app.get(HistoricalPriceService);
    const settings = await service.settings();
    const due = await prisma.corporateAction.findMany({
      where: { status: { in: [...OPEN] }, effectiveDate: { lte: new Date() } },
      orderBy: { effectiveDate: 'asc' },
    });

    console.log(`\n${due.length} due action(s) — dry run\n`);
    for (const a of due) {
      const name = `${a.symbol} ${a.actionType} ${a.effectiveDate.toISOString().slice(0, 10)} (${a.id})`;
      const minimum = minimumConfidenceFor(a.actionType, settings.minimumConfidenceScore);
      let verdict = a.hasConflict ? 'WAITS: sources conflict' : a.confidenceScore >= minimum ? 'BOOKS' : '';

      if (!verdict && EVE_SPLIT_TYPES.has(a.actionType)) {
        const ex = a.exDate ?? a.effectiveDate;
        const exDay = ex.toISOString().slice(0, 10);
        const [eve, exc] = await Promise.all([
          prices.resolveClose(a.symbol, new Date(ex.getTime() - 86_400_000)),
          prices.resolveClose(a.symbol, ex),
        ]);
        const check = confirmSplitByPrice({
          multiplier: a.oldRatio && a.newRatio ? a.newRatio / a.oldRatio : NaN,
          eveClose: eve && eve.priceDate < exDay && eve.status === 'close' ? eve.price : null,
          exClose: exc && exc.priceDate === exDay && exc.status === 'close' ? exc.price : null,
        });
        verdict = check.confirmed ? `BOOKS (${check.reason})` : `WAITS: ${check.reason}`;
      }
      if (!verdict) verdict = `WAITS: confidence ${a.confidenceScore} below ${minimum}`;

      console.log(`${name}\n  ${verdict}`);
      if (verdict.startsWith('BOOKS')) {
        for (const c of await service.planDraft(a)) {
          const after = c.holdingUpdate ? `${c.holdingUpdate.quantity} @ ${c.holdingUpdate.averageCost}` : 'no holding change';
          console.log(
            `    ${c.impact.clientName}: ${c.impact.status}, ${c.impact.quantityBefore} → ${after}; ` +
              `${c.transactions.length} row(s)${c.impact.note ? `; ${c.impact.note}` : ''}`,
          );
        }
      }
    }
    console.log('\nDry run only. Re-run with --apply to book.');
  } finally {
    await app.close();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
