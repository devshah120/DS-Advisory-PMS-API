import { Test } from '@nestjs/testing';
import { ConsolidatedModule } from './consolidated.module';
import { ConsolidatedService } from './consolidated.service';
import { FxModule } from '../fx/fx.module';
import { FxSpotService } from '../fx/fx-spot.service';
import { FxScheduler } from '../fx/fx.scheduler';
import { PrismaService } from '../common/prisma/prisma.service';
import { AuditModule } from '../audit/audit.module';

/**
 * The Global view reads through four other modules (dashboard, holdings,
 * performance, FX). Nest resolves that graph only at boot, so a missing
 * export would pass the type-checker and fail the deploy. This compiles the
 * graph without a database.
 */
describe('ConsolidatedModule wiring', () => {
  it('resolves every provider', async () => {
    const moduleRef = await Test.createTestingModule({ imports: [ConsolidatedModule, FxModule, AuditModule] })
      .overrideProvider(PrismaService)
      .useValue({})
      .compile();

    expect(moduleRef.get(ConsolidatedService)).toBeInstanceOf(ConsolidatedService);
    expect(moduleRef.get(FxSpotService)).toBeInstanceOf(FxSpotService);
    expect(moduleRef.get(FxScheduler)).toBeInstanceOf(FxScheduler);
    await moduleRef.close();
  });
});
