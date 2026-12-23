/**
 * Books foreign trades through the real services against a real MongoDB and
 * checks that every screen values them the same way, in the book's currency.
 *
 * Quotes and FX come from Yahoo, so it needs a connection. It clears the
 * database it runs on, so it refuses anything but localhost.
 *
 *   mongod --replSet rs0 --port 27098 --dbpath <empty folder>   (then rs.initiate())
 *   DATABASE_URL="mongodb://localhost:27098/fx_test?replicaSet=rs0&directConnection=true" \
 *     npx ts-node -T --project scripts/tsconfig.json scripts/verify-trade-currency.ts
 */
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

const url = process.env.DATABASE_URL ?? '';
if (!/^mongodb:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error('Refusing to run: DATABASE_URL is not a localhost database.');
  process.exit(1);
}

import { AnalyticsModule } from '../src/analytics/analytics.module';
import { PerformanceService } from '../src/analytics/services/performance.service';
import { SnapshotService } from '../src/analytics/services/snapshot.service';
import { AuditModule } from '../src/audit/audit.module';
import { ClientsModule } from '../src/clients/clients.module';
import { ClientsService } from '../src/clients/clients.service';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { DashboardModule } from '../src/dashboard/dashboard.module';
import { DashboardService } from '../src/dashboard/dashboard.service';
import { FamiliesModule } from '../src/families/families.module';
import { FamiliesService } from '../src/families/families.service';
import { FxModule } from '../src/fx/fx.module';
import { FxSpotService } from '../src/fx/fx-spot.service';
import { HoldingsModule } from '../src/holdings/holdings.module';
import { HoldingsService } from '../src/holdings/holdings.service';
import { MarketModule } from '../src/market/market.module';
import { MarketService } from '../src/market/market.service';
import { PortfolioReconstructionModule } from '../src/portfolio-reconstruction/portfolio-reconstruction.module';
import { PerformanceInsightsService } from '../src/portfolio-reconstruction/performance-insights.service';
import { PortfolioReconstructionService } from '../src/portfolio-reconstruction/portfolio-reconstruction.service';
import { ReportsModule } from '../src/reports/reports.module';
import { ScheduleFaService } from '../src/reports/tax/schedule-fa.service';
import { TransactionsModule } from '../src/transactions/transactions.module';
import { TransactionsService } from '../src/transactions/transactions.service';

@Module({
  imports: [
    AuditModule, AnalyticsModule, ClientsModule, DashboardModule, FamiliesModule, FxModule, HoldingsModule,
    MarketModule, PortfolioReconstructionModule, ReportsModule, TransactionsModule,
  ],
})
class TestApp {}

