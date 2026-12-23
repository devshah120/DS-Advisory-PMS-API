/**
 * Rights issues.
 *
 * A right is an offer, and taking it up spends the client's money, so this
 * never subscribes on its own. For a client with no shares entered it records
 * the entitlement alone: a row with no shares and no cash. Where a quantity
 * was entered, those shares are bought at the subscription price. That is a
 * purchase like any other, with its own date and cost.
 */
import { Injectable } from '@nestjs/common';
import { dec, toMoney } from '../../common/decimal';
import { normalize, rightsEntitlement } from '../ratio';
import { cash, numberOrNull, trim, unchanged, unchangedImpact } from './planned';
import type { AffectedHolding, CorporateActionProcessor, PlannedClientChange, ProcessorContext } from './processor.interface';

@Injectable()
export class RightsIssueProcessor implements CorporateActionProcessor {
  readonly name = 'RightsIssueProcessor';

  plan(context: ProcessorContext): PlannedClientChange[] {
    const { action } = context;
    const details = (action.details ?? {}) as Record<string, unknown>;
    // Rights per share held: "1 for every 10" is 0.1.
    const ratio = numberOrNull(details.subscriptionRatio);
    if (ratio === null || ratio <= 0) {
      throw new Error(`${action.symbol} RIGHTS_ISSUE: subscriptionRatio is missing or non-positive. Validation must run before processing.`);
    }
    const price = numberOrNull(details.subscriptionPrice);
    return context.holdings
      .filter((h) => Math.abs(h.quantity) > 1e-9)
      .map((holding) => this.planOne(holding, context, ratio, price));
  }

  private planOne(holding: AffectedHolding, context: ProcessorContext, ratio: number, price: number | null): PlannedClientChange {
    const { action, runReference, elections = {} } = context;
    if (holding.entitlement?.status === 'BLOCKED') return unchanged(holding, 'BLOCKED', holding.entitlement.notes.join(' '));

    const eveShares = holding.entitlement?.shares ?? holding.quantity;
    const currency = holding.clientCurrency;
    // rightsEntitlement takes (new, for): here "ratio rights per 1 share".
    const { rights, fractional } = rightsEntitlement(eveShares, ratio, 1);
    const details = (action.details ?? {}) as Record<string, unknown>;
    const window = [details.subscriptionStart, details.subscriptionEnd].filter(Boolean).map((d) => String(d).slice(0, 10)).join(' to ');
    const base = { ...unchangedImpact(holding, 'READY', null), fractionalShares: fractional, entitledShares: eveShares };
    const at = price === null ? '' : ` at ${cash(price, currency)} per share`;

    const taken = elections[holding.clientId] ?? 0;
    if (taken > 0) {
      if (price === null) return unchanged(holding, 'BLOCKED', 'The subscription price is not set.');
      const cost = toMoney(dec(taken).mul(price));
      const quantity = normalize(holding.quantity + taken);
      const averageCost = normalize((holding.quantity * holding.averageCost + cost) / quantity);
      const marketValue = normalize(quantity * holding.currentPrice);
      return {
        impact: {
          ...base,
          quantityAfter: quantity,
          averageCostAfter: averageCost,
          marketValueAfter: marketValue,
          cashImpact: -cost,
          // A purchase adds to cost rather than taking from it.
          basisReduction: -cost,
          note: `${trim(taken)} rights shares bought${at}, of ${rights} offered.`,
        },
        transactions: [
          {
            clientId: holding.clientId,
            ticker: holding.ticker,
            type: 'BUY',
            quantity: taken,
            price,
            amount: cost,
            date: action.paymentDate ?? action.effectiveDate,
            description: `Rights issue: ${trim(taken)} ${holding.ticker} taken up${at}`,
            reference: runReference,
          },
        ],
        holdingUpdate: { holdingId: holding.holdingId, quantity, averageCost, marketValue },
        newHolding: null,
      };
    }

    return {
      impact: {
        ...base,
        note:
          `${rights} right(s) entitled` +
          (price !== null ? `; ${cash(rights * price, currency)} to take up in full` : '') +
          (window ? `; subscription window ${window}` : '') +
          '. Not subscribed — requires explicit instruction.',
      },
      transactions: [
        {
          clientId: holding.clientId,
          ticker: holding.ticker,
          type: 'RIGHTS_ENTITLEMENT',
          // Rights are not shares: a quantity here would be replayed as a holding.
          quantity: null,
          price,
          amount: 0,
          date: action.exDate ?? action.effectiveDate,
          description:
            `Rights issue entitlement — ${rights} right(s) on ${trim(eveShares)} shares of ${holding.ticker}${at}` +
            (fractional > 1e-9 ? `; ${trim(fractional)} fractional right lapsed` : '') +
            '. Unexercised.',
          reference: runReference,
        },
      ],
      holdingUpdate: null,
      newHolding: null,
    };
  }
}
