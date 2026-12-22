/**
 * Creates the audit trail's MongoDB indexes (collection `audit_logs`).
 *
 * Same reason as create-corporate-action-indexes.ts: `@@index` in
 * schema.prisma creates nothing on disk, and `prisma db push` currently fails
 * across the whole schema on this database (two `families` rows share
 * market + name). This creates only the audit trail's indexes.
 *
 * None is unique, so this cannot fail on existing rows. Idempotent: safe to
 * run repeatedly and on a live database. The collection itself is created by
 * the first audit write, or by this script if it runs first.
 *
 * Run with:
 *   npx ts-node -T -r tsconfig-paths/register scripts/create-audit-log-indexes.ts
 */
import { MongoClient } from 'mongodb';
import * as dotenv from 'dotenv';

dotenv.config();

/** Mirrors the @@index declarations on AuditLog in schema.prisma. */
const INDEXES: Array<{ keys: Record<string, 1 | -1>; name: string }> = [
  { keys: { timestamp: 1 }, name: 'audit_logs_timestamp_idx' },
  { keys: { userId: 1 }, name: 'audit_logs_userId_idx' },
  { keys: { clientId: 1 }, name: 'audit_logs_clientId_idx' },
  { keys: { entityType: 1, entityId: 1 }, name: 'audit_logs_entityType_entityId_idx' },
  { keys: { action: 1 }, name: 'audit_logs_action_idx' },
];

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');

  const client = new MongoClient(url);
  await client.connect();
  const col = client.db().collection('audit_logs');

  console.log('\nCreating audit_logs indexes\n');
  const before = new Set((await col.indexes().catch(() => [] as Array<{ name?: string }>)).map((i) => i.name));
  let failed = 0;
  for (const spec of INDEXES) {
    try {
      await col.createIndex(spec.keys, { name: spec.name });
      console.log(`  ${before.has(spec.name) ? '=' : '+'}  ${spec.name}`);
    } catch (error) {
      failed++;
      console.log(`  !  ${spec.name}: ${(error as Error).message}`);
    }
  }
  console.log(`\nDone, ${failed} failed.`);
  await client.close();
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error('Index creation failed:', error);
  process.exit(1);
});
