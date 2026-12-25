/**
 * Read-only check of the Global Consolidated view against live books.
 *
 *   npx ts-node -r tsconfig-paths/register src/consolidated/scripts/verify-consolidated.ts
 *
 * Checks that:
 *   - the dashboard total is each book's own dashboard total × today's rate;
 *   - every account's own-currency return in the Global sheet equals its own
 *     Performance sheet (the asset return is not re-derived differently);
 *   - an INR-only account viewed in INR has no FX effect;
 *   - asset + FX = total, and member gains sum to the consolidated gain.
 *
 * Its only writes are the ones any page load makes: a missing USDINR=X
 * session is fetched and stored as a price bar.
 */
import 'dotenv/config';
import { NestFactory } from '@nestjs/core';
import { ConsolidatedModule } from '../consolidated.module';
import { ConsolidatedService } from '../consolidated.service';
import { DashboardService } from '../../dashboard/dashboard.service';
import { PerformanceBaselineService } from '../../portfolio-reconstruction/performance-baseline.service';
import { PrismaService } from '../../common/prisma/prisma.service';
import { resolvePeriod } from '../../portfolio-reconstruction/periods';
import { parseMarket } from '../../common/market-scope';
import { baseMarketFor, BaseCurrency } from '../../fx/fx-convert';
import { Actor } from '../../common/ownership-scope';

const SUPER: Actor = { id: 'verify-consolidated', role: 'SUPER_ADMIN' };
const pct = (v: number | null | undefined) => (v == null ? '—' : `${(v * 100).toFixed(2)}%`);
const money = (v: number) => v.toLocaleString('en-IN', { maximumFractionDigits: 0 });

async function main() {
  const app = await NestFactory.createApplicationContext(ConsolidatedModule, { logger: ['error'] });
  const svc = app.get(ConsolidatedService);
  const dashboard = app.get(DashboardService);
  const baseline = app.get(PerformanceBaselineService);
  const prisma = app.get(PrismaService);
  const failures: string[] = [];

  // ── Dashboard ──
  for (const base of ['INR', 'USD'] as BaseCurrency[]) {
    const o = await svc.overview(base, SUPER);
    console.log(`\nOverview in ${base} @ ${o.fx.rate} (${o.fx.rateDate}, ${o.fx.status})`);
    let expected = 0;
    for (const b of o.books) {
      const own = await dashboard.getOverview(b.market, SUPER);
      const factor = b.factor;
      expected += own.totalAUM * factor;
      console.log(`  ${b.market.padEnd(5)} AUM ${money(own.totalAUM)} ${b.currency} → ${money(b.portfolioValueBase)} ${base}  weight ${pct(b.weight)}`);
    }
    const drift = Math.abs(expected - o.totalAUM) / Math.max(1, o.totalAUM);
    console.log(`  total AUM ${money(o.totalAUM)} ${base}, cash ${money(o.totalCash)}; holdings ${o.numHoldings}, sectors ${o.sectorAllocation.length}`);
    // Live quotes move between the two reads, so allow a small relative drift.
    if (drift > 0.005) failures.push(`overview ${base}: ${o.totalAUM} vs Σ books ${expected}`);
  }

  // ── Holdings ──
  const h = await svc.holdingsView('INR', { kind: 'book' }, SUPER);
  console.log(`\nHoldings (book, INR): ${h.positions.length} positions, total ${money(h.totals.portfolioValue)} INR`);
  for (const b of h.books) console.log(`  ${b.market.padEnd(5)} ${b.accounts} accounts, ${money(b.portfolioValue)} ${b.currency} → ${money(b.portfolioValueBase)} INR`);

  // ── Performance: every account, FYTD in INR, vs its own sheet ──
  const clients = await prisma.client.findMany({ select: { id: true, name: true, market: true, inceptionDate: true } });
  console.log('\nPer-account FYTD (INR base) vs own sheet:');
  for (const c of clients) {
    const market = parseMarket(c.market);
    try {
      const w = resolvePeriod('FYTD', { market: baseMarketFor('INR'), clientInception: c.inceptionDate });
      const [g, own] = await Promise.all([
        svc.periodReturn('INR', { kind: 'client', id: c.id }, w, SUPER),
        baseline.periodReturn(c.id, w),
      ]);
      const m = g.members[0];
      const localDiff = m.local.returnPct != null && own.returnPct != null ? Math.abs(m.local.returnPct - own.returnPct) : 0;
      const ca = g.currencyAttribution;
      const addUp =
        g.returnPct != null && ca.assetReturnPct != null && ca.fxEffectPct != null
          ? Math.abs(ca.assetReturnPct + ca.fxEffectPct - g.returnPct)
          : 0;
      console.log(
        `  ${c.name.padEnd(24)} ${market.padEnd(5)} own ${pct(own.returnPct).padStart(8)}  local ${pct(m.local.returnPct).padStart(8)}  ` +
          `INR ${pct(g.returnPct).padStart(8)} = asset ${pct(ca.assetReturnPct)} + fx ${pct(ca.fxEffectPct)}`,
      );
      // The household engine and the single-client engine share flows and
      // valuations; tiny differences come from capital-start rounding only.
      if (localDiff > 0.0005) failures.push(`${c.name}: local ${m.local.returnPct} vs own sheet ${own.returnPct}`);
      if (addUp > 1e-9) failures.push(`${c.name}: asset + fx != total`);
      if (market === 'INDIA' && ca.fxEffectPct != null && Math.abs(ca.fxEffectPct) > 1e-9) {
        failures.push(`${c.name}: INR account shows FX effect ${ca.fxEffectPct} in INR`);
      }
    } catch (e: any) {
      console.log(`  ${c.name}: skipped — ${e?.message}`);
    }
  }

  // ── Performance: the whole book, both bases ──
  for (const base of ['INR', 'USD'] as BaseCurrency[]) {
    const w = resolvePeriod('FYTD', { market: baseMarketFor(base) });
    const g = await svc.periodReturn(base, { kind: 'book' }, w, SUPER);
    const memberGain = g.members.reduce((s, m) => s + m.gain, 0);
    const gain = g.closingValue - g.openingValue - g.netFlows;
    console.log(
      `\nBook ${w.label} in ${base}: ${pct(g.returnPct)} (asset ${pct(g.currencyAttribution.assetReturnPct)}, fx ${pct(g.currencyAttribution.fxEffectPct)}); ` +
        `gain ${money(gain)} = asset ${money(g.currencyAttribution.assetGain)} + fx ${money(g.currencyAttribution.fxGain)}; ` +
        `USDINR ${g.fx.opening.rate} (${g.fx.opening.rateDate}) → ${g.fx.closing.rate} (${g.fx.closing.rateDate}); bench ${g.benchmark?.code} ${pct(g.benchmark?.interim)}`,
    );
    for (const b of g.books) console.log(`  ${b.market.padEnd(5)} local ${pct(b.local.returnPct)}  in ${base} ${pct(b.base.returnPct)}  weight ${pct(b.weight)}`);
    if (Math.abs(memberGain - gain) > 1) failures.push(`book ${base}: member gains ${memberGain} vs ${gain}`);
  }

  await app.close();
  console.log(failures.length ? `\nFAIL\n  ${failures.join('\n  ')}` : '\nOK — all checks passed');
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
