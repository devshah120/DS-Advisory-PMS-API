/**
 * Reviews, applies and undoes corporate actions against a real MongoDB, through
 * the module exactly as the app wires it, and checks every book against its own
 * ledger. No API key is read and nothing is fetched. It clears the database it
 * runs on, so it refuses anything but localhost.
 *
 *   mongod --replSet rs0 --port 27099 --dbpath <empty folder>   (then rs.initiate())
 *   DATABASE_URL="mongodb://localhost:27099/hub_test?replicaSet=rs0&directConnection=true" \
 *     npx ts-node -T --project scripts/tsconfig.json scripts/verify-corporate-actions-hub.ts
 */
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

const url = process.env.DATABASE_URL ?? '';
if (!/^mongodb:\/\/(localhost|127\.0\.0\.1)[:/]/.test(url)) {
  console.error('Refusing to run: DATABASE_URL is not a localhost database.');
  process.exit(1);
}
// Blank, not deleted: the config loader reads .env, which does not replace a variable that is set.
for (const key of ['MASSIVE_API_KEY', 'EODHD_API_KEY', 'ALPHAVANTAGE_API_KEY', 'SEC_EDGAR_USER_AGENT', 'FMP_API_KEY']) process.env[key] = '';

import { AuditModule } from '../src/audit/audit.module';
import { PrismaService } from '../src/common/prisma/prisma.service';
import { CorporateActionScheduler } from '../src/corporate-actions/corporate-action.scheduler';
import { CorporateActionService } from '../src/corporate-actions/corporate-action.service';
import { CorporateActionsModule } from '../src/corporate-actions/corporate-actions.module';
import { CorporateActionsHubService } from '../src/corporate-actions/hub/corporate-actions-hub.service';
import { replayLots } from '../src/holdings/ledger-replay';
import { ImportHistoryService } from '../src/imports/universal/import-history.service';

@Module({ imports: [AuditModule, CorporateActionsModule] })
class TestApp {}

const admin = { id: 'admin', role: 'SUPER_ADMIN' };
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
const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const close = (a: number, b: number) => Math.abs(a - b) < 1e-6;

