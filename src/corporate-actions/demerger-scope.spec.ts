/**
 * Per-manager privacy on the Event Center's demerger endpoints.
 *
 * Processing a demerger is firm-wide, so one scheme's ledger holds every
 * manager's clients. These tests pin the read side: a manager sees only their
 * own clients' lines, never a scheme that touched none of their clients, and
 * gets NotFound (not Forbidden) when asking for one by id.
 */
import { NotFoundException } from '@nestjs/common';
import { DemergerService } from './demerger.service';

const RISHI = { id: 'user-rishi', role: 'PORTFOLIO_MANAGER' };
const DEV = { id: 'user-dev', role: 'PORTFOLIO_MANAGER' };
const ADMIN = { id: 'user-admin', role: 'SUPER_ADMIN' };

const CLIENTS: Record<string, { name: string; ownerId: string }> = {
  'c-jyoti': { name: 'Jyoti Vaidya', ownerId: RISHI.id },
  'c-keyur': { name: 'Keyur Vaidya', ownerId: RISHI.id },
  'c-dev1': { name: 'Dev Client', ownerId: DEV.id },
};

function action(id: string, status: string, symbol = 'HEG.NS') {
  const d = new Date('2026-09-07T00:00:00.000Z');
  return {
    id,
    status,
    market: 'INDIA',
    actionType: 'DEMERGER',
    symbol,
    company: 'HEG Limited',
    newSymbol: 'HEGRAPHITE.NS',
    newCompany: 'HEG Graphite',
    recordDate: d,
    exDate: d,
    effectiveDate: d,
    details: { entitlementRatio: 1, parentCostPct: 27.6, resultingCostPct: 72.4, renamedParentSymbol: 'HEGAM.NS' },
    sourceUrl: null as string | null,
    processingDate: d,
    notes: 'run failed on client Jyoti Vaidya',
    validationErrors: [] as unknown[],
  };
}

/** Honours `client.ownerId` the way Prisma's relation filter would. */
function ownedBy(where: { client?: { ownerId?: string } }, clientId: string) {
  return !where.client?.ownerId || CLIENTS[clientId]?.ownerId === where.client.ownerId;
}

function fakePrisma(actions: ReturnType<typeof action>[], ledgerFor: Record<string, string[]>, devHoldsHeg = false) {
  return {
    corporateAction: {
      findMany: jest.fn(async () => actions),
      findUnique: jest.fn(async ({ where }: { where: { id: string } }) => actions.find((a) => a.id === where.id) ?? null),
    },
    corporateActionLedger: {
      findMany: jest.fn(async ({ where }: { where: { corporateActionId: string; client?: { ownerId?: string } } }) =>
        (ledgerFor[where.corporateActionId] ?? [])
          .filter((clientId) => ownedBy(where, clientId))
          .map((clientId) => ({
            clientId,
            client: { name: CLIENTS[clientId].name },
            status: 'APPLIED',
            quantityBefore: 50,
            averageCostBefore: 500,
            averageCostAfter: 138,
            errorMessage: null as string | null,
          })),
      ),
    },
    transaction: { findMany: jest.fn(async (): Promise<unknown[]> => []) },
    holding: {
      count: jest.fn(async ({ where }: { where: { client: { ownerId?: string } } }) =>
        devHoldsHeg && where.client.ownerId === DEV.id ? 1 : 0,
      ),
    },
    watchlist: { count: jest.fn(async () => 0) },
    client: {
      findMany: jest.fn(async ({ where }: { where: { id: { in: string[] }; ownerId?: string } }) =>
        where.id.in.filter((id) => !where.ownerId || CLIENTS[id]?.ownerId === where.ownerId).map((id) => ({ id })),
      ),
    },
  };
}

function service(prisma: ReturnType<typeof fakePrisma>, planned: string[] = []) {
  const engine = {
    previewIngest: jest.fn(async (): Promise<null> => null),
    planDraft: jest.fn(async () =>
      planned.map((clientId) => ({
        impact: {
          clientId,
          clientName: CLIENTS[clientId].name,
          status: 'READY',
          quantityBefore: 50,
          averageCostBefore: 500,
          averageCostAfter: 138,
          note: null as string | null,
        },
        transactions: [] as unknown[],
      })),
    ),
  };
  const validator = { validate: jest.fn(async () => ({ valid: true, findings: [] as unknown[] })) };
  return new DemergerService(prisma as never, engine as never, validator as never);
}

describe('DemergerService ownership scoping', () => {
  it("hides a booked scheme that touched only another manager's clients", async () => {
    const svc = service(fakePrisma([action('heg', 'PROCESSED')], { heg: ['c-jyoti', 'c-keyur'] }));
    await expect(svc.list(DEV as never, 'INDIA' as never)).resolves.toEqual([]);
  });

  it('hides it even when the manager bought the parent afterwards', async () => {
    const svc = service(fakePrisma([action('heg', 'PROCESSED')], { heg: ['c-jyoti'] }, true));
    await expect(svc.list(DEV as never, 'INDIA' as never)).resolves.toEqual([]);
  });

  it("shows the owning manager only their own clients' lines", async () => {
    const svc = service(fakePrisma([action('heg', 'PROCESSED')], { heg: ['c-jyoti', 'c-dev1'] }));
    const [row] = await svc.list(DEV as never, 'INDIA' as never);
    expect(row.clients.map((c) => c.clientName)).toEqual(['Dev Client']);
    expect(row.notes).toBeNull();
  });

  it('keeps the whole firm visible to a Super Admin', async () => {
    const svc = service(fakePrisma([action('heg', 'PROCESSED')], { heg: ['c-jyoti', 'c-keyur', 'c-dev1'] }));
    const [row] = await svc.list(ADMIN as never, 'INDIA' as never);
    expect(row.clients).toHaveLength(3);
    expect(row.notes).toContain('Jyoti');
  });

  it('shows an unbooked scheme to a manager whose clients hold the parent', async () => {
    const svc = service(fakePrisma([action('heg', 'PENDING_VALIDATION')], {}, true));
    const rows = await svc.list(DEV as never, 'INDIA' as never);
    expect(rows).toHaveLength(1);
    expect(rows[0].clients).toEqual([]);
  });

  it("answers NotFound, not Forbidden, for another manager's scheme by id", async () => {
    const svc = service(fakePrisma([action('heg', 'PROCESSED')], { heg: ['c-jyoti'] }));
    await expect(svc.detail('heg', DEV as never)).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.detail('heg', RISHI as never)).resolves.toMatchObject({ id: 'heg' });
  });

  it("drops other managers' clients from a preview", async () => {
    const svc = service(fakePrisma([], {}), ['c-jyoti', 'c-keyur', 'c-dev1']);
    const dto = {
      market: 'INDIA',
      parentTicker: 'HEG',
      resultingTicker: 'HEGRAPHITE',
      recordDate: '2026-09-07',
      entitlementRatio: 1,
      parentCostPct: 27.6,
      resultingCostPct: 72.4,
    };
    const preview = await svc.preview(dto as never, DEV as never);
    expect(preview.clients.map((c) => c.clientName)).toEqual(['Dev Client']);
  });
});