const admin: any = { id: 'admin', role: 'SUPER_ADMIN' };
let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `\n      ${JSON.stringify(detail)}`}`);
};
/** Within 0.3%: the two sides may have asked for the rate a minute apart. */
const near = (a: number, b: number, tol = 0.003) => Math.abs(a - b) <= Math.abs(b) * tol;
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);

async function main() {
  const app = await NestFactory.createApplicationContext(TestApp, { logger: ['error'] });
  const get = <T>(t: new (...a: any[]) => T): T => app.get(t, { strict: false });
  const prisma = get(PrismaService);
  const holdings = get(HoldingsService);
  const fx = get(FxSpotService);
  const market = get(MarketService);

  for (const m of ['transaction', 'holding', 'portfolioBaseline', 'portfolioValuation', 'client', 'family', 'priceBar'] as const) {
    await (prisma[m] as any).deleteMany();
  }
  const family = await prisma.family.create({ data: { name: 'Test family', market: 'US', ownerId: 'pm1' } as never });
  const client = async (name: string, book: 'US' | 'INDIA') =>
    (
      await prisma.client.create({
        data: {
          name, broker: 'X', accountNumber: name, benchmark: '', riskProfile: 'MODERATE', market: book, currency: book === 'US' ? 'USD' : 'INR',
          ownerId: 'pm1', ...(book === 'US' ? { familyId: family.id } : {}), inceptionDate: day(daysAgo(30)),
        } as never,
      })
    ).id;
  const us = await client('US client', 'US');
  const india = await client('Indian client', 'INDIA');

  // ── The lookup and the rates ─────────────────────────────────────────────
  const toyota = await market.lookup('7203.T', 'US');
  check('7203.T is quoted in yen in the US workspace', toyota.currency === 'JPY' && toyota.currencyConfirmed && toyota.currentPrice! > 500, toyota);
  check('7203.T resolves in the Indian workspace too', (await market.lookup('7203.T', 'INDIA')).ticker === '7203.T');
  const vod = await market.lookup('VOD.L', 'US');
  check('VOD.L is in pounds, not pence', vod.currency === 'GBP' && vod.currentPrice! < 10 && !!vod.priceNote, vod);
  check('CSPX.L is in dollars', (await market.lookup('CSPX.L', 'US')).currency === 'USD');
  check('AAPL is in dollars', (await market.lookup('AAPL', 'US')).currency === 'USD');

  const bought = daysAgo(21);
  const tradeFx = await fx.pair('JPY', 'USD', day(bought));
  const spot = await fx.pair('JPY', 'USD', new Date());
  console.log(`      USD/JPY ${bought}: ${1 / tradeFx.rate} (${tradeFx.status} ${tradeFx.rateDate}); now ${1 / spot.rate}`);
  check('USD/JPY is around 100-250 on both dates', [tradeFx, spot].every((r) => 1 / r.rate > 100 && 1 / r.rate < 250));

  // ── Booking ──────────────────────────────────────────────────────────────
  const buy = (clientId: string, ticker: string, quantity: number, amountNative: number, tradeCurrency: string, rate: number) =>
    holdings.create(
      {
        clientId, ticker, company: ticker, quantity, averageCost: 0, currentPrice: 0, date: day(bought).toISOString(),
        ...(rate === 1 ? { averageCost: amountNative / quantity, amountInvested: amountNative } : { tradeCurrency, amountNative, fxRateToBase: rate }),
      } as any,
      admin,
    );
  const gbp = await fx.pair('GBP', 'USD', day(bought));
  await buy(us, '7203.T', 10, 25000, 'JPY', tradeFx.rate);
  await buy(us, 'VOD.L', 100, 120, 'GBP', gbp.rate);
  await buy(us, 'AAPL', 1, 200, 'USD', 1);
  const jpyInr = await fx.pair('JPY', 'INR', day(bought));
  await buy(india, '7203.T', 10, 25000, 'JPY', jpyInr.rate);

  const row = await prisma.transaction.findFirst({ where: { clientId: us, ticker: '7203.T' } });
  check(
    'the ledger row keeps yen, rate and dollars that multiply out',
    row!.tradeCurrency === 'JPY' && row!.priceNative === 2500 && Math.abs(row!.amount - row!.amountNative! * row!.fxRateToBase!) < 1e-9,
    row,
  );

  // ── Every screen, one answer ─────────────────────────────────────────────
  const gbpNow = await fx.pair('GBP', 'USD', new Date());
  const aapl = (await market.lookup('AAPL')).currentPrice!;
  const want = { '7203.T': 10 * toyota.currentPrice! * spot.rate, 'VOD.L': 100 * vod.currentPrice! * gbpNow.rate, AAPL: aapl } as Record<string, number>;
  const total = Object.values(want).reduce((a, b) => a + b, 0);
  console.log(`      expected: Toyota $${want['7203.T'].toFixed(2)}, Vodafone $${want['VOD.L'].toFixed(2)}, total $${total.toFixed(2)}`);

  const held = await holdings.findByClient(us, admin);
  check('Holdings values each line in dollars', held.length === 3 && held.every((h) => near(h.marketValue, want[h.ticker])), held.map((h) => [h.ticker, h.marketValue]));

  const snap = await get(SnapshotService).forClient(us);
  check('the snapshot agrees', near(snap.positions.reduce((s, p) => s + p.marketValue, 0), total));
  const dash = await get(DashboardService).getOverview('US', admin);
  check('the Dashboard agrees', near(dash.totalAUM, total), dash.totalAUM);
  check('the Dashboard day value agrees', near(dash.clientMovers[0]?.marketValue ?? 0, total, 0.02), dash.clientMovers);
  const list: any = (await get(ClientsService).findAll(admin, 0, 10)).data;
  check('the Clients list agrees', near(list.find((c: any) => c.id === us).portfolioValue, total), list.map((c: any) => [c.name, c.portfolioValue]));
  const inr = (await fx.pair('JPY', 'INR', new Date())).rate;
  check('the same stock is in rupees in the Indian book', near(list.find((c: any) => c.id === india).portfolioValue, 10 * toyota.currentPrice! * inr));
  const fam = await get(FamiliesService).aggregate(family.id, admin);
  check('the household agrees', near(fam.members[0].marketValue, total), fam.members);

  const rebuild = get(PortfolioReconstructionService);
  const now = await rebuild.reconstruct(us, new Date());
  check('the reconstruction agrees today', near(now.positions.reduce((s, p) => s + p.marketValue, 0), total), now.positions.map((p) => [p.ticker, p.marketValue, p.priceStatus]));
  const then = daysAgo(10);
  const past = await rebuild.reconstruct(us, day(then));
  const t = past.positions.find((p) => p.ticker === '7203.T')!;
  const bars = (await market.history('7203.T', daysAgo(20))).filter((b) => b.date <= then);
  const wantPast = bars[bars.length - 1].rawClose * (await fx.pair('JPY', 'USD', day(then))).rate;
  check(`on ${then} it uses that day's close and that day's rate`, near(t.closingPrice, wantPast, 1e-6) && t.priceStatus === 'close', [t, wantPast]);

  const perf: any = await get(PerformanceService).forClient(us, undefined, undefined, admin);
  const invested = 25000 * tradeFx.rate + 120 * gbp.rate + 200;
  const figures = { value: perf.data?.unrealizedValue, text: JSON.stringify(perf).slice(0, 700) };
  check('Performance values the book the same', near(figures.value ?? 0, total), figures);
  const curve = await get(PerformanceInsightsService).clientEquityCurve(us, { period: 'CUSTOM', label: '', from: day(daysAgo(20)), to: day(daysAgo(1)), clamped: false } as any);
  const levels = curve.points.map((p: any) => p.portfolio ?? p.value).filter((v: any) => typeof v === 'number');
  check('the growth curve has no currency jump in it', levels.length > 3 && levels.every((v: number) => v > 60 && v < 160), [curve.reason, levels]);

  const year = Number(bought.slice(0, 4));
  const fa = await get(ScheduleFaService).forClient(us, admin, year).catch((e: Error) => e);
  if (fa instanceof Error) check('Schedule FA runs', false, fa.message);
  else {
    const r = fa.rows.find((x) => x.ticker === '7203.T')!;
    check('Schedule FA closes Toyota in dollars', near(r.closingValueUsd, want['7203.T'], 0.1) && r.countryCode === '', r);
  }

  // ── Corrections and sales ────────────────────────────────────────────────
  const id = held.find((h) => h.ticker === '7203.T')!.id;
  await holdings.updateLot(id, row!.id, { fxRateToBase: 1 / 150 } as any, admin);
  let h = await prisma.holding.findUnique({ where: { id } });
  check('a corrected rate reaches the holding', Math.abs(h!.averageCost - 2500 / 150) < 1e-9 && h!.averageCostNative === 2500, h);
  await get(TransactionsService).update(row!.id, { amountNative: 30000 } as any, admin);
  h = await prisma.holding.findUnique({ where: { id } });
  check('a corrected yen amount reaches it from the other screen', Math.abs(h!.averageCost - 20) < 1e-9 && Math.abs(h!.averageCostNative! - 3000) < 1e-9, h);
  await holdings.create(
    { clientId: us, ticker: '7203.T', company: 'x', quantity: -10, averageCost: 0, currentPrice: 0, tradeCurrency: 'JPY', amountNative: 36000, fxRateToBase: 1 / 160 } as any,
    admin,
  );
  h = await prisma.holding.findUnique({ where: { id } });
  check('a full sale realises dollars at its own rate', h!.quantity === 0 && Math.abs(h!.realizedPnL - (36000 / 160 - 200)) < 1e-9, h);
  const spend = await holdings.create({ clientId: us, ticker: '7203.T', company: 'x', quantity: 1, averageCost: 0, currentPrice: 0, tradeCurrency: 'JPY', amountNative: 100 } as any, admin).catch((e: Error) => e.message);
  check('a yen trade without a rate is refused', typeof spend === 'string' && /rate/.test(spend), spend);
  void invested;

  await app.close();
  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
