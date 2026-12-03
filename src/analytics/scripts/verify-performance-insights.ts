/**
 * Read-only check of the Performance sheet's matrix and attribution against
 * live books: for every client and household, over QTD and since inception,
 * the securities' gains plus account-level charges must equal the sheet's Net
 * Gain, and the matrix's since-inception cell must equal the INCEPTION headline.
 *
 *   npx ts-node -r tsconfig-paths/register src/analytics/scripts/verify-performance-insights.ts
 */
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { PrismaService } from '../../common/prisma/prisma.service';
import { parseMarket } from '../../common/market-scope';
import { PortfolioReconstructionModule } from '../../portfolio-reconstruction/portfolio-reconstruction.module';
import { PerformanceBaselineService } from '../../portfolio-reconstruction/performance-baseline.service';
import { FamilyPerformanceService } from '../../portfolio-reconstruction/family-performance.service';
import { PerformanceInsightsService } from '../../portfolio-reconstruction/performance-insights.service';
import { resolvePeriod } from '../../portfolio-reconstruction/periods';

async function main() {
  const app = await NestFactory.createApplicationContext(PortfolioReconstructionModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  const baseline = app.get(PerformanceBaselineService);
  const family = app.get(FamilyPerformanceService);
  const insights = app.get(PerformanceInsightsService);

  const clients = await prisma.client.findMany({ select: { id: true, name: true, market: true, inceptionDate: true } });
  const families = await prisma.family.findMany({
    select: { id: true, name: true, market: true, ownerId: true, clients: { select: { inceptionDate: true } } },
  });

  let worst = 0;
  let checked = 0;
  const failures: string[] = [];
  const pct = (v: number | null | undefined) => (v == null ? '—' : `${(v * 100).toFixed(2)}%`);

  for (const c of clients) {
    const market = parseMarket(c.market);
    for (const code of ['QTD', 'INCEPTION']) {
      try {
        const w = resolvePeriod(code, { market, clientInception: c.inceptionDate });
        const [pr, attr] = await Promise.all([baseline.periodReturn(c.id, w), insights.clientAttribution(c.id, w)]);
        const sheetGain = pr.closingValue - pr.openingValue - pr.netFlows;
        const diff = Math.abs(sheetGain - attr.securitiesGain - attr.unattributedGain);
        worst = Math.max(worst, diff);
        checked += 1;
        if (diff > 0.5) failures.push(`${c.name} (${c.id}) ${code}: sheet ${sheetGain.toFixed(2)} [open ${pr.openingValue.toFixed(2)} close ${pr.closingValue.toFixed(2)} flows ${pr.netFlows.toFixed(2)}] vs attribution book ${attr.portfolioGain.toFixed(2)} secs ${attr.securitiesGain.toFixed(2)} fees ${attr.unattributedGain.toFixed(2)} residual ${attr.residual.toFixed(4)}`);
        if (code === 'QTD') {
          const top = attr.top[0];
          const bottom = attr.bottom[0];
          console.log(
            `${c.name.padEnd(24)} ${market.padEnd(5)} QTD gain ${sheetGain.toFixed(0).padStart(10)}  ` +
              `secs ${attr.rows.length}  top ${top ? `${top.symbol} ${pct(top.contribution)}` : '—'}  ` +
              `bottom ${bottom ? `${bottom.symbol} ${pct(bottom.contribution)}` : '—'}  Σcontrib ${pct(attr.totalContribution)} vs MWRR ${pct(pr.returnPct)}`,
          );
        }
      } catch (e: any) {
        console.log(`${c.name} ${code}: skipped — ${e?.message}`);
      }
    }
    try {
      const m = await insights.clientMatrix(c.id, new Date(), market, c.inceptionDate);
      const si = m.columns.find((x) => x.key === 'SI')!;
      const w = resolvePeriod('INCEPTION', { market, clientInception: c.inceptionDate });
      const pr = await baseline.periodReturn(c.id, w);
      if (si.returnPct !== pr.returnPct) failures.push(`${c.name} matrix SI ${si.returnPct} vs headline ${pr.returnPct}`);
      if (c === clients[0]) {
        console.log('\nmatrix sample:', m.columns.map((x) => `${x.label}=${x.available ? pct(x.returnPct) : '—'}`).join('  '), '\n');
      }
    } catch (e: any) {
      failures.push(`${c.name} matrix: ${e?.message}`);
    }
  }

  for (const f of families) {
    const market = parseMarket(f.market);
    const inception = f.clients.length
      ? new Date(Math.min(...f.clients.map((x) => x.inceptionDate.getTime())))
      : undefined;
    const actor = { id: f.ownerId, role: 'SUPER_ADMIN' } as any;
    try {
      const w = resolvePeriod('QTD', { market, clientInception: inception });
      const [fr, attr] = await Promise.all([
        family.periodReturn(f.id, w, actor),
        insights.familyAttribution(f.id, w, actor),
      ]);
      const sheetGain = fr.closingValue - fr.openingValue - fr.netFlows;
      const diff = Math.abs(sheetGain - attr.securitiesGain - attr.unattributedGain);
      worst = Math.max(worst, diff);
      checked += 1;
      if (diff > 0.5) failures.push(`household ${f.name} (${f.id}): sheet ${sheetGain.toFixed(2)} vs ${(attr.securitiesGain + attr.unattributedGain).toFixed(2)}`);
      console.log(`household ${f.name.padEnd(20)} QTD gain ${sheetGain.toFixed(0).padStart(10)}  secs ${attr.rows.length}  lateEntrants ${fr.lateEntrants.length}`);
    } catch (e: any) {
      console.log(`household ${f.name}: skipped — ${e?.message}`);
    }
  }

  console.log(`\n${checked} windows checked; largest difference ${worst.toFixed(6)}`);
  console.log(failures.length ? `FAILURES:\n${failures.join('\n')}` : 'All reconcile.');
  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