async function main() {
  const app = await NestFactory.createApplicationContext(TestApp, { logger: false });
  const prisma = app.get(PrismaService, { strict: false });
  const hub = app.get(CorporateActionsHubService, { strict: false });
  const engine = app.get(CorporateActionService, { strict: false });
  const scheduler = app.get(CorporateActionScheduler, { strict: false });
  const history = app.get(ImportHistoryService, { strict: false });

  const clear = async () => {
    for (const m of ['importBatchChange', 'importBatch', 'corporateActionLedger', 'corporateActionAuditLog', 'corporateAction', 'filingAlert', 'apiQuotaUsage', 'corporateActionSyncState', 'transaction', 'holding', 'portfolioBaseline', 'client'] as const) {
      await (prisma[m] as any).deleteMany();
    }
  };
  let n = 0;
  const client = async (name: string, market: 'US' | 'INDIA' = 'US', over: object = {}) =>
    (await prisma.client.create({ data: { name, broker: 'X', accountNumber: `A${++n}`, benchmark: '', riskProfile: 'MODERATE', market, currency: market === 'US' ? 'USD' : 'INR', ownerId: 'pm1', ...over } as never })).id;
  /** Books trades and a holding that agrees with them. */
  const book = async (clientId: string, ticker: string, trades: Array<[string, number, number, string?]>, over: object = {}) => {
    const rows = [];
    for (const [date, quantity, price, entered] of trades) {
      rows.push(
        await prisma.transaction.create({
          data: { clientId, ticker, type: quantity > 0 ? 'BUY' : 'SELL', quantity: Math.abs(quantity), price, amount: Math.abs(quantity) * price, date: day(date), createdAt: day(entered ?? date), description: '' } as never,
        }),
      );
    }
    const { quantity, costBasis } = replayLots(rows as never);
    if (quantity > 0) {
      await prisma.holding.create({
        data: { clientId, ticker, company: `${ticker} Inc`, sector: 'Technology', industry: 'x', country: 'x', exchange: 'x', quantity, averageCost: costBasis / quantity, currentPrice: 100, marketValue: quantity * 100, ...over },
      });
    }
    return rows;
  };
  /** Everything a client holds and has traded, without the fields every write touches. */
  const books = async () => {
    const strip = ({ updatedAt: _u, marketValue, unrealizedPnL: _p, ...r }: any) => ({
      ...r,
      ...(marketValue === undefined ? {} : { marketValue: Math.round(marketValue * 100) / 100, averageCost: Number(r.averageCost.toFixed(6)) }),
    });
    return JSON.stringify([(await prisma.holding.findMany({ orderBy: { id: 'asc' } })).map(strip), (await prisma.transaction.findMany({ orderBy: { id: 'asc' } })).map(strip)]);
  };
  const held = async (clientId: string, ticker: string) => prisma.holding.findUnique({ where: { clientId_ticker: { clientId, ticker } } });
  /** Every holding equals what its own ledger replays to. */
  const replays = async () => {
    const off: unknown[] = [];
    for (const h of await prisma.holding.findMany()) {
      const { quantity, costBasis } = replayLots((await prisma.transaction.findMany({ where: { clientId: h.clientId, ticker: h.ticker }, orderBy: { date: 'asc' } })) as never);
      if (!close(quantity, h.quantity) || (quantity > 0 && Math.abs(costBasis / quantity - h.averageCost) > 1e-4)) off.push([h.ticker, h.quantity, quantity, h.averageCost, costBasis / quantity]);
    }
    return off;
  };
  const event = (over: object) => hub.addEvent({ market: 'US', tier: 'COMPANY_IR', symbol: 'APH', exDate: '2026-09-03', ...over } as never, admin);
  /** Applies, checks the ledger explains the holdings, undoes, and checks the books are exactly as before. */
  const roundTrip = async (name: string, id: string, apply: object, expect: () => Promise<[boolean, unknown?]>) => {
    const before = await books();
    await hub.apply(id, apply as never, admin);
    const [ok, detail] = await expect();
    check(`${name}: figures`, ok, detail);
    const off = await replays();
    check(`${name}: the ledger explains every holding`, off.length === 0, off);
    const plan = await hub.undoCheck(id);
    check(`${name}: nothing blocks the undo`, plan.conflicts.length === 0, plan);
    await hub.undo(id, undefined, admin);
    const after = await books();
    const at = [...after].findIndex((ch, i) => ch !== before[i]);
    check(`${name}: undo restores the books exactly`, after === before, { before: before.slice(Math.max(0, at - 160), at + 60), after: after.slice(Math.max(0, at - 160), at + 60) });
  };

  /* ── Splits, late uploads and double application ─────────────────────────── */
  await clear();
  const a = await client('Alpha');
  const b = await client('Beta');
  const c = await client('Gamma');
  const legacy = await client('Delta');
  await book(a, 'APH', [['2026-07-10', 100, 100], ['2026-09-10', 50, 60]]); // 50 bought after the ex-date
  await book(b, 'APH', [['2026-07-10', 40, 100], ['2026-08-10', -10, 120]]);
  const fileRow = await book(c, 'APH', [['2026-07-01', 80, 50, '2026-10-05']]);
  const batch = await prisma.importBatch.create({ data: { userId: 'u', fileName: 'gamma.csv', mode: 'holdings', clientIds: [c], status: 'completed', imported: 1, heldAtStart: {}, asOf: day('2026-10-01') } as never });
  await prisma.importBatchChange.create({ data: { batchId: batch.id, clientId: c, entityType: 'transaction', entityId: fileRow[0].id, changeType: 'inserted', afterJson: {} } });

  const split = await event({ actionType: 'STOCK_SPLIT', oldRatio: 1, newRatio: 2 });
  const queue = await hub.queue();
  check('a manual split waits in the queue with its holders counted', queue.length === 1 && queue[0].affectedClients === 3 && queue[0].status === 'PENDING_APPROVAL', queue[0]);
  const again = await event({ actionType: 'STOCK_SPLIT', oldRatio: 1, newRatio: 4 });
  check('entering it again corrects it rather than adding another', again.id === split.id && again.newRatio === 4 && (await hub.queue()).length === 1);
  const preview = await hub.preview(split.id, { edits: { newRatio: 2 } } as never, admin);
  const line = (name: string) => preview.clients.find((x) => x.clientName === name)!;
  check('the preview uses the edited ratio and the ex-date shares', line('Alpha').quantityAfter === 250 && line('Beta').quantityAfter === 60, preview.clients);
  check('a holdings file dated after the split is left alone', line('Gamma').status === 'SKIPPED' && line('Gamma').quantityAfter === 80, line('Gamma'));
  check('a preview writes nothing', (await prisma.corporateActionLedger.count()) === 0 && (await engine.findOrThrow(split.id)).newRatio === 4);

  const untouched = await books();
  const both = await Promise.all([refused(() => hub.apply(split.id, { edits: { newRatio: 2 } } as never, admin)), refused(() => hub.apply(split.id, { edits: { newRatio: 2 } } as never, admin))]);
  const rowsWritten = await prisma.transaction.count({ where: { corporateActionId: split.id } });
  if ((await engine.findOrThrow(split.id)).status !== 'PROCESSED') await hub.apply(split.id, { edits: { newRatio: 2 } } as never, admin);
  check('pressing Apply twice applies it at most once', rowsWritten <= 2 && (await prisma.transaction.count({ where: { corporateActionId: split.id } })) === 2, { both, rowsWritten });
  check('the split is on the books', (await held(a, 'APH'))!.quantity === 250 && (await held(b, 'APH'))!.quantity === 60 && (await held(c, 'APH'))!.quantity === 80);
  check('and the ledger explains it', (await replays()).length === 0, await replays());

  /* A client uploaded afterwards */
  const e = await client('Echo');
  await book(e, 'APH', [['2026-07-01', 30, 100, '2026-11-01']]);
  const early = await prisma.importBatch.create({ data: { userId: 'u', fileName: 'echo.csv', mode: 'holdings', clientIds: [e], status: 'completed', imported: 1, heldAtStart: {}, asOf: day('2026-08-01') } as never });
  const eRow = await prisma.transaction.findFirstOrThrow({ where: { clientId: e } });
  await prisma.importBatchChange.create({ data: { batchId: early.id, clientId: e, entityType: 'transaction', entityId: eRow.id, changeType: 'inserted', afterJson: {} } });
  const found = await hub.importCheck({ symbols: ['aph'], asOf: '2026-08-01' });
  check('the import check finds the split, and knows the file predates it', found.length === 1 && found[0].included === false && found[0].ratioLabel === '2:1', found);
  check('a file dated after it needs nothing', (await hub.importCheck({ symbols: ['APH'], asOf: '2026-10-01' }))[0].included === true);
  const missing = await hub.catchUp(e, admin);
  check('the new client is shown what it lacks', missing.actions.length === 1 && (missing.actions[0].impact as any).quantityAfter === 60 && !(missing.actions[0].impact as any).caution, missing);
  check('another manager cannot see or change that client', (await refused(() => hub.catchUp(e, stranger))).includes('not found') && (await refused(() => hub.applyCatchUp({ clientId: e, actionIds: [split.id] }, stranger))).includes('not found'));
  await hub.applyCatchUp({ clientId: e, actionIds: [split.id] }, admin);
  await hub.applyCatchUp({ clientId: e, actionIds: [split.id] }, admin);
  check('applying it twice to the new client doubles once', (await held(e, 'APH'))!.quantity === 60 && (await held(a, 'APH'))!.quantity === 250);
  check('nothing is missing any more', (await hub.catchUp(e, admin)).actions.length === 0 && (await hub.catchUp(c, admin)).actions.length === 0);

  /* Undo for one client, then all */
  await hub.undo(split.id, [e], admin);
  check('undo for one client leaves the others', (await held(e, 'APH'))!.quantity === 30 && (await held(a, 'APH'))!.quantity === 250 && (await engine.findOrThrow(split.id)).status === 'PROCESSED');
  const later = await prisma.transaction.create({ data: { clientId: a, ticker: 'APH', type: 'SELL', quantity: 5, price: 70, amount: 350, date: day('2026-12-01'), description: '' } as never });
  await prisma.holding.update({ where: { clientId_ticker: { clientId: a, ticker: 'APH' } }, data: { quantity: 245 } });
  const blocked = await refused(() => hub.undo(split.id, undefined, admin));
  check('a later trade blocks the undo, names the client, and nothing moves', blocked.includes('Alpha') && blocked.includes('sell') && (await held(b, 'APH'))!.quantity === 60, blocked);
  check('the check says the same without writing', (await hub.undoCheck(split.id)).conflicts.some((x) => x.includes('Alpha')));
  await prisma.transaction.delete({ where: { id: later.id } });
  await prisma.holding.update({ where: { clientId_ticker: { clientId: a, ticker: 'APH' } }, data: { quantity: 250 } });
  await hub.undo(split.id, undefined, admin);
  await prisma.holding.deleteMany({ where: { clientId: e } });
  await prisma.transaction.deleteMany({ where: { clientId: e } });
  check('undoing the split restores the books exactly', (await books()) === untouched);
  check('the action is closed, and shown as undone', (await hub.history())[0].status === 'CANCELLED');
  await scheduler.processDue();
  check('the daily run does not book it again', (await held(a, 'APH'))!.quantity === 150);
  check('Upload History does not list the engine’s batches', (await history.list({ market: 'US' }, admin)).items.every((i) => i.mode !== 'corporate_action'));

  /* Applied before the Hub kept batches */
  const reopened = await hub.reopen(split.id, admin);
  check('an undone action can be reopened', reopened.status === 'PENDING_APPROVAL');
  await book(legacy, 'APH', [['2026-07-10', 10, 100]]);
  await hub.apply(split.id, {} as never, admin);
  await prisma.corporateActionLedger.updateMany({ data: { importBatchId: null } });
  await prisma.importBatch.deleteMany({ where: { mode: 'corporate_action' } });
  await hub.undo(split.id, undefined, admin);
  check('an old application without a batch is undone from its ledger line', (await held(legacy, 'APH'))!.quantity === 10 && (await held(a, 'APH'))!.quantity === 150 && (await prisma.transaction.count({ where: { corporateActionId: split.id } })) === 0);

  /* ── Dividends ───────────────────────────────────────────────────────────── */
  await clear();
  const p = await client('Paid by broker', 'US', { dividendWithholdingPercent: 0 });
  const q = await client('Paid by engine', 'US');
  const sold = await client('Sold since', 'US');
  await book(p, 'IBM', [['2026-07-10', 100, 200]]);
  await book(q, 'IBM', [['2026-07-10', 100, 200], ['2026-08-10', 50, 200]]);
  await book(sold, 'IBM', [['2026-07-10', 20, 200], ['2026-08-20', -20, 210]]);
  await prisma.transaction.create({ data: { clientId: p, ticker: 'IBM', type: 'DIVIDEND', amount: 126, date: day('2026-09-11'), description: 'broker' } as never });
  const dividend = await event({ symbol: 'IBM', actionType: 'DIVIDEND', exDate: '2026-08-10', paymentDate: '2026-09-10', cashAmount: 1.68 });
  const dp = await hub.preview(dividend.id, { withholdingPct: { [q]: 25 } } as never, admin);
  const of = (name: string) => dp.clients.find((x) => x.clientName === name)!;
  check('a dividend already in the broker’s file is not paid again', of('Paid by broker').status === 'SKIPPED' && of('Paid by broker').cashImpact === 0, of('Paid by broker'));
  check('the ex-date purchase is not entitled, and the edited tax is taken', of('Paid by engine').entitledShares === 100 && of('Paid by engine').cashImpact === 126 && of('Paid by engine').withheld === 42, of('Paid by engine'));
  check('someone who sold after the ex-date is still paid', of('Sold since').cashImpact === 33.6, of('Sold since'));
  await roundTrip('dividend', dividend.id, { withholdingPct: { [q]: 25 } }, async () => {
    const rows = await prisma.transaction.findMany({ where: { corporateActionId: dividend.id } });
    return [rows.length === 2 && rows.every((r) => r.date.toISOString().startsWith('2026-09-10') && r.type === 'DIVIDEND'), rows];
  });

  /* ── The other kinds, each applied and undone ───────────────────────────── */
  await clear();
  const x = await client('Xavier', 'INDIA');
  const y = await client('Yash', 'INDIA');
  await book(x, 'ABC.NS', [['2024-05-01', 100, 10], ['2026-08-01', 50, 30], ['2026-09-20', 7, 40]]);
  await book(y, 'ABC.NS', [['2026-07-15', 25, 20]]);
  await book(y, 'NEW.NS', [['2026-07-15', 5, 100]]);
  const india = (over: object) => event({ market: 'INDIA', symbol: 'ABC', ...over });
  const lotDates = async (clientId: string, ticker: string) =>
    (await prisma.transaction.findMany({ where: { clientId, ticker, corporateActionId: { not: null }, quantity: { gt: 0 }, acquisitionDate: { not: null } }, orderBy: { acquisitionDate: 'asc' } })).map((r) => [r.acquisitionDate!.toISOString().slice(0, 10), r.quantity]);

  const bonus = await india({ actionType: 'BONUS_ISSUE', oldRatio: 1, newRatio: 1 });
  await roundTrip('bonus', bonus.id, {}, async () => {
    const h = await held(x, 'ABC.NS');
    return [h!.quantity === 307 && close(h!.quantity * h!.averageCost, 2780), h];
  });

  const rename = await india({ actionType: 'TICKER_CHANGE', newSymbol: 'XYZ', exDate: '2026-10-01' });
  await roundTrip('ticker change', rename.id, {}, async () => {
    const h = await held(x, 'XYZ.NS');
    const lots = await lotDates(x, 'XYZ.NS');
    return [!(await held(x, 'ABC.NS')) && h!.quantity === 157 && lots[0][0] === '2024-05-01', { h, lots }];
  });

  const merger = await india({ actionType: 'MERGER', newSymbol: 'NEW', exDate: '2026-10-01', details: { exchangeRatio: 0.5, cashPerShare: 4, cashCostPct: 25 } });
  await roundTrip('merger for shares and cash', merger.id, {}, async () => {
    const [mine, theirs] = [await held(x, 'NEW.NS'), await held(y, 'NEW.NS')];
    return [close(mine!.quantity, 78.5) && close(mine!.quantity * mine!.averageCost, 2780 * 0.75) && close(theirs!.quantity, 17.5), { mine, theirs }];
  });

  const rights = await india({ actionType: 'RIGHTS_ISSUE', details: { subscriptionRatio: 0.2, subscriptionPrice: 15 } });
  await roundTrip('rights, taken up by one client', rights.id, { elections: { [x]: 30 } }, async () => {
    const [mine, theirs] = [await held(x, 'ABC.NS'), await held(y, 'ABC.NS')];
    return [mine!.quantity === 187 && close(mine!.quantity * mine!.averageCost, 2780 + 450) && theirs!.quantity === 25, { mine, theirs }];
  });

  const buyback = await india({ actionType: 'BUYBACK', cashAmount: 50, paymentDate: '2026-10-10' });
  await roundTrip('buyback, accepted for one client', buyback.id, { elections: { [x]: 20 } }, async () => {
    const mine = await held(x, 'ABC.NS');
    return [mine!.quantity === 137 && (await held(y, 'ABC.NS'))!.quantity === 25, mine];
  });

  const demerger = await india({ actionType: 'DEMERGER', newSymbol: 'CHILD', newCompany: 'Child Ltd', details: { entitlementRatio: 1, resultingCostPct: 27.6 } });
  check('a demerger waits in the queue, not booked', demerger.status !== 'PROCESSED' && (demerger.details as any).parentCostPct === 72.4, demerger);
  const beforeEdit = await hub.edit(demerger.id, { details: { resultingCostPct: 30 } } as never, admin);
  check('its cost split can be corrected in the queue', (beforeEdit.details as any).parentCostPct === 70 && (beforeEdit.details as any).entitlementRatio === 1, beforeEdit.details);
  await roundTrip('demerger', demerger.id, {}, async () => {
    const [parent, child] = [await held(x, 'ABC.NS'), await held(x, 'CHILD.NS')];
    const lots = await lotDates(x, 'CHILD.NS');
    return [child!.quantity === 150 && close(child!.quantity * child!.averageCost, 750) && parent!.quantity === 157 && lots[0][0] === '2024-05-01', { parent, child, lots }];
  });

  /* ── The exchange file, rejection and the sources ───────────────────────── */
  const csv = [
    'SYMBOL,COMPANY NAME,SERIES,PURPOSE,FACE VALUE,EX-DATE,RECORD DATE',
    'NEW,New Ltd,EQ,Dividend - Rs 2 Per Share,10,05-Aug-2026,05-Aug-2026',
    'NEW,New Ltd,EQ,Bonus 1:1,10,09-Sep-2026,09-Sep-2026',
    'OTHER,Other Ltd,EQ,Dividend - Rs 5 Per Share,10,05-Aug-2026,05-Aug-2026',
  ].join('\n');
  const first = await hub.importCsv({ fileName: 'CF-CA.csv', text: csv });
  check('the exchange file adds what clients hold', first.created === 2 && first.matched === 2 && first.totalRows === 3 && first.notHeldCount === 1, first);
  const waiting = (await hub.queue()).find((i) => i.symbol === 'NEW.NS' && i.actionType === 'BONUS_ISSUE')!;
  await hub.reject(waiting.id, undefined, admin);
  const second = await hub.importCsv({ fileName: 'CF-CA.csv', text: csv });
  check('a rejected action stays rejected when the file comes again', second.created === 0 && (await engine.findOrThrow(waiting.id)).status === 'REJECTED', second);
  await scheduler.processDue();
  const auto = await prisma.transaction.findMany({ where: { ticker: 'NEW.NS', type: 'DIVIDEND' } });
  check('the daily run pays the ordinary dividend and nothing else', auto.length === 1 && auto[0].amount === 10 && (await prisma.transaction.count({ where: { corporateActionId: { not: null } } })) === 1, auto);
  await scheduler.processDue();
  check('and pays it once', (await prisma.transaction.count({ where: { type: 'DIVIDEND' } })) === 1);

  const job = await hub.startSync('ALL');
  while (job.running) await new Promise((r) => setTimeout(r, 50));
  check('a sync with no keys finishes, says so, and calls nobody', job.outcomes.length === 4 && job.outcomes.every((o) => o.note), job);
  const health = await hub.health();
  check('health shows the file drop and no configured source', !!health.csv.nse.droppedAt && !health.massive.configured && !health.eodhd.configured && health.eodhd.cap === 18, health);

  await prisma.filingAlert.create({ data: { id: '0000000000-26-000001', symbol: 'NEW.NS', cik: '1', form: '10-12B', filingDate: day('2026-09-01'), url: 'https://www.sec.gov/x', note: '' } });
  await event({ symbol: 'NEW', market: 'INDIA', actionType: 'SPECIAL_DIVIDEND', exDate: '2026-11-02', cashAmount: 3, filingId: '0000000000-26-000001' });
  check('a filing made into an action leaves the alert list', (await hub.filings(false)).length === 0 && (await hub.filings(true))[0].status === 'converted');

  console.log(failures ? `\n${failures} FAILED` : '\nAll passed');
  await app.close();
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
