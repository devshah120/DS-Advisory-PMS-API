import { Injectable } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { MarketService, quoteWindowStart } from '../market/market.service';
import { Actor, clientWhere } from '../common/ownership-scope';
import { Market, currencyForMarket } from '../common/market-scope';
import { AccountValuation, Valuation, livePrices, valueBook } from './portfolio-valuation';

export interface PortfolioSummary extends Valuation {
  market: Market;
  currency: string;
  /** When the prices were taken. Every read inside one quote window shares it. */
  pricedAt: Date;
  accounts: AccountValuation[];
}

/**
 * The one answer to "what is this book worth", for whichever screen asks.
 *
 * Every client of the book is in it, whatever its status, and every price
 * comes from the shared quote window (MarketService), so two screens opened
 * in the same window agree to the last digit.
 */
@Injectable()
export class PortfolioSummaryService {
  constructor(
    private prisma: PrismaService,
    private market: MarketService,
  ) {}

  async getPortfolioSummary(market: Market, actor: Actor): Promise<PortfolioSummary> {
    const where = { ...clientWhere(actor), market };
    const currency = currencyForMarket(market);
    const [clients, holdings] = await Promise.all([
      this.prisma.client.findMany({
        where,
        select: { id: true, name: true, cashBalance: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.holding.findMany({
        where: { client: where },
        select: { clientId: true, ticker: true, quantity: true, averageCost: true, currentPrice: true },
      }),
    ]);
    const pricedAt = quoteWindowStart();
    const live = await livePrices(this.market, holdings.map((h) => h.ticker), currency);
    return { market, currency, pricedAt, ...valueBook(clients, holdings, live) };
  }
}
