import { CashFlow } from '../analytics/calculators/xirr';
import { XirrGap, measureXirr } from '../analytics/calculators/measured-xirr';
import { combineIntegrity, earliestFunding } from '../analytics/calculators/ledger-integrity';
import {
  FamilyMemberPerformance,
  FamilyPeriodReturn,
  MeasuredAccount,
  householdFlows,
  memberRows,
} from '../portfolio-reconstruction/family-performance.service';

/**
 * Consolidating accounts held in different currencies into one base currency,
 * and splitting the result into what the ASSETS earned and what the CURRENCY
 * added or took away.
 *
 * WHY TWO TRANSLATIONS. An NRI's US account measured in rupees moves for two
 * reasons: the stocks moved in dollars, and the dollar moved against the
 * rupee. The reader wants both numbers, not one blended figure. So every
 * account is translated into the base currency twice:
 *
 *   1. SPOT (the real base-currency experience). The opening value at the
 *      opening day's rate, every flow at the rate on its own day, the closing
 *      value at the closing day's rate. This is what the money actually did in
 *      rupees (or dollars), and its XIRR is the TOTAL return.
 *
 *   2. CONSTANT CURRENCY. Every amount at the CLOSING rate. Holding the rate
 *      still removes every currency move, so what is left is the assets'
 *      return in their own currencies, weighted by their size today. Its XIRR
 *      is the ASSET return.
 *
 * The FX effect is total − asset, in percentage points, so the three always
 * add up on the sheet. Money splits the same way: base gain − constant-currency
 * gain is the FX gain, i.e. the revaluation of the opening capital and of each
 * flow from the rate on its day to the closing rate.
 *
 * A single-currency subject (all accounts already in the base currency)
 * translates at a factor of 1 both ways, so asset = total and FX = 0 exactly.
 *
 * The household arithmetic (one XIRR over merged flows, late entrants booked
 * as capital on entry, member gains that sum) is the family engine's own,
 * reused here unchanged: householdFlows and memberRows.
 */

/** What one unit of `currency` is worth in the base currency on `date`. */
export type FactorAt = (currency: string, date: Date) => number;

export interface ConsolidatedAccount extends MeasuredAccount<{ id: string; name: string }> {
  /** The account's own currency (its book's). */
  currency: string;
}

export interface WindowSolve {
  returnPct: number | null;
  annualizedReturnPct: number | null;
  /** Why there is no XIRR p.a. (see measureXirr), and the same in words. */
  gap?: XirrGap | null;
  note?: string | null;
  reason?: string;
}

/**
 * Period money-weighted return and XIRR p.a. for a flow series, by the helper
 * every other sheet uses (measureXirr). `accounts` are the ones the series was
 * built from, already in its currency: they say when the money arrived and
 * whether their ledgers explain what they hold.
 */
export function solveWindow(
  flows: CashFlow[],
  from: Date,
  to: Date,
  accounts: ReadonlyArray<Pick<ConsolidatedAccount, 'funded' | 'integrity'>> = [],
): WindowSolve {
  const solved = measureXirr(flows, to, {
    openedOn: from,
    fundedOn: earliestFunding(accounts.map((a) => a.funded ?? null))?.fundedOn,
    integrity: combineIntegrity(accounts),
  });
  return {
    returnPct: solved.periodReturn,
    annualizedReturnPct: solved.annualized,
    gap: solved.gap,
    note: solved.note,
    reason: solved.solverReason ?? (solved.periodReturn === null ? solved.note ?? undefined : undefined),
  };
}

/** One account in the base currency, at spot rates or at the closing rate throughout. */
export function translate(
  account: ConsolidatedAccount,
  factorAt: FactorAt,
  from: Date,
  to: Date,
  mode: 'spot' | 'constant',
): ConsolidatedAccount {
  const closing = factorAt(account.currency, to);
  const at = (date: Date) => (mode === 'constant' ? closing : factorAt(account.currency, date));
  return {
    ...account,
    openingValue: account.openingValue * at(from),
    closingValue: account.closingValue * closing,
    flows: account.flows.map((f) => ({ date: f.date, amount: f.amount * at(f.date) })),
    integrity: account.integrity && combineIntegrity([{ integrity: account.integrity, factor: closing }]),
  };
}

const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
/** Net money in over the window: interior flows only, sign flipped (money in is negative). */
const netFlowsOf = (flows: CashFlow[]) => flows.slice(1, -1).reduce((s, f) => s - f.amount, 0);

