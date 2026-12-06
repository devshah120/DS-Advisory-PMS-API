/**
 * One-time backfill: runs the automatic sector classifier over every unmapped
 * security (Miscellaneous or no sector) — GESHIP, the gold and silver ETFs,
 * the US fund trackers — exactly as the weekly job and the Sector Allocation
 * button do.
 *
 *   npm run backfill:sector-classification            dry run: what would change
 *   npm run backfill:sector-classification -- --apply write it
 *
 * Manual sectors other than Miscellaneous are never touched. The local .env
 * points at the production database, so --apply writes to production.
 */
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { SectorClassifierModule } from '../../services/sector-classifier.module';
import { SectorClassifierService } from '../../services/sectorClassifierService';

async function main() {
  const apply = process.argv.includes('--apply');
  const app = await NestFactory.createApplicationContext(SectorClassifierModule, { logger: ['error', 'warn'] });
  try {
    const report = await app.get(SectorClassifierService).reclassifyUnmapped({ dryRun: !apply });

    console.log(`\n${apply ? 'Applied' : 'Dry run'} — ${report.examined} unmapped symbol(s) examined\n`);
    for (const c of report.classified) {
      console.log(
        `  ${c.symbol.padEnd(18)} ${c.from.padEnd(15)} -> ${c.to.padEnd(22)} ${c.industry.padEnd(34)} [${c.source}]`,
      );
    }
    if (report.unresolved.length) {
      console.log('\n  Still unmapped (no provider answer; retried weekly, or classify by hand):');
      for (const u of report.unresolved) console.log(`  ${u.symbol.padEnd(18)} ${u.sector.padEnd(15)} ${u.company}`);
    }
    console.log(`\n${report.cacheRefreshed} holding row(s) ${apply ? 'refreshed' : 'would refresh (counted on --apply only)'}.`);
  } finally {
    await app.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
