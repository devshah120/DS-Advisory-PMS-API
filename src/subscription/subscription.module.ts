import { Module } from '@nestjs/common';
import { PrismaModule } from '../common/prisma/prisma.module';
import { MailModule } from '../mail/mail.module';
import { MySeatController, SubscriptionController } from './subscription.controller';
import { SubscriptionService } from './subscription.service';
import { SeatPaymentService } from './seat-payment.service';

/**
 * Exports SubscriptionService because UsersService depends on it: creating a
 * Portfolio Manager has to read `trialDays` to stamp the new seat's trial.
 */
@Module({
  imports: [PrismaModule, MailModule],
  controllers: [SubscriptionController, MySeatController],
  providers: [SubscriptionService, SeatPaymentService],
  exports: [SubscriptionService],
})
export class SubscriptionModule {}
