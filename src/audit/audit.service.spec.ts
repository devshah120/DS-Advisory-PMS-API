import { Role } from '@prisma/client';
import { AuditService } from './audit.service';
import { PrismaService } from '../common/prisma/prisma.service';

describe('AuditService', () => {
  it('stamps who, what and the before/after state, and never throws', async () => {
    const created: any[] = [];
    const prisma = { auditLog: { create: async ({ data }: any) => created.push(data) } } as any;
    const svc = new AuditService(prisma);
    await svc.record({
      actor: { id: 'u_pm', email: 'pm@firm', role: Role.PORTFOLIO_MANAGER, impersonatorId: 'u_admin' },
      action: 'TRANSACTION_UPDATE',
      entityType: 'Transaction',
      entityId: 't_1',
      clientId: 'c_1',
      before: { quantity: 10, date: new Date('2026-12-01T00:00:00Z') },
      after: { quantity: 12 },
    });
    expect(created[0]).toMatchObject({
      userId: 'u_pm',
      actorRole: 'PORTFOLIO_MANAGER',
      impersonatorId: 'u_admin',
      action: 'TRANSACTION_UPDATE',
      entityId: 't_1',
      clientId: 'c_1',
      beforeJson: { quantity: 10, date: '2026-12-01T00:00:00.000Z' },
      afterJson: { quantity: 12 },
    });

    const failing = new AuditService({ auditLog: { create: async () => { throw new Error('down'); } } } as any);
    await expect(failing.record({ action: 'BULK_IMPORT', entityType: 'Import' })).resolves.toBeUndefined();
  });

  it('keeps an import line small: counts plus the first 100 rows, failures first', async () => {
    const created: any[] = [];
    const svc = new AuditService({ auditLog: { create: async ({ data }: any) => created.push(data) } } as any);
    const results = Array.from({ length: 300 }, (_, i) => ({ row: i, success: i !== 250 }));
    await svc.recordImport(null, 'Transaction blotter import', { total: 300, imported: 299, failed: 1, results }, { fileName: 'b.xlsx' });
    expect(created[0].summary).toBe('Transaction blotter import (b.xlsx): 299 imported, 1 failed');
    expect(created[0].afterJson.rows).toHaveLength(100);
    expect(created[0].afterJson.rows[0]).toEqual({ row: 250, success: false });
    expect(created[0].actorLabel).toBe('system');
  });
});

describe('audit_logs is append-only', () => {
  it('refuses update and delete through the shared Prisma client', async () => {
    const prisma = new PrismaService();
    // The middleware runs before any query reaches the database, so no
    // connection is needed to prove the refusal.
    await expect(prisma.auditLog.update({ where: { id: 'x' }, data: { summary: 'rewritten' } })).rejects.toThrow(
      'audit_logs is append-only',
    );
    await expect(prisma.auditLog.deleteMany({})).rejects.toThrow('audit_logs is append-only');
    await prisma.$disconnect();
  });
});
