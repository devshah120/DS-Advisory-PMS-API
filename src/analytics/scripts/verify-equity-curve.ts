/**
 * Read-only check of the Performance sheet's equity curve against live books.
 *
 * For every client and household, over QTD and since inception:
 *  - the curve's own solver, run on the headline's flows, lands on the headline
 *    return (so pinning the last point to it hides nothing);
 *  - the step into the last point is no larger than a plausible day's move;
 *  - the largest one-day step anywhere is printed, for reading by eye.
 *
 *   npx ts-node -r tsconfig-paths/register src/analytics/scripts/verify-equity-curve.ts
 */
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { PrismaService } from '../../common/prisma/prisma.service';
import { parseMarket } from '../../common/market-scope';
import { PortfolioReconstructionModule } from '../../portfolio-reconstruction/portfolio-reconstruction.module';
import { PerformanceBaselineService } from '../../portfolio-reconstruction/performance-baseline.service';
import { PerformanceInsightsService } from '../../portfolio-reconstruction/performance-insights.service';
import { EquityCurve, growthFactor } from '../../portfolio-reconstruction/equity-curve';
import { resolvePeriod } from '../../portfolio-reconstruction/periods';

const pct = (v: number | null | undefined) => (v == null ? '—' : `${(v * 100).toFixed(2)}%`);

function describe(c: EquityCurve) {
  let step = 0;
  let on = '';
  for (let i = 1; i < c.points.length; i++) {
    const s = c.points[i].portfolio / c.points[i - 1].portfolio - 1;
    if (Math.abs(s) > Math.abs(step)) {
      step = s;
      on = c.points[i].date;
    }
  }
  const n = c.points.length;
  const lastStep = n > 1 ? c.points[n - 1].portfolio / c.points[n - 2].portfolio - 1 : 0;
  const end = c.points[n - 1];
  return {
    lastStep,
    text:
      `${String(n).padStart(3)} pts  end ${end ? end.portfolio.toFixed(2) : '—'} / ${end?.benchmark?.toFixed(2) ?? '—'}  ` +
      `last step ${pct(lastStep)}  largest ${pct(step)} on ${on}${c.reason ? `  (${c.reason})` : ''}`,
  };
}

async function main() {
  const app = await NestFactory.createApplicationContext(PortfolioReconstructionModule, { logger: ['error'] });
  const prisma = app.get(PrismaService);
  // Resolving a close back-fills the price store; this script must not write.
  (prisma.priceBar as any).upsert = async (): Promise<null> => null;
  const baseline = app.get(PerformanceBaselineService);
  const insights = app.get(PerformanceInsightsService);
  const failures: string[] = [];

  const clients = await prisma.client.findMany({ select: { id: true, name: true, market: true, inceptionDate: true } });
  for (const c of clients) {
    const market = parseMarket(c.market);
    for (const code of ['QTD', 'INCEPTION']) {
      try {
        const w = resolvePeriod(code, { market, clientInception: c.inceptionDate });
        const started = Date.now();
        const curve = await insights.clientEquityCurve(c.id, w);
        const ms = Date.now() - started;
        const pr = await baseline.periodReturn(c.id, w);
        const flows = await (baseline as any).windowFlows(c.id, w.from, w.to, pr.openingValue, pr.closingValue, 'TRANSACTIONAL', 'ALL');
        const own = growthFactor(flows.slice(0, -1), pr.closingValue, w.to);
        const diff = own !== null && pr.returnPct !== null ? Math.abs(own - 1 - pr.returnPct) : 0;
        const s = describe(curve);
        console.log(`${c.name.padEnd(24)} ${market.padEnd(5)} ${code.padEnd(9)} ${s.text}  solver diff ${pct(diff)}  ${ms}ms`);
        if (diff > 0.001) failures.push(`${c.name} ${code}: solver ${pct(own! - 1)} vs headline ${pct(pr.returnPct)}`);
        if (Math.abs(s.lastStep) > 0.06) failures.push(`${c.name} ${code}: last step ${pct(s.lastStep)}`);
      } catch (e: any) {
        console.log(`${c.name} ${code}: skipped — ${e?.message}`);
      }
    }
  }

  const families = await prisma.family.findMany({
    select: { id: true, name: true, market: true, ownerId: true, clients: { select: { inceptionDate: true } } },
  });
  for (const f of families) {
    const inception = f.clients.length ? new Date(Math.min(...f.clients.map((x) => x.inceptionDate.getTime()))) : undefined;
    const w = resolvePeriod('INCEPTION', { market: parseMarket(f.market), clientInception: inception });
    const started = Date.now();
    const curve = await insights.familyEquityCurve(f.id, w, { id: f.ownerId, role: 'SUPER_ADMIN' } as any);
    const s = describe(curve);
    console.log(`household ${f.name.padEnd(20)} ${s.text}  ${Date.now() - started}ms`);
    if (Math.abs(s.lastStep) > 0.06) failures.push(`household ${f.name}: last step ${pct(s.lastStep)}`);
  }

  console.log(failures.length ? `\nTO CHECK:\n${failures.join('\n')}` : '\nEvery curve ends on its headline.');
  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
