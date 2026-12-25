import { CashFlow } from './xirr';

/**
 * Growth over a span, solved directly rather than through an annual rate.
 *
 * XIRR searches annual rates up to +1000%. A 5% gain on an account three days
 * old is an annual rate of about 38,000%, outside that bracket, so XIRR has no
 * answer for exactly the accounts whose short-window return matters most. The
 * same equation solved for growth over the elapsed span is simply 1.05.
 */

const DAY_MS = 86_400_000;

/**
 * The growth factor over [first flow, `at`] that turns `flows` into `terminal`.
 *
 * Null when the flows have no solution.
 */
export function growthFactor(
  flows: ReadonlyArray<CashFlow>,
  terminal: number,
  at: Date,
  guess = 1,
): number | null {
  const live = flows.filter((f) => f.amount !== 0);
  if (!live.length || !(terminal > 0)) return null;

  const t0 = Math.min(...live.map((f) => f.date.getTime()));
  const span = at.getTime() - t0;
  const legs = live.map((f) => ({
    capital: -f.amount,
    e: span > 0 ? (at.getTime() - f.date.getTime()) / span : 1,
  }));

  const f = (g: number) => legs.reduce((s, l) => s + l.capital * g ** l.e, 0) - terminal;
  const df = (g: number) => legs.reduce((s, l) => s + l.capital * l.e * g ** (l.e - 1), 0);
  const tolerance = terminal * 1e-10;

  // Newton from the previous day's answer keeps a book with several sign
  // changes on one continuous root rather than hopping between them.
  let g = guess;
  for (let i = 0; i < 60; i++) {
    const y = f(g);
    if (Math.abs(y) < tolerance) return g;
    const next = g - y / df(g);
    if (!Number.isFinite(next) || next <= 0) break;
    g = next;
  }

  let lo = 1e-4;
  let hi = 100;
  let yLo = f(lo);
  if (yLo * f(hi) > 0) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    const y = f(mid);
    if (Math.abs(y) < tolerance || hi - lo < 1e-12) return mid;
    if (yLo * y < 0) hi = mid;
    else {
      lo = mid;
      yLo = y;
    }
  }
  return null;
}

/**
 * Growth to the close of `day`, with every flow timed the same way as the
 * valuations around it.
 *
 * A valuation is struck at the END of its day, and a trade is made DURING one.
 * Dating both at midnight gave money that arrived on the valuation day no time
 * at work at all, so whatever it lost that day was charged to the capital that
 * was there before it. An account seeded with $100 that received $3,183 the
 * next day and slipped $40 (1.2% of the money at work) read as down 40%, then
 * recovered to 97.55 the day after, with every price present throughout.
 *
 * So a flow is dated at the start of its day, the closing valuation at the end
 * of `day`, and the opening valuation (`openedOn`) at the end of its own.
 */
export function growthToClose(
  flows: ReadonlyArray<CashFlow>,
  terminal: number,
  day: Date,
  openedOn?: Date,
  guess = 1,
): number | null {
  const opened = openedOn?.getTime();
  return growthFactor(
    flows.map((f) =>
      f.date.getTime() === opened ? { date: new Date(f.date.getTime() + DAY_MS), amount: f.amount } : f,
    ),
    terminal,
    new Date(day.getTime() + DAY_MS),
    guess,
  );
}

/** True when money moved on the closing day itself, the one case the two timings disagree on. */
export function movedOn(flows: ReadonlyArray<CashFlow>, day: Date): boolean {
  return flows.some((f) => f.amount !== 0 && f.date.getTime() >= day.getTime());
}
