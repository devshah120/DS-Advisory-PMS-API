/**
 * End-to-end check of the demerger engine against a REAL MongoDB, in a
 * throwaway database on the same cluster. Never touches the live book.
 *
 *   npx ts-node -T -r tsconfig-paths/register scripts/verify-demerger.ts
 *
 * The database name is DATABASE_URL's with `_demerger_verify` appended; the
 * script refuses to run if that would be the live database, and drops it at
 * the end, pass or fail. What it proves that the unit tests cannot: the
 * interactive transaction, the ledger's unique key, the REVERSED-row reclaim,
 * the post-write replay check, rollback, and amend.
 */
import 'dotenv/config';

const LIVE_URL = process.env.DATABASE_URL ?? '';
const match = LIVE_URL.match(/^(mongodb(?:\+srv)?:\/\/[^/]+\/)([^?]+)(.*)$/);
if (!match) throw new Error('DATABASE_URL has no database name to derive a scratch one from.');
const SCRATCH_DB = `${match[2]}_demerger_verify`;
process.env.DATABASE_URL = `${match[1]}${SCRATCH_DB}${match[3]}`;

// Imported after the URL swap: PrismaService reads it when constructed.
// eslint-disable-next-line import/first
import { NestFactory } from '@nestjs/core';
// eslint-disable-next-line import/first
import { MongoClient } from 'mongodb';
// eslint-disable-next-line import/first
import { PrismaService } from '../src/common/prisma/prisma.service';
// eslint-disable-next-line import/first
import { CorporateActionsModule } from '../src/corporate-actions/corporate-actions.module';
// eslint-disable-next-line import/first
import { CorporateActionService } from '../src/corporate-actions/corporate-action.service';
// eslint-disable-next-line import/first
import { DemergerService } from '../src/corporate-actions/demerger.service';
// eslint-disable-next-line import/first
import { replayLots } from '../src/analytics/calculators/tax-lots';
// eslint-disable-next-line import/first
import { assertLedgerWritesAllowed } from '../src/corporate-actions/demerger-lock';

const ACTOR = { id: 'system:verify-demerger', role: 'SUPER_ADMIN' } as const;
const d = (s: string) => new Date(`${s}T00:00:00.000Z`);

const TERMS = {
  market: 'INDIA' as const,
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
};

let passed = 0;
let failed = 0;
function check(label: string, ok: boolean, detail = '') {
  ok ? passed++ : failed++;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
}
const near = (a: number | undefined, b: number, tol = 1e-4) => a !== undefined && Math.abs(a - b) <= tol;

