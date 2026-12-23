/**
 * Ticker changes, company name changes and exchange changes — PART 19, 20, 21.
 *
 * These three share a processor because they are one operation: relabelling a
 * security without touching the economics. No shares move, no cash moves, no
 * basis changes. PART 19 states it directly — "this must NOT create a new
 * economic position".
 *
 * ── History keeps the old symbol, and the lots move ─────────────────────────
 *
 * Existing transactions are never rewritten: a client who bought ABC keeps a
 * BUY row that says ABC, so a report dated before the change still reads ABC.
 * Every report is replayed from those rows, though, so relabelling only the
 * holding left ABC open in the ledger and XYZ unexplained. A TICKER_CHANGE
 * therefore closes the open lots under the old symbol and reopens them under
 * the new one, with the same cost and purchase dates (lot-transfer.ts).
 *
 * A name or exchange change keeps the symbol, so it only updates the holding
 * and leaves a marker row.
 */
import { Injectable } from '@nestjs/common';
import { planTransfer } from './lot-transfer.processor';
import {
  AffectedHolding,
  CorporateActionProcessor,
  PlannedClientChange,
  ProcessorContext,
} from './processor.interface';

@Injectable()
export class TickerChangeProcessor implements CorporateActionProcessor {
  readonly name = 'TickerChangeProcessor';

  plan(context: ProcessorContext): PlannedClientChange[] {
    const { action } = context;

    if (action.actionType !== 'TICKER_CHANGE') return context.holdings.map((holding) => this.planOne(holding, context));

    if (!action.newSymbol?.trim()) throw new Error(`${action.symbol} TICKER_CHANGE: newSymbol is required.`);
    return context.holdings
      .filter((h) => h.quantity > 1e-9)
      .map((holding) => planTransfer(holding, context, { ratio: 1, cashPerShare: 0, cashCostPct: 0 }));
  }

  private planOne(
    holding: AffectedHolding,
    context: ProcessorContext,
  ): PlannedClientChange {
    const { action, runReference } = context;

    const details = (action.details ?? {}) as Record<string, unknown>;

    const newCompany = action.newCompany?.trim() || holding.company;
    const newExchange =
      action.actionType === 'EXCHANGE_CHANGE'
        ? String(details.newExchange ?? holding.exchange)
        : holding.exchange;

    const description = this.describe(action.actionType, holding, {
      newCompany,
      newExchange,
      oldExchange: String(details.oldExchange ?? holding.exchange),
    });

    return {
      impact: {
        clientId: holding.clientId,
        clientName: holding.clientName,
        symbol: holding.ticker,
        // Every economic field is identical either side. That is the point.
        quantityBefore: holding.quantity,
        quantityAfter: holding.quantity,
        averageCostBefore: holding.averageCost,
        averageCostAfter: holding.averageCost,
        marketValueBefore: holding.marketValue,
        marketValueAfter: holding.marketValue,
        cashImpact: 0,
        currency: holding.clientCurrency,
        fractionalShares: 0,
        status: 'READY',
        note: description,
      },
      transactions: [
        {
          clientId: holding.clientId,
          ticker: holding.ticker,
          type: 'TICKER_CHANGE',
          // No shares, no money. A relabelling is not a transaction in any
          // economic sense; this row exists purely so the ledger can explain
          // why the symbol differs either side of a date.
          quantity: null,
          price: null,
          amount: 0,
          date: action.effectiveDate,
          description,
          reference: runReference,
        },
      ],
      holdingUpdate: {
        holdingId: holding.holdingId,
        // Unchanged — passed through so the update is a single write.
        quantity: holding.quantity,
        averageCost: holding.averageCost,
        marketValue: holding.marketValue,
        company: newCompany,
        exchange: newExchange,
      },
      newHolding: null,
    };
  }

  private describe(
    actionType: string,
    holding: AffectedHolding,
    next: { newCompany: string; newExchange: string; oldExchange: string },
  ): string {
    switch (actionType) {
      case 'NAME_CHANGE':
        return (
          `Company name change — "${holding.company}" became "${next.newCompany}". ` +
          'Historical records retain the name in force at the time.'
        );
      case 'EXCHANGE_CHANGE':
        return (
          `Exchange change — ${holding.ticker} moved from ${next.oldExchange} to ` +
          `${next.newExchange}. Not a trade; quantity, cost and value are unchanged.`
        );
      default:
        return `Security master update for ${holding.ticker}.`;
    }
  }
}
