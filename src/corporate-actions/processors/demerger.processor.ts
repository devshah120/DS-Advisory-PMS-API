/**
 * Demergers (schemes of arrangement). The arithmetic is in ../demerger.ts;
 * this turns it into the engine's plan shape and sizes the holdings.
 *
 * Unlike SpinOffProcessor, which works on today's Holding and allocates no
 * basis until told to, a demerger is processed lot by lot from the record
 * date, with the cost apportionment the scheme notified. That is what keeps a
 * capital-gains statement right afterwards: each resulting-company lot has the
 * acquisition date and the cost of the parent lot it came from.
 *
 * ── Holdings are sized by the ledger replay, not by hand ───────────────────
 *
 * A Holding is a summary of its ledger rows (see ggc-holding-edits-go-
 * through-ledger). So the post-scheme quantity and average cost are taken from
 * `ledger-replay.replayLots` over the client's existing rows PLUS the rows this
 * plan writes. The next lot edit or Transactions-page sync replays the same
 * rows by the same rule and arrives at the same figures, so the scheme can
 * never be quietly undone by an unrelated edit.
 */
import { Injectable } from '@nestjs/common';
import { replayLots } from '../../holdings/ledger-replay';
import {
  demergerTermsOf,
  parentSymbolAfter,
  planDemergerRows,
  type DemergerTerms,
} from '../demerger';
import { normalize } from '../ratio';
import {
  AffectedHolding,
  CorporateActionProcessor,
  PlannedClientChange,
  PlannedTransaction,
  ProcessorContext,
} from './processor.interface';

@Injectable()
export class DemergerProcessor implements CorporateActionProcessor {
  readonly name = 'DemergerProcessor';

  plan(context: ProcessorContext): PlannedClientChange[] {
    const terms = demergerTermsOf(context.action);
    if (!terms.resultingSymbol) {
      throw new Error(`${context.action.symbol} DEMERGER: the resulting symbol is required.`);
    }
    return context.holdings.map((holding) => this.planOne(holding, terms, context));
  }

