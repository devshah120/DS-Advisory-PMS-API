import { PrismaService } from './prisma.service';

const READS = new Set([
  'findUnique',
  'findUniqueOrThrow',
  'findFirst',
  'findFirstOrThrow',
  'findMany',
  'count',
  'aggregate',
  'groupBy',
]);

/**
 * A database connection that refuses every write, for reports run against the
 * live book. Some services store what they work out as they go (a price fetched
 * from the market is saved for next time), so running them "just to read" is
 * not enough on its own. Anything not listed as a read is refused, raw commands
 * included.
 */
export class ReadOnlyPrismaService extends PrismaService {
  constructor() {
    super();
    this.$use(async (params, next) => {
      if (!READS.has(params.action)) {
        throw new Error(`Read-only connection: ${params.model ?? 'raw'}.${params.action} refused`);
      }
      return next(params);
    });
  }
}
