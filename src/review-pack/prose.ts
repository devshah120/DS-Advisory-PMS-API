/** Small wording rules shared by everything the review pack writes. */

/** "A", "A and B", "A, B, and C". */
export function joinList(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? '';
  if (items.length === 2) return `${items[0]} and ${items[1]}`;
  return `${items.slice(0, -1).join(', ')}, and ${items[items.length - 1]}`;
}

/**
 * Names in a sentence, each once: "A, B, and 9 other holdings" when there are
 * more than `max`. Never "1 other holding": that one is named instead.
 */
export function joinNames(names: readonly string[], max = 5): string {
  const unique = [...new Set(names.filter(Boolean))];
  if (unique.length <= max + 1) return joinList(unique);
  return joinList([...unique.slice(0, max), `${unique.length - max} other holdings`]);
}

/** An index as a sentence names it: "the S&P 500". */
export function theIndex(name: string): string {
  return /^the\s/i.test(name) ? name : `the ${name}`;
}

/** A fraction as "2.3%", one decimal. A figure that prints as zero has no sign. */
export function prosePct(fraction: number, decimals = 1): string {
  const shown = roundTo(fraction * 100, decimals);
  return `${shown.toFixed(decimals)}%`;
}

/** Rounds half away from zero, and never returns -0. */
export function roundTo(n: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = (Math.sign(n) * Math.round(Math.abs(n) * factor + 1e-9)) / factor;
  return rounded === 0 ? 0 : rounded;
}
