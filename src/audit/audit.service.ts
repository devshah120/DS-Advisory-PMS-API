import { Injectable, Logger } from '@nestjs/common';
import { Prisma, Role } from '@prisma/client';
import { PrismaService } from '../common/prisma/prisma.service';
import { Actor, clientWhere, isFirmWide } from '../common/ownership-scope';
import { currentRequestContext } from './request-context';

/** The audited events. Plain strings in the database; see AuditLog.action. */
export type AuditAction =
  | 'PRICE_OVERRIDE'
  | 'SECURITY_EDIT'
  | 'TRANSACTION_UPDATE'
  | 'TRANSACTION_DELETE'
  | 'HOLDING_LOT_UPDATE'
  | 'HOLDING_LOT_DELETE'
  | 'HOLDING_DELETE'
  | 'BULK_IMPORT'
  | 'IMPORT_ROLLBACK'
  | 'CLIENT_DELETE';

export interface AuditEntry {
  /** Null/undefined only for scheduler and CLI writes. */
  actor?: (Actor & { impersonatorId?: string | null }) | null;
  action: AuditAction;
  entityType: 'Transaction' | 'Security' | 'Client' | 'Holding' | 'Import';
  entityId?: string | null;
  entityLabel?: string | null;
  clientId?: string | null;
  before?: unknown;
  after?: unknown;
  summary?: string | null;
}

export interface AuditQuery {
  action?: string;
  entityType?: string;
  clientId?: string;
  userId?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
}

/**
 * The audit trail. Append-only: this class can write a line and read lines,
 * and nothing else. PrismaService additionally refuses update/delete on the
 * model, so the guarantee does not rest on every future caller using this.
 */
@Injectable()
export class AuditService {
  private readonly logger = new Logger(AuditService.name);

  constructor(private prisma: PrismaService) {}

