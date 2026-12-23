/**
 * Imports and undoes files against a real MongoDB, through the real services,
 * and checks the book returns to exactly what it was. Only the price source is
 * faked. It clears the database it runs on, so it refuses anything but localhost.
 *
 *   mongod --replSet rs0 --port 27099 --dbpath <empty folder>   (then rs.initiate())
 *   DATABASE_URL="mongodb://localhost:27099/undo_test?replicaSet=rs0&directConnection=true" \
 *     npx ts-node -T --project scripts/tsconfig.json scripts/verify-import-undo.ts
 */
import { AuditService } from '../src/audit/audit.service';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { HoldingsService } from '../src/holdings/holdings.service';
import { ImportChangeRecorder } from '../src/imports/universal/import-change-recorder.service';
import { ImportHistoryService } from '../src/imports/universal/import-history.service';
import { UniversalImportService } from '../src/imports/universal/universal-import.service';
import { TransactionsService } from '../src/transactions/transactions.service';

const url = process.env.DATABASE_URL ?? '';
if (!/^mongodb:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error('Refusing to run: DATABASE_URL is not a localhost database.');
  process.exit(1);
}

const prisma = new PrismaService();
const audit = new AuditService(prisma);
const market = { lookup: async (t: string) => ({ company: `${t} Ltd`, sector: 'Energy', industry: 'Oil', country: 'India', exchange: 'NSE', currentPrice: 150 }) };
const holdings = new HoldingsService(prisma, market as never, {} as never);
const transactions = new TransactionsService(prisma, audit);
const recorder = new ImportChangeRecorder(prisma);
const importer = new UniversalImportService(prisma, holdings, transactions, {} as never, {} as never, audit, recorder);
const history = new ImportHistoryService(prisma, audit);

const admin = { id: 'admin', role: 'SUPER_ADMIN' };
const manager = { id: 'pm1', role: 'PORTFOLIO_MANAGER' };
const stranger = { id: 'pm2', role: 'PORTFOLIO_MANAGER' };

