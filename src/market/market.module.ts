import { Module } from '@nestjs/common';
import { MarketService } from './market.service';
import { MarketController } from './market.controller';
import { EventsService } from './events.service';
import { YahooEventsService } from './yahoo-events.service';
import { AmfiService } from './amfi/amfi.service';
import { MasterOverrideStore } from './master-override.store';
import { PrismaModule } from '../common/prisma/prisma.module';

@Module({
  imports: [PrismaModule],
  controllers: [MarketController],
  providers: [MarketService, EventsService, YahooEventsService, AmfiService, MasterOverrideStore],
  exports: [MarketService, EventsService, YahooEventsService, AmfiService, MasterOverrideStore],
})
export class MarketModule {}