async function main() {
  if (SCRATCH_DB === match![2]) throw new Error('Refusing to run against the live database.');
  console.log(`\nDemerger engine — end-to-end on scratch database "${SCRATCH_DB}"\n`);

  const mongo = new MongoClient(process.env.DATABASE_URL!);
  await mongo.connect();
  const db = mongo.db();
  // The two keys the engine's safety rests on. Prisma does not create them.
  await db.collection('corporate_action_ledger').createIndex({ corporateActionId: 1, clientId: 1 }, { unique: true });
  await db.collection('corporate_actions').createIndex({ fingerprint: 1 }, { unique: true });

  const app = await NestFactory.createApplicationContext(CorporateActionsModule, { logger: ['error'] });
  try {
    const prisma = app.get(PrismaService);
    const engine = app.get(CorporateActionService);
    const demergers = app.get(DemergerService);

    const client = async (name: string) =>
      prisma.client.create({
        data: { name, broker: 'verify', accountNumber: 'verify', benchmark: 'Nifty 50', riskProfile: 'MODERATE', currency: 'INR', market: 'INDIA' },
      });
    const holding = (clientId: string, ticker: string, quantity: number, averageCost: number) =>
      prisma.holding.create({
        data: { clientId, ticker, company: 'HEG Limited', sector: 'Industrials', industry: 'Electrical Equipment & Parts', country: 'India', exchange: 'NSE', quantity, averageCost, currentPrice: 698.45, marketValue: quantity * 698.45 },
      });
    const buy = (clientId: string, date: string, quantity: number, price: number, ticker = 'HEG.NS') =>
      prisma.transaction.create({ data: { clientId, ticker, type: 'BUY', quantity, price, amount: quantity * price, date: d(date) } });
    const sell = (clientId: string, date: string, quantity: number, price: number, ticker = 'HEG.NS') =>
      prisma.transaction.create({ data: { clientId, ticker, type: 'SELL', quantity, price, amount: quantity * price, date: d(date) } });
    const holdingsOf = async (clientId: string) =>
      new Map((await prisma.holding.findMany({ where: { clientId } })).map((h) => [h.ticker, h]));

    // ── Arrange ─────────────────────────────────────────────────────────────
    const jyoti = await client('Verify Jyoti'); // bulk-import style: one 1-July lot
    await buy(jyoti.id, '2026-07-01', 50, 687.01);
    await holding(jyoti.id, 'HEG.NS', 50, 687.01);

    const two = await client('Verify TwoLots'); // a long-term lot and a recent one
    await buy(two.id, '2024-03-01', 30, 400);
    await buy(two.id, '2026-08-03', 20, 700);
    await holding(two.id, 'HEG.NS', 50, (30 * 400 + 20 * 700) / 50);

    const exited = await client('Verify Exited'); // sold out BEFORE the record date: not entitled
    await buy(exited.id, '2026-07-15', 10, 650);
    await sell(exited.id, '2026-08-20', 10, 720);

    const drifted = await client('Verify Drifted'); // holding 52, ledger 50
    await buy(drifted.id, '2026-07-01', 50, 690);
    const driftHolding = await holding(drifted.id, 'HEG.NS', 52, 690);

    // ── 1. A drifted ledger blocks the whole run, and nothing is written ────
    console.log('1. Blocked run is all-or-nothing');
    const first = await demergers.create(TERMS, ACTOR, true);
    check('run FAILED on the drifted client', first.demerger.status === 'FAILED', first.error?.slice(0, 120) ?? '');
    check('no demerger rows written', (await prisma.transaction.count({ where: { corporateActionId: first.demerger.id } })) === 0);
    check('Jyoti still holds HEG.NS at 687.01', near((await holdingsOf(jyoti.id)).get('HEG.NS')?.averageCost, 687.01));

    // ── 2. Fix the ledger, re-run the FAILED action ─────────────────────────
    console.log('\n2. Re-run after the fix');
    await prisma.holding.update({ where: { id: driftHolding.id }, data: { quantity: 50 } });
    const run = await engine.process(first.demerger.id, ACTOR);
    const id = first.demerger.id;
    check('PROCESSED, reconciled', run.reconciliation.status === 'RECONCILED', run.reconciliation.message);
    check('three entitled clients processed', run.clientsProcessed === 3, `${run.clientsProcessed}`);

    const j = await holdingsOf(jyoti.id);
    check('Jyoti: HEG.NS renamed away', !j.has('HEG.NS'));
    check('Jyoti: HEGAM.NS 50 @ 189.6148', j.get('HEGAM.NS')?.quantity === 50 && near(j.get('HEGAM.NS')?.averageCost, 189.61476));
    check('Jyoti: HEGAM company renamed', j.get('HEGAM.NS')?.company === 'HEG Advanced Materials Limited');
    check('Jyoti: HEGRAPHITE.NS 50 @ 497.3952', j.get('HEGRAPHITE.NS')?.quantity === 50 && near(j.get('HEGRAPHITE.NS')?.averageCost, 497.39524));

    const rows = await prisma.transaction.findMany({ where: { corporateActionId: id } });
    check('every demerger row is non-cash', rows.every((r) => r.amount === 0));
    check(
      'every opened lot carries its acquisition date',
      rows.filter((r) => (r.quantity ?? 0) > 0).every((r) => r.acquisitionDate !== null),
    );
    check('the exited client got nothing', rows.every((r) => r.clientId !== exited.id));

    const twoRows = await prisma.transaction.findMany({ where: { clientId: two.id } });
    const lots = replayLots(twoRows, { market: 'INDIA' }).openLots.filter((l) => l.ticker === 'HEGRAPHITE.NS');
    check(
      'TwoLots: HEGRAPHITE lots keep 2024-03-01 and 2026-08-03',
      lots.map((l) => l.acquiredOn.toISOString().slice(0, 10)).join(',') === '2024-03-01,2026-08-03',
    );
    check('TwoLots: lot costs are 72.4% of 400 and 700', near(lots[0]?.unitCost, 289.6) && near(lots[1]?.unitCost, 506.8));

    // ── 3. Idempotency ──────────────────────────────────────────────────────
    console.log('\n3. Idempotency');
    let refused = false;
    try {
      await demergers.create(TERMS, ACTOR, true);
    } catch (e) {
      refused = (e as Error).name === 'ConflictException' || /already exists/.test((e as Error).message);
    }
    check('a second entry of the same scheme is refused', refused);
    let reprocess = false;
    try {
      await engine.process(id, ACTOR);
    } catch {
      reprocess = true;
    }
    check('re-processing a PROCESSED action is refused', reprocess);
    let dup = false;
    try {
      await prisma.corporateActionLedger.create({
        data: { corporateActionId: id, clientId: jyoti.id, symbol: 'HEG.NS', quantityBefore: 0, quantityAfter: 0, averageCostBefore: 0, averageCostAfter: 0, marketValueBefore: 0, marketValueAfter: 0 },
      });
    } catch {
      dup = true;
    }
    check('the ledger unique key is enforced in the database', dup);

    // ── 4. Rollback ─────────────────────────────────────────────────────────
    console.log('\n4. Rollback');
    const rolled = await demergers.rollback(id, ACTOR, 'verify');
    check('rolled back 3 clients', rolled.clientsReversed === 3, `${rolled.transactionsDeleted} rows deleted`);
    const jr = await holdingsOf(jyoti.id);
    check('Jyoti: HEG.NS restored 50 @ 687.01', jr.get('HEG.NS')?.quantity === 50 && near(jr.get('HEG.NS')?.averageCost, 687.01));
    check('Jyoti: HEG.NS company restored', jr.get('HEG.NS')?.company === 'HEG Limited');
    check('Jyoti: HEGRAPHITE removed', !jr.has('HEGRAPHITE.NS') && !jr.has('HEGAM.NS'));
    check('TwoLots: average cost restored', near((await holdingsOf(two.id)).get('HEG.NS')?.averageCost, 520));
    check('no demerger rows remain', (await prisma.transaction.count({ where: { corporateActionId: id } })) === 0);
    check('ledger lines kept, REVERSED', (await prisma.corporateActionLedger.count({ where: { corporateActionId: id, status: 'REVERSED' } })) === 3);
    check('action CANCELLED', (await prisma.corporateAction.findUnique({ where: { id } }))?.status === 'CANCELLED');

    // ── 5. Amend re-runs on new terms, reclaiming the same ledger lines ─────
    console.log('\n5. Amend');
    const amended = await demergers.amend(id, { ...TERMS, parentCostPct: 30, resultingCostPct: 70 }, ACTOR);
    check('amended run PROCESSED', amended.demerger.status === 'PROCESSED', amended.error ?? '');
    const ja = await holdingsOf(jyoti.id);
    check('Jyoti: HEGAM @ 30% of 687.01', near(ja.get('HEGAM.NS')?.averageCost, 206.103));
    check('ledger lines re-claimed, not duplicated', (await prisma.corporateActionLedger.count({ where: { corporateActionId: id } })) === 3);

    // ── 5b. Fractions: a 1-for-3 scheme with the trustee's cash entered ─────
    console.log('\n5b. Fractional entitlement sold for cash');
    const fractional = await demergers.amend(
      id,
      { ...TERMS, entitlementRatio: 1 / 3, fractionCashPerShare: 540, fractionPaymentDate: '2026-11-28' },
      ACTOR,
    );
    check('fractional run PROCESSED and reconciled', fractional.demerger.status === 'PROCESSED', fractional.error ?? '');
    const jf = await holdingsOf(jyoti.id);
    check('Jyoti holds 16 whole HEGRAPHITE (50 ÷ 3 = 16.67)', near(jf.get('HEGRAPHITE.NS')?.quantity, 16, 1e-9));
    const sale = await prisma.transaction.findFirst({ where: { clientId: jyoti.id, corporateActionId: id, type: 'SELL' } });
    check('the 2/3 fraction is sold for 360 cash', near(sale?.amount, 360, 1e-6) && near(sale?.quantity, 2 / 3, 1e-9));
    const gains = replayLots(await prisma.transaction.findMany({ where: { clientId: jyoti.id } }), { market: 'INDIA' }).gains;
    check('FIFO reports the fraction from the 1-July purchase', gains.length === 1 && gains[0].acquiredOn.toISOString().startsWith('2026-07-01'));

    // ── 7. The lock on ordinary write paths ─────────────────────────────────
    console.log('\n7. Ledger lock');
    const isRefused = async (touch: Parameters<typeof assertLedgerWritesAllowed>[1][number]) => {
      try {
        await assertLedgerWritesAllowed(prisma, [touch]);
        return false;
      } catch {
        return true;
      }
    };
    check('a back-dated HEG buy before the record date is refused', await isRefused({ ticker: 'HEG.NS', type: 'BUY', date: d('2026-08-01') }));
    check('a new HEG.NS trade after the rename is refused', await isRefused({ ticker: 'HEG.NS', type: 'SELL', date: d('2026-11-20') }));
    check("editing the demerger's own fraction sale is refused", await isRefused({ ticker: 'HEGRAPHITE.NS', type: 'SELL', date: d('2026-11-28'), corporateActionId: id }));
    check('an ordinary HEGAM trade after the record date passes', !(await isRefused({ ticker: 'HEGAM.NS', type: 'BUY', date: d('2026-11-20') })));

    // ── 6. Rollback refuses when something is booked on top ────────────────
    console.log('\n6. Rollback guard');
    await sell(jyoti.id, '2026-11-28', 10, 557.65, 'HEGRAPHITE.NS');
    let guarded = false;
    try {
      await demergers.rollback(id, ACTOR, 'should refuse');
    } catch (e) {
      guarded = /later row/.test((e as Error).message);
    }
    check('rollback refused over a later HEGRAPHITE sale', guarded);
    check('booking left intact', (await prisma.corporateAction.findUnique({ where: { id } }))?.status === 'PROCESSED');
  } finally {
    await app.close();
    await db.dropDatabase();
    await mongo.close();
    console.log(`\nScratch database "${SCRATCH_DB}" dropped.`);
  }

  console.log(`\n${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
