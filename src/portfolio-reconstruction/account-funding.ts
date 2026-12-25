import { PrismaService } from '../common/prisma/prisma.service';
import { AssetScope, inAssetScope } from '../common/asset-class';
import {
  FundedInception,
  LedgerIntegrity,
  earliestFunding,
  fundedInception,
  ledgerIntegrity,
} from '../analytics/calculators/ledger-integrity';
import { scopeLedger } from './asset-scope';

/** When an account's money arrived, and whether its ledger explains what it holds. */
export interface AccountFunding {
  inception: FundedInception | null;
  integrity: LedgerIntegrity;
}

/**
 * Reads both for several accounts in one pass.
 *
 * One date answers three questions on the Performance sheet: where its footnote
 * says history starts, where the chart begins, and whether 30 days have passed.
 * They used to come from the mandate's typed inception date, the first ledger
 * row and the window's own open, which are three different days for an account
 * opened in June and funded in December.
 */
export async function loadAccountFunding(
  prisma: PrismaService,
  clientIds: ReadonlyArray<string>,
  scope: AssetScope = 'ALL',
): Promise<Map<string, AccountFunding>> {
  const ids = [...new Set(clientIds)];
  if (!ids.length) return new Map();

  const [ledger, holdings, baselines] = await Promise.all([
    prisma.transaction.findMany({
      where: { clientId: { in: ids } },
      select: { clientId: true, type: true, ticker: true, quantity: true, amount: true, date: true },
    }),
    prisma.holding.findMany({
      where: { clientId: { in: ids } },
      select: { clientId: true, ticker: true, quantity: true, averageCost: true, currentPrice: true },
    }),
    prisma.portfolioBaseline.findMany({
      where: { clientId: { in: ids } },
      select: {
        clientId: true,
        baselineDate: true,
        holdings: { select: { ticker: true, quantity: true, averageCost: true } },
      },
    }),
  ]);

  const inScope = (x: { ticker: string }) => scope === 'ALL' || inAssetScope(x.ticker, scope);
  return new Map(
    ids.map((id) => {
      const rows = scopeLedger(ledger.filter((r) => r.clientId === id), scope);
      const stored = baselines.find((b) => b.clientId === id);
      const baseline = stored ? { ...stored, holdings: stored.holdings.filter(inScope) } : null;
      const held = holdings.filter((h) => h.clientId === id && inScope(h));
      return [
        id,
        { inception: fundedInception(rows, baseline), integrity: ledgerIntegrity(rows, held, baseline) },
      ] as const;
    }),
  );
}

/**
 * The floor every window of a subject obeys: the first of its accounts to be
 * funded, or the earliest mandate date while none of them holds anything.
 */
export async function loadSubjectInception(
  prisma: PrismaService,
  accounts: ReadonlyArray<{ id: string; inceptionDate: Date }>,
  scope: AssetScope = 'ALL',
): Promise<{ floor: Date | undefined; funded: FundedInception | null }> {
  if (!accounts.length) return { floor: undefined, funded: null };
  const funding = await loadAccountFunding(prisma, accounts.map((a) => a.id), scope);
  const funded = earliestFunding([...funding.values()].map((f) => f.inception));
  return {
    funded,
    floor: funded?.floor ?? new Date(Math.min(...accounts.map((a) => a.inceptionDate.getTime()))),
  };
}
