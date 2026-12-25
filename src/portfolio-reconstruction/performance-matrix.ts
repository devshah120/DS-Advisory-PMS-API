import { INCEPTION_DATE } from '../analytics/calculators/flows';
import { Market, MARKETS } from '../common/market-scope';
import { ResolvedPeriod, resolvePeriod } from './periods';

/**
 * The horizons of the multi-period performance matrix: 1M, 3M, 6M, FYTD (YTD on
 * the US book), 1Y, 3Y and since inception, all measured to one as-of date.
 *
 * Two kinds of horizon:
 *
 *  - TRAILING (1M … 3Y) have a fixed length. They open on the close of the same
 *    calendar day N months before the as-of date (a month-end is used when that
 *    day does not exist, so 31-May less three months opens on 28/29-Feb). A
 *    trailing horizon that would open before the mandate's inception is NOT
 *    clamped: a "3Y" figure measured over five months is not a 3Y figure, so
 *    the column is reported as unavailable and the sheet prints "—".
 *  - ANCHORED (FYTD, since inception) are resolved by `resolvePeriod`, exactly
 *    as the period selector resolves them, so the matrix and the headline can
 *    never disagree about where FYTD opens. For an account open since the
 *    house's 30-June baseline, FYTD keeps the period selector's
 *    clamp-and-disclose rule: it opens on the baseline and carries
 *    `clampedToInception`, which the sheet marks.
 *
 * An account funded AFTER the baseline gets no figure for any horizon that
 * opens before its money arrived, FYTD included. Clamping them all to the
 * funding date printed one number under 1M, 3M, 6M, YTD and Since Inception,
 * which reads as five measurements and is one.
 */

export type MatrixHorizon = '1M' | '3M' | '6M' | 'FYTD' | '1Y' | '3Y' | 'SI';

export interface MatrixWindow {
  key: MatrixHorizon;
  /** Column heading: "FYTD" on the Indian book, "YTD" on the US one. */
  label: string;
  /** Null when the horizon reaches back before the mandate's inception. */
  resolved: ResolvedPeriod | null;
  /** Why `resolved` is null. */
  reason?: string;
}

const TRAILING: ReadonlyArray<[MatrixHorizon, number]> = [
  ['1M', 1],
  ['3M', 3],
  ['6M', 6],
  ['1Y', 12],
  ['3Y', 36],
];

const ORDER: ReadonlyArray<MatrixHorizon> = ['1M', '3M', '6M', 'FYTD', '1Y', '3Y', 'SI'];

function utcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

const fmt = (d: Date) =>
  d.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' });

/** The same calendar day `months` earlier, or that month's last day when it is shorter. */
export function monthsBefore(date: Date, months: number): Date {
  const day = utcDay(date);
  const first = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() - months, 1));
  const lastDay = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(day.getUTCDate(), lastDay)));
}

/**
 * The matrix's windows as of `asOf`, on `market`'s calendar, floored at the
 * account's own inception (the later of the house 30-June baseline and
 * `clientInception`, the same floor every period window obeys).
 *
 * `fundedOn` is the day the money arrived, for the reason a blank gives.
 */
export function matrixWindows(
  asOf: Date,
  market: Market,
  clientInception?: Date,
  fundedOn?: Date,
): MatrixWindow[] {
  const day = utcDay(asOf);
  const opts = { asOf: day, market, clientInception };

  const inception = resolvePeriod('INCEPTION', opts);
  const floor = inception.from;
  // Open since the house baseline: the opening valuation is a funded one, so a
  // window may start on it. Funded later: the floor is the empty close before
  // the first purchase, so a window has to start after it.
  const fundedLater = floor > INCEPTION_DATE;
  const start = fundedLater && fundedOn ? fundedOn : floor;
  const notFunded = (label: string, from: Date) =>
    `Not funded at the start of this period: ${label} opens ${fmt(from)}, the account was funded ${fmt(start)}.`;

  const windows = new Map<MatrixHorizon, MatrixWindow>();
  windows.set('SI', { key: 'SI', label: 'Since Inception', resolved: inception });
  const ytdLabel = MARKETS[market].fiscalYear.labelPrefix === 'FY' ? 'FYTD' : 'YTD';
  const ytd = resolvePeriod('FYTD', opts);
  windows.set(
    'FYTD',
    fundedLater && ytd.from <= floor
      ? { key: 'FYTD', label: ytdLabel, resolved: null, reason: notFunded(ytdLabel, ytd.nominalFrom ?? ytd.from) }
      : { key: 'FYTD', label: ytdLabel, resolved: ytd },
  );

  for (const [key, months] of TRAILING) {
    const from = monthsBefore(day, months);
    if (from < floor || (fundedLater && from <= floor)) {
      windows.set(key, {
        key,
        label: key,
        resolved: null,
        reason: fundedLater
          ? notFunded(key, from)
          : `Inception (${fmt(floor)}) is after the ${key} start (${fmt(from)}).`,
      });
      continue;
    }
    const resolved = resolvePeriod('CUSTOM', { ...opts, from, to: day });
    windows.set(key, { key, label: key, resolved: { ...resolved, period: key, label: key } });
  }

  return ORDER.map((k) => windows.get(k)!);
}
