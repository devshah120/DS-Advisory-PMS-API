/**
 * Renames, and mergers paid in shares, cash or both. The lots move from the old
 * symbol to the new one with their cost and purchase dates (see
 * ../lot-transfer.ts for the rows and why they have that shape).
 */
import type { CorporateAction } from '@prisma/client';
import { replayLots } from '../../holdings/ledger-replay';
import { planLotTransfer } from '../lot-transfer';
import { normalize } from '../ratio';
import { cash, numberOrNull, trim, unchanged } from './planned';
import type { AffectedHolding, PlannedClientChange, ProcessorContext } from './processor.interface';

export interface TransferTerms {
  /** New shares per old share. */
  ratio: number;
  cashPerShare: number;
  cashCostPct: number;
}

/** What a merger pays, and how much of the cost the cash part covers. */
export function mergerTermsOf(action: Pick<CorporateAction, 'symbol' | 'actionType' | 'details' | 'cashAmount' | 'newSymbol'>): TransferTerms {
  const d = (action.details ?? {}) as Record<string, unknown>;
  const ratio = numberOrNull(d.exchangeRatio) ?? 0;
  const cashPerShare = numberOrNull(d.cashPerShare) ?? action.cashAmount ?? 0;
  if (ratio <= 0 && cashPerShare <= 0) {
    throw new Error(`${action.symbol} ${action.actionType}: neither an exchange ratio nor cash consideration is set.`);
  }
  if (ratio > 0 && !action.newSymbol?.trim()) {
    throw new Error(`${action.symbol} ${action.actionType}: newSymbol is required when shares are exchanged.`);
  }
  if (cashPerShare <= 0) return { ratio, cashPerShare: 0, cashCostPct: 0 };
  if (ratio <= 0) return { ratio: 0, cashPerShare, cashCostPct: 100 };
  const cashCostPct = numberOrNull(d.cashCostPct);
  if (cashCostPct === null || cashCostPct <= 0 || cashCostPct >= 100) {
    throw new Error(
      `${action.symbol} ${action.actionType}: enter the percent of cost the cash part covers. ` +
        "It is in the issuer's Form 8937 or scheme document.",
    );
  }
  return { ratio, cashPerShare, cashCostPct };
}

export function planTransfer(holding: AffectedHolding, context: ProcessorContext, terms: TransferTerms): PlannedClientChange {
  const { action, settings, runReference } = context;
  const type = action.actionType as 'TICKER_CHANGE' | 'MERGER' | 'ACQUISITION';
  const { transfer } = holding;
  if (!transfer) {
    throw new Error(`${action.symbol} ${type}: no open lots for ${holding.clientName}. CorporateActionService must attach them before planning.`);
  }
  if (transfer.status === 'BLOCKED') return unchanged(holding, 'BLOCKED', transfer.notes.join(' '));

  const to = action.newSymbol?.trim().toUpperCase() || null;
  const plan = planLotTransfer({
    clientId: holding.clientId, type, from: holding.ticker, to, lots: transfer.lots, ...terms,
    wholeShares: type !== 'TICKER_CHANGE' && settings.fractionalSharePolicy !== 'RETAIN',
    date: transfer.date, reference: runReference,
  });

  // Sized by the same replay every later ledger edit uses, so an unrelated
  // edit cannot undo the move.
  const received = replayLots(plan.transactions.filter((t) => to !== null && t.ticker === to));
  const averageCost = received.quantity > 0 ? normalize(received.costBasis / received.quantity) : 0;
  const quantity = normalize(received.quantity);
  const costBefore = normalize(holding.quantity * holding.averageCost);
  const company = action.newCompany?.trim() || (type === 'TICKER_CHANGE' ? holding.company : to) || holding.company;
  // A rename keeps its Holding row, with its name, sector and price.
  const inPlace = type === 'TICKER_CHANGE' && !holding.holdsTarget;

  const notes = [...transfer.notes];
  if (type === 'TICKER_CHANGE') notes.unshift(`${holding.ticker} becomes ${to}. ${trim(quantity)} shares, purchase dates kept.`);
  if (type !== 'TICKER_CHANGE' && quantity > 0) notes.unshift(`Receives ${trim(quantity)} ${to} at ${trim(averageCost)} a share, purchase dates kept.`);
  if (plan.cash > 0) {
    notes.push(`${cash(plan.cash, holding.clientCurrency)} cash against a cost of ${cash(plan.soldCost, holding.clientCurrency)}. Check the tax treatment.`);
  }
  if (plan.fraction > 1e-9) notes.push(`${trim(plan.fraction)} of a share was not issued. Add the cash paid for it when it arrives.`);
  if (Math.abs(plan.newCost + plan.soldCost - costBefore) > 0.01) {
    notes.push(`Cost by lot is ${cash(plan.newCost + plan.soldCost, holding.clientCurrency)}; the holding showed ${cash(costBefore, holding.clientCurrency)} because of earlier part sales.`);
  }

  return {
    impact: {
      clientId: holding.clientId,
      clientName: holding.clientName,
      symbol: holding.ticker,
      quantityBefore: holding.quantity,
      quantityAfter: inPlace ? quantity : 0,
      averageCostBefore: holding.averageCost,
      averageCostAfter: inPlace ? averageCost : 0,
      marketValueBefore: holding.marketValue,
      marketValueAfter: inPlace ? holding.marketValue : 0,
      cashImpact: plan.cash,
      currency: holding.clientCurrency,
      fractionalShares: plan.fraction,
      // The cost that left the old position's Holding row.
      basisReduction: normalize(costBefore - (inPlace ? quantity * averageCost : 0)),
      entitledShares: plan.transactions.length > 0 ? transfer.shares : 0,
      ...(to && quantity > 0 ? { received: { symbol: to, quantity, averageCost } } : {}),
      status: 'READY',
      note: notes.join(' '),
    },
    transactions: plan.transactions,
    holdingUpdate: inPlace
      ? { holdingId: holding.holdingId, quantity, averageCost, marketValue: normalize(quantity * holding.currentPrice), ticker: to!, company }
      : {
          holdingId: holding.holdingId,
          quantity: 0,
          averageCost: 0,
          marketValue: 0,
          ...(plan.cash > 0 ? { realizedPnL: normalize(plan.cash - plan.soldCost) } : {}),
        },
    newHolding:
      !inPlace && to && quantity > 0
        ? { clientId: holding.clientId, ticker: to, company, quantity, averageCost, sector: holding.sector, industry: holding.industry, country: holding.country, exchange: holding.exchange }
        : null,
  };
}