let failures = 0;
const check = (name: string, ok: boolean, detail?: unknown) => {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : `\n      ${JSON.stringify(detail)}`}`);
};
const refused = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
    return '';
  } catch (e) {
    const r = (e as { getResponse?: () => { message?: string | string[] } }).getResponse?.();
    return [r?.message ?? (e as Error).message].flat().join(' ');
  }
};

let client = '';
let n = 0;
async function freshBook() {
  for (const m of ['importBatchChange', 'importBatch', 'transaction', 'holding', 'portfolioBaseline', 'client'] as const) await (prisma[m] as any).deleteMany();
  const c = await prisma.client.create({ data: { name: 'Test Client', broker: 'Kotak', accountNumber: `A${++n}`, benchmark: '', riskProfile: 'MODERATE', market: 'INDIA', currency: 'INR', ownerId: 'pm1' } as never });
  client = c.id;
  const buy = (symbol: string, quantity: number, amount: number) => holdings.recordTrade({ clientId: client, market: 'INDIA', symbol, side: 'BUY', quantity, amount, date: new Date('2026-07-10') }, admin);
  await buy('INFY', 100, 150033.33);
  await buy('TCS', 7, 21000.77);
  // As a real one would be after an Edit Security.
  await prisma.holding.updateMany({ where: { ticker: 'INFY.NS' }, data: { sector: 'Technology', company: 'Infosys Limited', currentPrice: 1555.5 } });
}

type Row = { action: string; symbol: string | null; quantity?: number; amount: number; date?: string };
const run = async (rows: Row[], o: { file?: string; final?: boolean; batchId?: string; mode?: 'holdings' | 'transactions' } = {}) =>
  importer.commit(
    {
      batchId: o.batchId, mode: o.mode ?? 'transactions', market: 'INDIA', fileName: o.file ?? 'trades.csv', presetName: null, previewedAt: new Date(Date.now() + 60_000).toISOString(), final: o.final ?? true,
      rows: rows.map((r, i) => ({ key: `r${i}`, line: i + 2, clientId: client, isin: null, currency: 'INR', confirmed: true, date: '2026-08-11', quantity: null, ...r })) as never,
    },
    manager,
  );

/** The whole book, less the timestamps a restore cannot and should not turn back. */
const book = async () => {
  const strip = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== 'updatedAt'));
  const [h, t] = await Promise.all([prisma.holding.findMany({ orderBy: { id: 'asc' } }), prisma.transaction.findMany({ orderBy: { id: 'asc' } })]);
  return JSON.stringify({ h: h.map(strip), t: t.map(strip) });
};

const FULL: Row[] = [
  { action: 'BUY', symbol: 'INFY', quantity: 33, amount: 51234.56 },
  { action: 'BUY', symbol: 'INFY', quantity: 10, amount: 15999.99, date: '2026-08-12' },
  { action: 'SELL', symbol: 'TCS', quantity: 7, amount: 24000 },
  { action: 'BUY', symbol: 'ONGC', quantity: 50, amount: 12000 },
  { action: 'BONUS', symbol: 'ONGC', quantity: 25, amount: 0, date: '2026-08-20' },
  { action: 'DIVIDEND', symbol: 'INFY', amount: 1800 },
  { action: 'REINVEST', symbol: 'ONGC', quantity: 2, amount: 500, date: '2026-08-21' },
  { action: 'FEE', symbol: null, amount: 236 },
];

async function main() {
  await prisma.$connect();

  console.log('\nEvery kind of row, then undo');
  await freshBook();
  const start = await book();
  const a = await run(FULL);
  check('all 8 rows booked', a.imported === 8, a.outcomes);
  let [item] = (await history.list({ market: 'INDIA' }, manager)).items;
  check('counts: 9 ledger rows, 1 opened, 1 updated, 1 closed', item.added === 9 && item.opened === 1 && item.updated === 1 && item.closed === 1, item);
  check('status completed and undoable', item.status === 'completed' && item.canUndo, item);
  const detail = await history.changes(a.batchId, manager);
  const infy = detail.holdings.find((h) => h.ticker === 'INFY.NS');
  check('INFY shows 100 -> 143, one entry for two buys', infy?.before?.quantity === 100 && infy?.after?.quantity === 143, detail.holdings);
  const plan = await history.check(a.batchId, manager);
  check('nothing stands in the way', plan.conflicts.length === 0 && plan.warnings.length === 0, plan);
  const undone = await history.rollback(a.batchId, manager);
  check('undo reports 9 removed, 1 restored, 1 reopened', undone.removed === 9 && undone.restored === 1 && undone.reopened === 1, undone);
  check('the book is byte-for-byte what it was', (await book()) === start);
  [item] = (await history.list({ market: 'INDIA' }, manager)).items;
  check('batch kept, marked rolled back', item.status === 'rolled_back' && !!item.rolledBackAt && !item.canUndo, item);
  check('rows still readable after undo', (await history.changes(a.batchId, manager)).transactions.length === 9);
  check('second undo refused', /already rolled back/.test(await refused(() => history.rollback(a.batchId, manager))));
  const again = await run(FULL);
  check('the same file can be imported again', again.imported === 8, again.outcomes);
  check('audit line written', (await prisma.auditLog.count({ where: { action: 'IMPORT_ROLLBACK', entityId: a.batchId } })) === 1);

  console.log('\nNewer import on the same holding');
  await freshBook();
  const s0 = await book();
  const first = await run([FULL[0]], { file: 'first.csv' });
  const s1 = await book();
  const second = await run([FULL[1]], { file: 'second.csv' });
  let why = await refused(() => history.rollback(first.batchId, manager));
  check('older import blocked, newer one named', /A newer import \(#.+ \/ second\.csv\) modified these rows/.test(why), why);
  check('a refused undo leaves the batch completed', (await prisma.importBatch.findUnique({ where: { id: first.batchId } }))?.status === 'completed');
  await history.rollback(second.batchId, manager);
  check('undoing the newer one returns to between the two', (await book()) === s1);
  await history.rollback(first.batchId, manager);
  check('then the older one can go', (await book()) === s0);

  console.log('\nChanges that were not imports');
  await freshBook();
  const b = await run([FULL[0]]);
  await holdings.recordTrade({ clientId: client, market: 'INDIA', symbol: 'INFY', side: 'BUY', quantity: 5, amount: 8000, date: new Date('2026-09-01') }, admin);
  why = await refused(() => history.rollback(b.batchId, manager));
  check('a later manual buy blocks', /INFY has later activity: buy on 2026-09-01/.test(why), why);

  await freshBook();
  const e = await run([FULL[0], FULL[7]]);
  const fee = await prisma.transaction.findFirst({ where: { type: 'FEES' } });
  await transactions.update(fee!.id, { amount: 999 } as never, admin);
  why = await refused(() => history.rollback(e.batchId, manager));
  check('an edited imported row blocks', /edited after this import/.test(why), why);

  await freshBook();
  const d = await run([FULL[0]]);
  await prisma.holding.updateMany({ where: { ticker: 'INFY.NS' }, data: { sector: 'IT Services', currentPrice: 1700 } });
  await transactions.createDividend({ clientId: client, ticker: 'INFY.NS', amount: 10, date: '2026-09-05' } as never, admin);
  const dc = await history.check(d.batchId, manager);
  check('a later dividend only warns', dc.conflicts.length === 0 && /1 dividend booked after this import \(INFY\)/.test(dc.warnings[0]), dc);
  await history.rollback(d.batchId, manager);
  const h = await prisma.holding.findFirst({ where: { ticker: 'INFY.NS' } });
  check('a later sector and price edit survives the undo', h?.quantity === 100 && h.sector === 'IT Services' && h.currentPrice === 1700 && h.marketValue === 170000, h);

  await freshBook();
  const o = await run([{ ...FULL[3], date: '2026-06-30' }], { mode: 'holdings' });
  await prisma.portfolioBaseline.create({ data: { clientId: client, baselineDate: new Date('2026-06-30T00:00:00Z'), openingPortfolioValue: 1, openingCash: 0 } });
  why = await refused(() => history.rollback(o.batchId, manager));
  check('an opening balance struck from the import blocks', /opening balance/.test(why), why);

  console.log('\nFailures and half-finished imports');
  await freshBook();
  const s = await book();
  const bad = await run([{ action: 'SELL', symbol: 'TCS', quantity: 99, amount: 1 }]);
  check('a failed row saves nothing', bad.failed === 1 && (await book()) === s && (await prisma.importBatchChange.count()) === 0, bad);
  check('and there is nothing to undo', !(await history.list({ market: 'INDIA' }, manager)).items[0].canUndo);
  const broken = await refused(() => recorder.record({ batchId: (bad as { batchId: string }).batchId, clientId: client, ticker: 'INFY.NS', references: ['x'] }, async () => undefined));
  check('a finished batch takes no more rows', /undone while/.test(broken), broken);
  const half = await run([FULL[0]], { final: false });
  check('an interrupted import reads as incomplete', (await history.list({ market: 'INDIA', status: 'open' }, manager)).items[0]?.id === half.batchId);
  const [undo, more] = await Promise.allSettled([history.rollback(half.batchId, manager), run([FULL[1], FULL[3]], { batchId: half.batchId })]);
  check('undo racing the running import: the undo wins', undo.status === 'fulfilled', undo);
  check('and none of the import is left behind', (await book()) === s, more);

  // Fails between the holding write and the ledger write.
  const failing = new HoldingsService(prisma, market as never, {} as never);
  const batch = await prisma.importBatch.create({ data: { userId: 'pm1', fileName: 'x', mode: 'transactions', clientIds: [client], status: 'open', heldAtStart: {} } });
  const dto = await failing.prepareTrade({ clientId: client, market: 'INDIA', symbol: 'INFY', side: 'BUY', quantity: 1, amount: 1, date: new Date('2026-08-11'), reference: 'boom' });
  await refused(() => recorder.record({ batchId: batch.id, clientId: client, ticker: 'INFY.NS', references: ['boom'] }, async (db) => {
    await failing.create(dto, admin, db);
    throw new Error('crash');
  }));
  check('a crash after the writes takes holding and ledger back', (await book()) === s && (await prisma.importBatchChange.count({ where: { batchId: batch.id } })) === 0);

  console.log('\nImports from before change history');
  const forget = (id: string) => prisma.importBatchChange.deleteMany({ where: { batchId: id } });
  await freshBook();
  const l0 = await book();
  const legacy = await run([FULL[3], FULL[4], FULL[6]]);
  await forget(legacy.batchId);
  await prisma.importBatch.update({ where: { id: legacy.batchId }, data: { status: 'DONE' } });
  await history.rollback(legacy.batchId, manager);
  check('one that only opened positions is undone', (await book()) === l0);
  const legacy2 = await run([FULL[0]]);
  await forget(legacy2.batchId);
  why = await refused(() => history.rollback(legacy2.batchId, manager));
  check('one that added to a holding is refused', /before change history was kept.*INFY/.test(why), why);

  console.log('\nWho may see it');
  check('another manager does not list it', (await history.list({ market: 'INDIA' }, stranger)).total === 0);
  check('and cannot undo it', /Import not found/.test(await refused(() => history.rollback(legacy2.batchId, stranger))));
  check('the US book does not list it', (await history.list({ market: 'US' }, manager)).total === 0);

  console.log('\nA large file');
  await freshBook();
  const big = await book();
  let id: string | undefined;
  for (let i = 0; i < 4; i++) {
    const r = await run(Array.from({ length: 100 }, (_, k) => ({ action: 'BUY', symbol: `SYM${i * 100 + k}`, quantity: 10, amount: 1000 })), { batchId: id, final: i === 3 });
    id = r.batchId;
  }
  const t0 = Date.now();
  const bigUndo = await history.rollback(id!, manager);
  check(`400 rows undone in ${Date.now() - t0} ms`, bigUndo.removed === 400 && (await book()) === big, bigUndo);

  console.log(failures ? `\n${failures} FAILED` : '\nAll passed');
  await prisma.$disconnect();
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
