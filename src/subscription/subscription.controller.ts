import { Body, Controller, Get, HttpCode, HttpStatus, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from 'class-validator';
import { Role, SubscriptionStatus } from '@prisma/client';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { Roles, RolesGuard } from '../common/auth/roles.guard';
import { SubscriptionService } from './subscription.service';
import { UpdateSettingsDto } from './dto/update-settings.dto';
import { NotWhileImpersonating } from '../auth/impersonation';
import { AllowLapsedSeat } from './seat-lock.interceptor';
import { SeatPaymentService } from './seat-payment.service';

class RenewalRequestDto {
  @IsOptional()
  @IsIn(['MONTHLY', 'YEARLY'])
  cycle?: 'MONTHLY' | 'YEARLY';
}

class CheckoutDto {
  @IsIn(['MONTHLY', 'YEARLY'])
  cycle!: 'MONTHLY' | 'YEARLY';
}

class ConfirmCheckoutDto {
  @IsString() @IsNotEmpty() @MaxLength(64)
  orderId!: string;

  @IsString() @IsNotEmpty() @MaxLength(64)
  paymentId!: string;

  @IsString() @IsNotEmpty() @MaxLength(128)
  signature!: string;
}

/**
 * The caller's own seat. Any signed-in login may read it, and a lapsed one
 * especially: it is what the renewal screen is built from. Declared before
 * SubscriptionController only for readability; the paths do not overlap.
 */
@Controller('subscription/me')
@UseGuards(JwtAuthGuard)
@AllowLapsedSeat()
export class MySeatController {
  constructor(
    private subscriptions: SubscriptionService,
    private payments: SeatPaymentService,
  ) {}

  /** Also picks up a payment whose browser closed before it reported back. */
  @Get()
  async mySeat(@Req() req: any) {
    await this.payments.settlePending(req.user.id).catch((): void => undefined);
    const seat = await this.subscriptions.mySeat(req.user.id, req.user.role);
    // Mirrors SeatLockInterceptor: an impersonating Super Admin is never locked out.
    return req.user.impersonatorId ? { ...seat, locked: false, checkout: { ...seat.checkout, enabled: false } } : seat;
  }

  /** Opens a Razorpay order for the chosen plan. */
  @Post('checkout')
  @NotWhileImpersonating()
  @HttpCode(HttpStatus.OK)
  startCheckout(@Req() req: any, @Body() dto: CheckoutDto) {
    return this.payments.start(req.user.id, dto.cycle);
  }

  /** Checkout's reply. Returns the seat as it stands after the payment. */
  @Post('checkout/confirm')
  @NotWhileImpersonating()
  @HttpCode(HttpStatus.OK)
  confirmCheckout(@Req() req: any, @Body() dto: ConfirmCheckoutDto) {
    return this.payments.confirm(req.user.id, dto);
  }

  @Post('renewal-request')
  @NotWhileImpersonating()
  @HttpCode(HttpStatus.OK)
  requestRenewal(@Req() req: any, @Body() dto: RenewalRequestDto) {
    return this.subscriptions.requestRenewal(req.user.id, dto.cycle ?? 'MONTHLY');
  }
}

/**
 * Seat plan and payment configuration. SUPER_ADMIN only, at the controller
 * level — every route here either exposes pricing config or edits another
 * user's billing state, and neither is a Portfolio Manager's business.
 *
 * The Razorpay SECRET is never returned by any route on this controller. See
 * SubscriptionService.getSettings.
 */
@Controller('subscription')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(Role.SUPER_ADMIN)
export class SubscriptionController {
  constructor(private subscriptions: SubscriptionService) {}

  @Get('settings')
  getSettings() {
    return this.subscriptions.getSettings();
  }

  @Patch('settings')
  updateSettings(@Req() req: any, @Body() dto: UpdateSettingsDto) {
    return this.subscriptions.updateSettings(req.user.id, dto);
  }

  /** Every billable seat, with trial/period countdowns resolved. */
  @Get('subscribers')
  listSubscribers() {
    return this.subscriptions.listSubscribers();
  }

  @Patch('subscribers/:id')
  updateSubscriber(
    @Param('id') id: string,
    @Body()
    body: {
      status?: SubscriptionStatus;
      extendDays?: number;
      billingCycle?: 'MONTHLY' | 'YEARLY';
    }
  ) {
    return this.subscriptions.updateSubscriber(id, body);
  }
}