export interface CurrencyAttribution {
  openingValue: number;
  closingValue: number;
  netFlows: number;
  /** The flow series the headline is solved on (base currency, spot). */
  flows: CashFlow[];
  total: WindowSolve;
  asset: WindowSolve;
  /** total − asset, period basis; null when either side has no solution. */
  fxEffectPct: number | null;
  /** total − asset, p.a. basis. */
  fxEffectAnnualizedPct: number | null;
  gain: number;
  assetGain: number;
  fxGain: number;
  /** Each account translated at spot — for member rows. */
  spot: ConsolidatedAccount[];
}

/**
 * Consolidates `accounts` (each in its own currency) into the base currency.
 *
 * `lateEntrants` are worked out on the accounts' own figures (whether an
 * account had anything at the open does not depend on the currency). Their
 * arriving balance is booked at the CLOSING rate both ways, because it is an
 * imputed closing value, not money that crossed the exchanges on entry day:
 * converting it at the entry-day rate would invent an FX gain on capital that
 * never moved.
 */
export function attributeCurrency(
  accounts: ConsolidatedAccount[],
  lateEntrants: FamilyPeriodReturn['lateEntrants'],
  factorAt: FactorAt,
  from: Date,
  to: Date,
): CurrencyAttribution {
  const spot = accounts.map((a) => translate(a, factorAt, from, to, 'spot'));
  const constant = accounts.map((a) => translate(a, factorAt, from, to, 'constant'));

  const openingValue = sum(spot.map((a) => a.openingValue));
  const closingValue = sum(spot.map((a) => a.closingValue));
  const flows = householdFlows(spot, lateEntrants, from, to, openingValue, closingValue);

  const constantOpening = sum(constant.map((a) => a.openingValue));
  const constantClosing = sum(constant.map((a) => a.closingValue));
  const constantFlows = householdFlows(constant, lateEntrants, from, to, constantOpening, constantClosing);

  const total = solveWindow(flows, from, to, spot);
  const asset = solveWindow(constantFlows, from, to, constant);

  const netFlows = netFlowsOf(flows);
  const gain = closingValue - openingValue - netFlows;
  const assetGain = constantClosing - constantOpening - netFlowsOf(constantFlows);

  return {
    openingValue,
    closingValue,
    netFlows,
    flows,
    total,
    asset,
    fxEffectPct:
      total.returnPct !== null && asset.returnPct !== null ? total.returnPct - asset.returnPct : null,
    fxEffectAnnualizedPct:
      total.annualizedReturnPct !== null && asset.annualizedReturnPct !== null
        ? total.annualizedReturnPct - asset.annualizedReturnPct
        : null,
    gain,
    assetGain,
    fxGain: gain - assetGain,
    spot,
  };
}

export interface ConsolidatedMember extends FamilyMemberPerformance {
  currency: string;
  /** The account's figures in its own currency. */
  local: {
    openingValue: number;
    closingValue: number;
    netFlows: number;
    gain: number;
    /** The account's return in its own currency — the asset return. Matches its own sheet. */
    returnPct: number | null;
    annualizedReturnPct: number | null;
  };
}

/**
 * Member rows in the base currency (spot), each carrying its own-currency
 * figures beside them. The base row's return includes the currency move; the
 * local row's is the account's own sheet's figure.
 */
export function consolidatedMembers(
  accounts: ConsolidatedAccount[],
  spot: ConsolidatedAccount[],
  lateEntrants: FamilyPeriodReturn['lateEntrants'],
  from: Date,
  to: Date,
  closingValue: number,
): ConsolidatedMember[] {
  const base = memberRows(spot, lateEntrants, from, to, closingValue);
  const local = new Map(
    memberRows(accounts, lateEntrants, from, to, sum(accounts.map((a) => a.closingValue))).map((r) => [
      r.clientId,
      r,
    ]),
  );
  const currencyOf = new Map(accounts.map((a) => [a.client.id, a.currency]));

  return base.map((row) => {
    const own = local.get(row.clientId)!;
    return {
      ...row,
      currency: currencyOf.get(row.clientId)!,
      local: {
        openingValue: own.openingValue,
        closingValue: own.closingValue,
        netFlows: own.netFlows,
        gain: own.gain,
        returnPct: own.returnPct,
        annualizedReturnPct: own.annualizedReturnPct,
      },
    };
  });
}
