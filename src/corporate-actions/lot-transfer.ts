/**
 * Moving a position to another symbol: a rename, or a merger paid in shares.
 *
 * The holding cannot simply be relabelled. Every report is replayed from the
 * ledger, so a rename that touched only the holding left the purchases under
 * the old symbol, and the client appeared to hold both. Instead the open lots
 * are closed under the old symbol and reopened under the new one, each with
 * its own cost and its original purchase date. No cash moves, so nothing here
 * reaches XIRR, and the holding period never restarts.
 *
 * Row shapes are the demerger's (see demerger.ts), so every replay reads them
 * the same way: one negative row closing the lots, then one positive row per
 * lot carrying `costBasis`, `acquisitionDate` and `costFactor`, its share of
 * whatever basis the replay itself had. The factors add up to 1.
 *
 * Cash in a merger is a sale. The part of each lot's cost it pays for is
 * reopened under the old symbol and sold at once, so the gain is worked out lot
 * by lot from the original dates and the proceeds enter XIRR as real money.
 */
import type { Market } from '@prisma/client';
import { shareDelta } from '../analytics/calculators/flows';
import { replayLots, type LotLedgerRow } from '../analytics/calculators/tax-lots';
import { dec, sumOf, toNumber } from '../common/decimal';
import type { EveLot } from './demerger';
import { tradeDay } from './dividend-entitlement';
import type { PlannedTransaction } from './processors/processor.interface';

/** A client's open lots in the outgoing symbol, and the day they move. */
export interface TransferEligibility {
  lots: EveLot[];
  shares: number;
  date: Date;
  status: 'OK' | 'BLOCKED';
  notes: string[];
}

/**
 * The lots to move, taken from the client's whole ledger in the old symbol and
 * proved against the holding. A position whose ledger does not add up to its
 * holding is refused, because moving it would write the wrong figure.
 *
 * A rename takes effect for the client when they stop trading the old symbol:
 * a broker file may go on using it for days. A merger ends the old shares, so
 * a later trade in them is a mistake to correct first.
 */
export function transferLots(input: {
  type: string;
  symbol: string;
  rows: readonly (LotLedgerRow & { ticker: string | null })[];
  heldToday: number;
  effectiveDate: Date;
  market: Market;
  today?: Date;
}): TransferEligibility {
  const { symbol, market, effectiveDate } = input;
  const rows = input.rows.filter((r) => r.ticker === symbol);
  const replay = replayLots(rows as LotLedgerRow[], { market });
  const lots = replay.openLots
    .filter((l) => l.ticker === symbol && l.quantity > 1e-9)
    .map((l) => ({ quantity: l.quantity, unitCost: l.unitCost, acquiredOn: l.acquiredOn }));
  const shares = toNumber(sumOf(lots.map((l) => l.quantity)));
  const blocked = (note: string): TransferEligibility => ({ lots, shares, date: effectiveDate, status: 'BLOCKED', notes: [note] });

  if (replay.unmatchedSales.length > 0 || Math.abs(shares - input.heldToday) > 1e-6) {
    return blocked(`The ledger accounts for ${shares} ${symbol} shares but the holding is ${input.heldToday}. Reconcile the position first.`);
  }

  const effectiveDay = tradeDay(effectiveDate, market);
  const lastTrade = rows
    .filter((r) => shareDelta(r) !== 0)
    .map((r) => tradeDay(r.date, market))
    .filter((d) => d >= effectiveDay)
    .sort()
    .pop();
  if (!lastTrade) return { lots, shares, date: effectiveDate, status: 'OK', notes: [] };
  if (input.type !== 'TICKER_CHANGE') {
    return blocked(`${symbol} has a trade on ${lastTrade}, after the shares were exchanged on ${effectiveDay}. Correct that trade first.`);
  }
  const date = new Date(Date.parse(`${lastTrade}T00:00:00.000Z`) + 86_400_000);
  if (date > (input.today ?? new Date())) return blocked(`${symbol} was traded on ${lastTrade}. Apply the rename a day later.`);
  return { lots, shares, date, status: 'OK', notes: [`Moved the day after the last trade under ${symbol} (${lastTrade}).`] };
}

export interface LotTransferPlan {
  transactions: PlannedTransaction[];
  /** Shares received in the new symbol. */
  newShares: number;
  newCost: number;
  /** Entitlement below one whole share that was not issued. */
  fraction: number;
  /** Cost the cash part paid for. */
  soldCost: number;
  cash: number;
}

