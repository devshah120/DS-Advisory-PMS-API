import { Injectable, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/**
 * Operations refused on the audit trail. Rows are written once by
 * AuditService.record and never changed; enforcing it here, at the one client
 * every service shares, means a future `prisma.auditLog.update(...)` written by
 * mistake fails on its first run instead of quietly rewriting history.
 */
const AUDIT_MUTATIONS = new Set(['update', 'updateMany', 'upsert', 'delete', 'deleteMany']);

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  constructor() {
    super();
    this.$use(async (params, next) => {
      if (params.model === 'AuditLog' && AUDIT_MUTATIONS.has(params.action)) {
        throw new Error(`audit_logs is append-only: ${params.action} is not allowed`);
      }
      return next(params);
    });
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
  }
}
