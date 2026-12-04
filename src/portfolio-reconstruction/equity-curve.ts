import { CashFlow } from '../analytics/calculators/xirr';

/**
 * The cumulative "growth of 100" line behind the Performance sheet.
 *
 * Each point answers the headline's own question at an earlier date: the
 * money-weighted return from the window's open to that day, as 100 × (1 + r).
 * The last point therefore IS the headline period return, and the benchmark's
 * last point is the benchmark figure beside it. A time-weighted line would end
 * on a different number from the KPI it is drawn under, on every book that
 * traded inside the window.
 *
 * The benchmark is the same money in the index: every flow buys or sells index
 * units at that day's close. On a window with no flows that is exactly the
 * index's own close rebased to 100.
 */

export interface EquityCurvePoint {
  /** YYYY-MM-DD. */
  date: string;
  portfolio: number;
  benchmark: number | null;
}

export interface EquityCurve {
  from: Date;
  to: Date;
  /** The index the line is drawn against, or null when the book has none. */
  benchmark: { code: string; name: string } | null;
  points: EquityCurvePoint[];
  /** Why there is no line, when `points` is empty. */
  reason?: string;
}

const DAY_MS = 86_400_000;
const iso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * The growth factor over [first flow, `at`] that turns `flows` into `terminal`.
 *
 * The same root as XIRR, solved as growth over the elapsed span instead of as
 * an annual rate. A 3% move in one day is an annual rate of millions of
 * percent, outside any bracket XIRR can search; here it is simply 1.03.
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

export interface EquityCurveInput {
  /** Valuation dates, ascending: the window's open first, its close last. */
  dates: Date[];
  /** Securities value on each date, aligned with `dates`. */
  values: number[];
  /** The window's flows as the valuation of `dates[i]` saw them, opening value excluded. */
  flowsThrough: (i: number) => CashFlow[];
  /** Index level on or before a date, in the book's currency. */
  indexLevel: ((date: Date) => number | null) | null;
  /** The sheet's own period returns, which the last point must equal. */
  closing: { portfolio: number; benchmark: number | null };
}

export function buildEquityCurve(input: EquityCurveInput): EquityCurvePoint[] {
  const { dates, values, flowsThrough, indexLevel, closing } = input;
  const last = dates.length - 1;
  const points: EquityCurvePoint[] = [];
  let portfolio = 1;
  let benchmark: number | null = indexLevel && closing.benchmark !== null ? 1 : null;

  if (values[0] > 0) points.push({ date: iso(dates[0]), portfolio: 100, benchmark: benchmark && 100 });

  for (let i = 1; i <= last; i++) {
    if (i === last) {
      portfolio = 1 + closing.portfolio;
      benchmark = closing.benchmark === null ? null : 1 + closing.benchmark;
    } else {
      const flows: CashFlow[] = [{ date: dates[0], amount: -values[0] }, ...flowsThrough(i)];
      // No capital has arrived yet: the line starts when the money does.
      if (!flows.some((f) => f.amount !== 0)) continue;

      // Between selling out and buying back nothing is invested, so nothing moves.
      if (values[i] > 0) {
        const solved = growthFactor(flows, values[i], dates[i], portfolio);
        if (solved === null) continue;
        portfolio = solved;

        if (indexLevel && benchmark !== null) {
          const close = indexLevel(dates[i]);
          let units: number | null = 0;
          for (const f of flows) {
            if (f.amount === 0) continue;
            const level = indexLevel(f.date);
            units = level && units !== null ? units - f.amount / level : null;
          }
          const grown = close && units !== null ? growthFactor(flows, units * close, dates[i], benchmark) : null;
          if (grown !== null) benchmark = grown;
        }
      }
    }

    // A book funded mid-window starts at 100 on the valuation before its first purchase.
    if (!points.length) {
      points.push({ date: iso(dates[i - 1]), portfolio: 100, benchmark: benchmark === null ? null : 100 });
    }
    points.push({
      date: iso(dates[i]),
      portfolio: portfolio * 100,
      benchmark: benchmark === null ? null : benchmark * 100,
    });
  }
  return points;
}

/** The window's open and close, with every session strictly between them. */
export function curveDates(from: Date, to: Date, sessions: ReadonlyArray<string> | null): Date[] {
  const open = iso(from);
  const close = iso(to);
  if (close <= open) return [from];
  const interior = sessions?.length ? sessions.filter((d) => d > open && d < close) : weekdaysBetween(from, to);
  return [from, ...interior.map((d) => new Date(`${d}T00:00:00.000Z`)), to];
}

/** Monday-to-Friday dates strictly inside the window. */
export function weekdaysBetween(from: Date, to: Date): string[] {
  const out: string[] = [];
  for (let t = from.getTime() + DAY_MS; t < to.getTime(); t += DAY_MS) {
    const d = new Date(t);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(iso(d));
  }
  return out;
}
