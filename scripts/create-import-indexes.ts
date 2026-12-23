/**
 * Creates the universal importer's MongoDB indexes. Prisma does not: see
 * create-corporate-action-indexes.ts for why this is a script and not
 * `prisma db push`.
 *
 * Safe to run again, and safe on a live database: it only adds indexes to the
 * collections this feature owns.
 *
 *   npx ts-node -T --project scripts/tsconfig.json scripts/create-import-indexes.ts
 */
import { MongoClient } from 'mongodb';
import * as dotenv from 'dotenv';

dotenv.config();

const INDEXES = [
  {
    collection: 'import_mapping_presets',
    keys: { ownerId: 1, headerFingerprint: 1 } as const,
    name: 'import_mapping_presets_ownerId_headerFingerprint_key',
    unique: true,
  },
  {
    collection: 'import_batches',
    keys: { userId: 1, createdAt: 1 } as const,
    name: 'import_batches_userId_createdAt_idx',
    unique: false,
  },
  {
    collection: 'import_batch_changes',
    keys: { batchId: 1, entityType: 1, entityId: 1 } as const,
    name: 'import_batch_changes_batchId_entityType_entityId_key',
    unique: true,
  },
  {
    collection: 'import_batch_changes',
    keys: { entityId: 1 } as const,
    name: 'import_batch_changes_entityId_idx',
    unique: false,
  },
];

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('DATABASE_URL is not set');
  const client = new MongoClient(url);
  await client.connect();
  try {
    for (const { collection, keys, name, unique } of INDEXES) {
      await client.db().collection(collection).createIndex(keys, { name, unique });
      console.log(`  ok  ${name}${unique ? '  [UNIQUE]' : ''}`);
    }
  } finally {
    await client.close();
  }
}

main().catch((error) => {
  console.error('Index creation failed:', (error as Error).message);
  process.exit(1);
});
