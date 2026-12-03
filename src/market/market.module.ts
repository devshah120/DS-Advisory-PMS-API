import { Module } from '@nestjs/common';
import { MarketService } from './market.service';
import { MarketController } from './market.controller';
import { EventsService } from './events.service';
import { YahooEventsService } from './yahoo-events.service';
import { AmfiService } from './amfi/amfi.service';

@Module({
  controllers: [MarketController],
  providers: [MarketService, EventsService, YahooEventsService, AmfiService],
  exports: [MarketService, EventsService, YahooEventsService, AmfiService],
})
export class MarketModule {}
