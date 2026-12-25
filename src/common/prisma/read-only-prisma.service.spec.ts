import { PrismaService } from './prisma.service';
import { ReadOnlyPrismaService } from './read-only-prisma.service';

describe('ReadOnlyPrismaService', () => {
  /** The guard as registered, without a database behind it. */
  function guard() {
    const use = jest.spyOn(PrismaService.prototype as any, '$use').mockImplementation(() => undefined);
    new ReadOnlyPrismaService();
    const registered = use.mock.calls[use.mock.calls.length - 1][0] as (p: any, next: any) => Promise<unknown>;
    use.mockRestore();
    return registered;
  }

  it.each(['findUnique', 'findFirst', 'findMany', 'count', 'groupBy'])('lets %s through', async (action) => {
    const next = jest.fn().mockResolvedValue('row');
    await expect(guard()({ model: 'Client', action }, next)).resolves.toBe('row');
  });

  it.each(['create', 'createMany', 'update', 'updateMany', 'upsert', 'delete', 'deleteMany', 'runCommandRaw'])(
    'refuses %s before it reaches the database',
    async (action) => {
      const next = jest.fn();
      await expect(guard()({ model: 'PriceBar', action }, next)).rejects.toThrow(/Read-only connection/);
      expect(next).not.toHaveBeenCalled();
    },
  );
});
