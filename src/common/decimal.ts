import { Prisma } from '@prisma/client';

/**
 * Decimal arithmetic for money and share ratios.
 *
 * Prisma's MongoDB connector has no Decimal column, so every figure is stored
 * as a float. The arithmetic between a read and a write still goes through
 * here, so 0.1 × 3 is 0.3 and not 0.30000000000000004, and a chain of steps
 * cannot build up an error. Decimal.js reads a number by its shortest decimal
 * form, which is the figure a person typed or a feed sent.
 */
export type Decimal = Prisma.Decimal;
export const dec = (value: number | string | Prisma.Decimal): Prisma.Decimal => new Prisma.Decimal(value);

/** Back to a number at ten places: finer than any share count or unit cost a broker quotes. */
export function toNumber(value: Prisma.Decimal): number {
  const n = value.toDecimalPlaces(10).toNumber();
  return Object.is(n, -0) ? 0 : n;
}

/** To the cent or paisa, half up, the way a broker credits it. */
export const toMoney = (value: Prisma.Decimal): number => value.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber();

export const sumOf = (values: Iterable<number>): Prisma.Decimal => {
  let total = dec(0);
  for (const v of values) total = total.add(v);
  return total;
};

/** Whether two figures agree within a relative tolerance (0.005 = 0.5%). */
export function agrees(a: number, b: number, tolerance: number): boolean {
  if (a === b) return true;
  const scale = Math.max(Math.abs(a), Math.abs(b));
  return scale > 0 && dec(a).sub(b).abs().div(scale).lte(tolerance);
}
