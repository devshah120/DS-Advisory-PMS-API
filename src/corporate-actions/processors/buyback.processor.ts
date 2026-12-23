/**
 * Share buybacks. Each client chose whether to tender, and the company may
 * accept only some of what they offered, so nothing happens until the accepted
 * quantity is entered for that client. It is then a sale at the buyback price.
 */
import { Injectable } from '@nestjs/common';
import { dec, toMoney } from '../../common/decimal';
import { normalize } from '../ratio';
import { cash, trim, unchanged, unchangedImpact } from './planned';
import type { CorporateActionProcessor, PlannedClientChange, ProcessorContext } from './processor.interface';

@Injectable()
export class BuybackProcessor implements CorporateActionProcessor {
  readonly name = 'BuybackProcessor';

  plan(context: ProcessorContext): PlannedClientChange[] {
    const { action, elections = {}, runReference } = context;
    const price = action.cashAmount;
    if (price === null || !(price > 0)) throw new Error(`${action.symbol} BUYBACK: the price per share is not set.`);

    return context.holdings
      .filter((h) => h.quantity > 1e-9)
      .map((holding) => {
        const accepted = elections[holding.clientId] ?? 0;
        const base = { ...unchangedImpact(holding, 'READY', null), entitledShares: holding.entitlement?.shares ?? holding.quantity };
        if (!(accepted > 0)) {
          return { impact: { ...base, note: 'No shares accepted. The holding stays as it is.' }, transactions: [], holdingUpdate: null, newHolding: null };
        }
        if (accepted > holding.quantity + 1e-9) {
          return unchanged(holding, 'BLOCKED', `${trim(accepted)} shares entered, but only ${trim(holding.quantity)} are held.`);
        }
        const proceeds = toMoney(dec(accepted).mul(price));
        const cost = normalize(accepted * holding.averageCost);
        const quantity = normalize(holding.quantity - accepted);
        const averageCost = quantity > 1e-9 ? holding.averageCost : 0;
        const marketValue = normalize(quantity * holding.currentPrice);
        return {
          impact: {
            ...base,
            quantityAfter: quantity,
            averageCostAfter: averageCost,
            marketValueAfter: marketValue,
            cashImpact: proceeds,
            basisReduction: cost,
            note: `${trim(accepted)} shares bought back at ${cash(price, holding.clientCurrency)}. Check how the buyback is taxed for this client.`,
          },
          transactions: [
            {
              clientId: holding.clientId,
              ticker: holding.ticker,
              type: 'SELL' as const,
              quantity: accepted,
              price,
              amount: proceeds,
              date: action.paymentDate ?? action.effectiveDate,
              description: `Buyback: ${trim(accepted)} ${holding.ticker} accepted at ${cash(price, holding.clientCurrency)} a share`,
              reference: runReference,
            },
          ],
          holdingUpdate: { holdingId: holding.holdingId, quantity, averageCost, marketValue, realizedPnL: normalize(proceeds - cost) },
          newHolding: null,
        };
      });
  }
}
