import { growthFactor, growthToClose } from '../analytics/calculators/growth';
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
 *
 * A session's flows are treated as arriving before that session's move, and its
 * value as struck after it (see growthToClose). A deposit is therefore never
 * the reason the line moves on the day it lands.
 *
 * A session with no price for a holding is valued at that holding's last close
 * (HistoricalPriceService.closeSeries), never at zero.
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

export { growthFactor };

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
  /**
   * The day the account's money arrived (see fundedInception). A line that
   * starts mid-window starts here, the same date the footnote and the 30-day
   * test use; an IST-stamped trade otherwise starts it a day early.
   */
  fundedOn?: Date;
}

export function buildEquityCurve(input: EquityCurveInput): EquityCurvePoint[] {
  const { dates, values, flowsThrough, indexLevel, closing, fundedOn } = input;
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
      if (!points.length && fundedOn && dates[i] < fundedOn) continue;

      // Between selling out and buying back nothing is invested, so nothing moves.
      if (values[i] > 0) {
        const solved = growthToClose(flows, values[i], dates[i], dates[0], portfolio);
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
          const grown = close && units !== null ? growthToClose(flows, units * close, dates[i], dates[0], benchmark) : null;
          if (grown !== null) benchmark = grown;
        }
      }
    }

    // A book funded mid-window starts at 100 on the day its money arrived: what
    // was paid, before anything moved. That day's own move is in the next point.
    // Money that arrived on the closing day leaves only the day before to start from.
    if (!points.length) {
      points.push({
        date: iso(i === last ? dates[i - 1] : dates[i]),
        portfolio: 100,
        benchmark: benchmark === null ? null : 100,
      });
      if (i !== last) continue;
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