export function planLotTransfer(input: {
  clientId: string;
  type: 'TICKER_CHANGE' | 'MERGER' | 'ACQUISITION';
  from: string;
  to: string | null;
  lots: readonly EveLot[];
  /** New shares per old share. 1 for a rename, 0 for a merger paid in cash alone. */
  ratio: number;
  /** Cash per old share. */
  cashPerShare: number;
  /** Percent of the cost the cash part pays for: 0 for all shares, 100 for all cash. */
  cashCostPct: number;
  /** Issue whole shares only. */
  wholeShares: boolean;
  date: Date;
  reference: string;
}): LotTransferPlan {
  const { clientId, type, from, to, lots, ratio, cashPerShare, date, reference } = input;
  if (ratio > 0 && !to) throw new Error(`${from}: the new symbol is required when shares are exchanged.`);

  const shares = toNumber(sumOf(lots.map((l) => l.quantity)));
  const cost = lots.reduce((s, l) => s.add(dec(l.quantity).mul(l.unitCost)), dec(0));
  const sold = dec(input.cashCostPct).div(100);
  const kept = dec(1).sub(sold);
  const row = (r: Partial<PlannedTransaction> & Pick<PlannedTransaction, 'ticker' | 'quantity' | 'description'>): PlannedTransaction => ({
    clientId, type, price: null, amount: 0, date, reference, costBasis: null, costFactor: null, acquisitionDate: null, ...r,
  });

  const issued = lots.map((l) => toNumber(dec(l.quantity).mul(ratio)));
  const raw = toNumber(sumOf(issued));
  const whole = input.wholeShares ? Math.floor(raw + 1e-9) : raw;
  const fraction = toNumber(dec(raw).sub(whole));
  // Taken off the newest lots, so the oldest stay whole.
  let short = fraction;
  for (let i = issued.length - 1; i >= 0 && short > 1e-9; i--) {
    const cut = Math.min(short, issued[i]);
    issued[i] = toNumber(dec(issued[i]).sub(cut));
    short = toNumber(dec(short).sub(cut));
  }

  // A lot too small to receive a whole share hands its cost to the lot before
  // it, so no cost is lost.
  const received = lots.map((lot, i) => ({ quantity: issued[i], cost: dec(lot.quantity).mul(lot.unitCost).mul(kept), factor: kept.mul(lot.quantity).div(shares || 1) }));
  if (ratio > 0) {
    for (let i = received.length - 1; i >= 0; i--) {
      if (received[i].quantity > 1e-9) continue;
      const heir = received.slice(0, i).reverse().find((r) => r.quantity > 1e-9) ?? received.find((r) => r.quantity > 1e-9);
      if (!heir) throw new Error(`${from}: ${shares} shares are worth less than one whole ${to}. Enter what the client was paid by hand.`);
      heir.cost = heir.cost.add(received[i].cost);
      heir.factor = heir.factor.add(received[i].factor);
    }
  }

  const verb = type === 'TICKER_CHANGE' ? `renamed to ${to}` : to && ratio > 0 ? `exchanged for ${to}` : 'bought out for cash';
  const transactions: PlannedTransaction[] = [
    row({ ticker: from, quantity: -shares, costBasis: toNumber(cost.neg()), description: `${from} ${verb}: ${shares} shares (${lots.length} lot${lots.length === 1 ? '' : 's'}) moved out` }),
  ];
  const reopen = (ticker: string, lot: EveLot, quantity: number, basis: ReturnType<typeof dec>, factor: ReturnType<typeof dec>, what: string) => {
    if (quantity <= 1e-9) return;
    transactions.push(
      row({
        ticker,
        quantity,
        costBasis: toNumber(basis),
        costFactor: factor.toNumber(),
        acquisitionDate: lot.acquiredOn,
        description: `${what}: ${quantity} ${ticker}, bought ${lot.acquiredOn.toISOString().slice(0, 10)}`,
      }),
    );
  };
  lots.forEach((lot, i) => {
    if (sold.gt(0)) reopen(from, lot, lot.quantity, dec(lot.quantity).mul(lot.unitCost).mul(sold), sold.mul(lot.quantity).div(shares || 1), 'Part settled in cash');
    if (to && ratio > 0) reopen(to, lot, received[i].quantity, received[i].cost, received[i].factor, type === 'TICKER_CHANGE' ? 'Renamed lot' : `Received for ${from}`);
  });

  const cash = sold.gt(0) ? toNumber(dec(shares).mul(cashPerShare)) : 0;
  if (sold.gt(0)) {
    transactions.push(row({ ticker: from, type: 'SELL', quantity: shares, price: cashPerShare, amount: cash, description: `Cash for ${shares} ${from} at ${cashPerShare} a share` }));
  }
  return { transactions, newShares: toNumber(sumOf(issued)), newCost: toNumber(cost.mul(kept)), fraction, soldCost: toNumber(cost.mul(sold)), cash };
}