  /**
   * Writes one line. Never throws: an audit write that fails must not undo or
   * block the change it describes (the change already happened by the time
   * this runs), so a failure is logged loudly instead.
   */
  async record(entry: AuditEntry): Promise<void> {
    try {
      const ctx = currentRequestContext();
      const actor = entry.actor ?? null;
      await this.prisma.auditLog.create({
        data: {
          userId: actor?.id ?? null,
          actorLabel: actor ? actor.email ?? actor.id : 'system',
          actorRole: actor ? String(actor.role) : null,
          impersonatorId: actor?.impersonatorId ?? null,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId ?? null,
          entityLabel: entry.entityLabel ?? null,
          clientId: entry.clientId ?? null,
          beforeJson: toJson(entry.before),
          afterJson: toJson(entry.after),
          summary: entry.summary ?? null,
          ipAddress: ctx.ip ?? null,
          userAgent: ctx.userAgent ?? null,
        },
      });
    } catch (err) {
      this.logger.error(
        `AUDIT WRITE FAILED for ${entry.action} ${entry.entityType}:${entry.entityId ?? '-'} by ${entry.actor?.id ?? 'system'}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * One BULK_IMPORT line for a finished import. Keeps the counts and up to 100
   * row outcomes (failures first), not the whole result, which can run to
   * thousands of rows and would make the trail heavier than the ledger.
   */
  async recordImport(
    actor: AuditEntry['actor'],
    source: string,
    result: unknown,
    opts: { clientId?: string | null; fileName?: string | null } = {},
  ): Promise<void> {
    const r = (result ?? {}) as Record<string, any>;
    const rows: any[] = Array.isArray(r.results) ? r.results : [];
    const failedFirst = [...rows].sort((a, b) => Number(!!a?.success) - Number(!!b?.success) || 0);
    const imported = r.imported ?? r.booked ?? r.created ?? null;
    const counts = {
      total: r.total ?? rows.length ?? null,
      imported,
      failed: r.failed ?? null,
      skipped: r.skipped ?? null,
    };
    await this.record({
      actor,
      action: 'BULK_IMPORT',
      entityType: 'Import',
      entityId: opts.clientId ?? null,
      entityLabel: opts.fileName ?? source,
      clientId: opts.clientId ?? null,
      summary:
        `${source}${opts.fileName ? ` (${opts.fileName})` : ''}: ` +
        [
          imported != null ? `${imported} imported` : null,
          counts.failed ? `${counts.failed} failed` : null,
          counts.skipped ? `${counts.skipped} skipped` : null,
        ]
          .filter(Boolean)
          .join(', '),
      after: { source, fileName: opts.fileName ?? null, ...counts, rows: failedFirst.slice(0, 100) },
    });
  }

  /**
   * Lines this actor may read, newest first.
   *
   * Super Admin: everything. Advisor: lines about their own clients, plus
   * lines written by themselves or their RMs (a security override names no
   * client). Nobody else reaches this: the controller is Super Admin only.
   */
  async list(actor: Actor, q: AuditQuery) {
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    const page = Math.max(Number(q.page) || 1, 1);

    const filters: Prisma.AuditLogWhereInput[] = [];
    if (q.action) filters.push({ action: q.action });
    if (q.entityType) filters.push({ entityType: q.entityType });
    if (q.clientId) filters.push({ clientId: q.clientId });
    if (q.userId) filters.push({ userId: q.userId });
    const from = q.from ? new Date(q.from) : null;
    const to = q.to ? new Date(q.to) : null;
    if (from && !isNaN(from.getTime())) filters.push({ timestamp: { gte: from } });
    if (to && !isNaN(to.getTime())) {
      // A bare date means "through the end of that day".
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(q.to))) to.setUTCDate(to.getUTCDate() + 1);
      filters.push({ timestamp: { lt: to } });
    }

    if (!isFirmWide(actor)) {
      const [clients, team] = await Promise.all([
        this.prisma.client.findMany({ where: clientWhere(actor), select: { id: true } }),
        this.prisma.user.findMany({
          where: { principalId: actor.id, role: Role.RESEARCH_ANALYST },
          select: { id: true },
        }),
      ]);
      filters.push({
        OR: [
          { clientId: { in: clients.map((c) => c.id) } },
          { userId: { in: [actor.id, ...team.map((u) => u.id)] } },
        ],
      });
    }

    const where: Prisma.AuditLogWhereInput = filters.length ? { AND: filters } : {};
    const [rows, total] = await Promise.all([
      this.prisma.auditLog.findMany({
        where,
        orderBy: { timestamp: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.auditLog.count({ where }),
    ]);

    // Names for display, resolved now rather than stored, except where the
    // user or client is gone, when the stored label is all that is left.
    const userIds = [...new Set(rows.flatMap((r) => [r.userId, r.impersonatorId]).filter(Boolean) as string[])];
    const clientIds = [...new Set(rows.map((r) => r.clientId).filter(Boolean) as string[])];
    const [users, clientRows] = await Promise.all([
      userIds.length
        ? this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, firstName: true, lastName: true } })
        : [],
      clientIds.length
        ? this.prisma.client.findMany({ where: { id: { in: clientIds } }, select: { id: true, name: true } })
        : [],
    ]);
    const userName = new Map(users.map((u) => [u.id, `${u.firstName} ${u.lastName}`.trim()]));
    const clientName = new Map(clientRows.map((c) => [c.id, c.name]));

    return {
      total,
      page,
      limit,
      items: rows.map((r) => ({
        id: r.id,
        timestamp: r.timestamp,
        action: r.action,
        entityType: r.entityType,
        entityId: r.entityId,
        entityLabel: r.entityLabel,
        clientId: r.clientId,
        clientName: r.clientId ? clientName.get(r.clientId) ?? null : null,
        userId: r.userId,
        userName: r.userId ? userName.get(r.userId) ?? r.actorLabel : 'System',
        actorRole: r.actorRole,
        impersonatorName: r.impersonatorId ? userName.get(r.impersonatorId) ?? r.impersonatorId : null,
        summary: r.summary,
        before: r.beforeJson,
        after: r.afterJson,
        ipAddress: r.ipAddress,
      })),
    };
  }
}

/**
 * Plain JSON for the before/after columns: Dates become ISO strings, Prisma
 * Decimals and BigInts become numbers/strings, undefined keys disappear.
 */
function toJson(value: unknown): Prisma.InputJsonValue | undefined {
  if (value === undefined || value === null) return undefined;
  return JSON.parse(
    JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
  ) as Prisma.InputJsonValue;
}
