import { BadRequestException } from '@nestjs/common';
import { Market } from '../common/market-scope';
import { ResolvedPeriod, resolvePeriod } from '../portfolio-reconstruction/periods';

/**
 * How a review pack names the window it was written about.
 *
 * One pack is kept per subject and `periodCode`. A closed quarter is the same
 * window forever, so its code is enough. "MTD" is a different window every day
 * and "CUSTOM" a different one every time, and stored bare they collided: the
 * December month-to-date pack was the one opened again in January. Those codes
 * therefore carry their dates:
 *
 *     Q3-CY26                          a closed quarter
 *     QTD@2026-12-25                   a running window, as of that day
 *     CUSTOM@2026-07-01..2026-09-30    a chosen range
 */

const RUNNING = new Set(['INCEPTION', 'MTD', 'QTD', 'FYTD', 'YTD', 'CYTD']);

const iso = (d: Date) => d.toISOString().slice(0, 10);

export function parsePackDate(raw: string): Date {
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || Number.isNaN(parsed.getTime())) {
    throw new BadRequestException(`Invalid date "${raw}". Expected YYYY-MM-DD.`);
  }
  return parsed;
}

export function packPeriodCode(r: ResolvedPeriod): string {
  if (r.period === 'CUSTOM') return `CUSTOM@${iso(r.from)}..${iso(r.to)}`;
  if (RUNNING.has(r.period) || r.openPeriod) return `${r.period}@${iso(r.to)}`;
  return r.period;
}

/** Resolves a plain period code, or one `packPeriodCode` wrote. */
export function resolvePackPeriod(
  code: string,
  opts: { market: Market; clientInception?: Date; from?: Date; to?: Date },
): ResolvedPeriod {
  const [base, stamp] = code.split('@');
  if (!stamp) return resolvePeriod(base, opts);
  const [first, second] = stamp.split('..').map(parsePackDate);
  return second
    ? resolvePeriod(base, { ...opts, from: first, to: second })
    : resolvePeriod(base, { ...opts, asOf: first });
}

/**
 * The window a stored pack's commentary describes. Read from the row's own
 * dates, so the PDF of an approved pack prints the figures it was approved on
 * and not the same code resolved again today.
 */
export function storedPackPeriod(pack: {
  periodCode: string;
  periodStart: Date;
  periodEnd: Date;
  market: string;
}): ResolvedPeriod {
  const { periodStart: from, periodEnd: to } = pack;
  const resolved = resolvePeriod(pack.periodCode.split('@')[0], {
    market: pack.market as Market,
    asOf: to,
    from,
    to,
    clientInception: from,
  });
  return { ...resolved, from, to };
}
