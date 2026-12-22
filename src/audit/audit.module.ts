import { Global, MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { PrismaModule } from '../common/prisma/prisma.module';
import { AuditController } from './audit.controller';
import { AuditService } from './audit.service';
import { RequestContextMiddleware } from './request-context';

/**
 * Global so any service can inject AuditService without each feature module
 * re-importing this one; the trail must be easy to write to or it will not be.
 */
@Global()
@Module({
  imports: [PrismaModule],
  controllers: [AuditController],
  providers: [AuditService],
  exports: [AuditService],
})
export class AuditModule implements NestModule {
  configure(consumer: MiddlewareConsumer) {
    consumer.apply(RequestContextMiddleware).forRoutes('*');
  }
}