  private planOne(
    holding: AffectedHolding,
    terms: DemergerTerms,
    context: ProcessorContext,
  ): PlannedClientChange {
    const { action, runReference, settings } = context;
    const eligibility = holding.demerger;
    if (!eligibility) {
      throw new Error(
        `${action.symbol} DEMERGER: no eve-of-record-date lots for ${holding.clientName}. ` +
          'CorporateActionService must attach them before planning.',
      );
    }

    const parentAfter = parentSymbolAfter(terms);
    const renamed = parentAfter !== terms.parentSymbol;
    const isCurrentHolder = !!holding.holdingId;

    const baseImpact = {
      clientId: holding.clientId,
      clientName: holding.clientName,
      symbol: terms.parentSymbol,
      quantityBefore: holding.quantity,
      averageCostBefore: holding.averageCost,
      marketValueBefore: holding.marketValue,
      cashImpact: 0,
      currency: holding.clientCurrency,
    };

    if (eligibility.status === 'BLOCKED') {
      return {
        impact: {
          ...baseImpact,
          quantityAfter: holding.quantity,
          averageCostAfter: holding.averageCost,
          marketValueAfter: holding.marketValue,
          fractionalShares: 0,
          status: 'BLOCKED',
          note: eligibility.notes.join(' '),
        },
        transactions: [],
        holdingUpdate: null,
        newHolding: null,
      };
    }

    const plan = planDemergerRows({
      clientId: holding.clientId,
      terms,
      lots: eligibility.lots,
      date: action.effectiveDate,
      reference: runReference,
      fractionalPolicy: settings.fractionalSharePolicy,
    });

    // Size the parent exactly as the ledger replay will: every row under the
    // symbol it trades as afterwards. Without a rename that includes its own
    // closing row and full history; with one, only the reopened lots (the old
    // symbol is closed out and holds nothing afterwards).
    const parent = replayLots([
      ...eligibility.rows.filter((r) => r.ticker === parentAfter),
      ...plan.transactions.filter((t) => t.ticker === parentAfter).map(asReplayRow),
    ]);
    const parentAverageCost = parent.quantity > 0 ? normalize(parent.costBasis / parent.quantity) : 0;

    if (isCurrentHolder && Math.abs(parent.quantity - holding.quantity) > 1e-6) {
      // parentLotsOnEve already proved the ledger matches the holding, so this
      // is a planning bug, never a data condition. Refuse loudly.
      throw new Error(
        `${holding.clientName}: replay gives ${parent.quantity} ${parentAfter} after the scheme, ` +
          `but the holding is ${holding.quantity}.`,
      );
    }

    // The resulting company is sized by the same replay, so a fraction sold
    // for cash leaves the holding at its whole shares and their share of cost.
    const resulting = replayLots(
      plan.transactions.filter((t) => t.ticker === terms.resultingSymbol).map(asReplayRow),
    );
    const resultingAverageCost =
      resulting.quantity > 0 ? normalize(resulting.costBasis / resulting.quantity) : 0;
    const parentCostBefore = normalize(holding.quantity * holding.averageCost);
    const parentCostAfter = normalize(holding.quantity * parentAverageCost);

    const notes = [
      `${trim(plan.parentShares)} ${terms.parentSymbol} → ${trim(plan.parentShares)} ${parentAfter} ` +
        `(${terms.parentCostPct}% of cost) + ${trim(plan.resultingShares)} ${terms.resultingSymbol} ` +
        `(${terms.resultingCostPct}% of cost, ${trim(resultingAverageCost)}/share).`,
      ...eligibility.notes,
    ];
    if (plan.fractionalShares > 1e-9) {
      notes.push(
        plan.fractionCash > 0 || terms.fractionCashPerShare !== null
          ? `${trim(plan.fractionalShares)} fractional ${terms.resultingSymbol} sold by the trustee for ` +
              `${trim(plan.fractionCash)} cash, booked as a sale from the original acquisition date.`
          : `${trim(plan.fractionalShares)} fractional ${terms.resultingSymbol} not issued. Enter the trustee's ` +
              'cash per fractional share on the demerger when it is paid; the amendment books it as a sale.',
      );
    }
    if (Math.abs(plan.eveCost - parentCostBefore) > 0.01 && isCurrentHolder) {
      notes.push(
        `FIFO cost of the record-date lots (${trim(plan.eveCost)}) differs from the holding's average-cost ` +
          `basis (${trim(parentCostBefore)}) because of earlier partial sales; the lots are apportioned.`,
      );
    }

    return {
      impact: {
        ...baseImpact,
        quantityAfter: holding.quantity,
        averageCostAfter: isCurrentHolder ? parentAverageCost : 0,
        marketValueAfter: holding.marketValue,
        fractionalShares: plan.fractionalShares,
        // The fraction's cash is real money in. Reconciliation counts it as
        // basis out only for touched positions' own cost, which it is not:
        // see basisReduction, which states the parent's change exactly.
        cashImpact: plan.fractionCash,
        // The basis that left the parent position. Reconciliation checks the
        // parent's stored cost moved by exactly this much; the resulting
        // company's lots receive it (see planDemergerRows' conservation check).
        basisReduction: isCurrentHolder ? normalize(parentCostBefore - parentCostAfter) : 0,
        status: 'READY',
        note: notes.join(' '),
      },
      transactions: plan.transactions,
      holdingUpdate: isCurrentHolder
        ? {
            holdingId: holding.holdingId,
            quantity: holding.quantity,
            averageCost: parentAverageCost,
            marketValue: holding.marketValue,
            ...(renamed
              ? {
                  ticker: parentAfter,
                  company: terms.renamedParentCompany ?? holding.company,
                }
              : {}),
          }
        : null,
      newHolding:
        resulting.quantity > 1e-9
          ? {
              clientId: holding.clientId,
              ticker: terms.resultingSymbol,
              company: terms.resultingCompany ?? terms.resultingSymbol,
              quantity: normalize(resulting.quantity),
              averageCost: resultingAverageCost,
              // A demerged business is a slice of the parent, so the parent's
              // classification is the best default until the classification
              // service or the desk refines it.
              sector: holding.sector,
              industry: holding.industry,
              country: holding.country,
              exchange: holding.exchange,
            }
          : null,
    };
  }
}

function asReplayRow(t: PlannedTransaction) {
  return {
    type: t.type as string,
    quantity: t.quantity,
    amount: t.amount,
    date: t.date,
    costBasis: t.costBasis ?? null,
  };
}

function trim(n: number): string {
  return Number.isInteger(n) ? String(n) : String(normalize(n));
}
