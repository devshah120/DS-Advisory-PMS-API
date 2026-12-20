/**
 * The firm's sector vocabulary — the closed list a human may classify into.
 *
 * These are the eleven GICS-style sectors Yahoo already returns for the names
 * it does cover, spelled exactly as Yahoo spells them. That matching matters:
 * a manually-classified holding and an auto-classified one must land in the
 * SAME pie slice, and "Financial Services" typed by hand next to "Financial
 * Services" from Yahoo would otherwise split one sector into two wedges that
 * look like different things.
 *
 * MISCELLANEOUS is the deliberate escape hatch, and it is the last entry rather
 * than an omission. A book will always contain something that genuinely does
 * not fit — an SME listing, a demerged entity, a holding company of unrelated
 * businesses — and forcing that into an ill-fitting real sector corrupts the
 * allocation it lands in. Choosing "Miscellaneous" is a decision on the record;
 * "Unclassified" is the absence of one, and the difference is the whole point
 * of this list.
 */
export const SECTORS = [
  'Basic Materials',
  'Communication Services',
  'Consumer Cyclical',
  'Consumer Defensive',
  'Energy',
  'Financial Services',
  'Healthcare',
  'Industrials',
  'Real Estate',
  'Technology',
  'Utilities',
  // Fund categories. A gold ETF has no GICS sector, and filing it under
  // Miscellaneous hid a deliberate allocation behind a catch-all. The
  // classifier (services/sectorClassifierService.ts) assigns these; a human can
  // also pick them.
  'Precious Metals',
  // Bond, treasury and liquid ETFs. Was 'Fixed Income & Cash' until the
  // security-master spec (2026-12-20); the old spelling still reads as this
  // through LEGACY_SECTORS, so a row the backfill has not reached groups right.
  'Fixed Income / Debt',
  'Broad Market ETFs',
  // Securities with no listed ticker, set by hand in the Edit Security dialog
  // or by the OpenFIGI resolver (services/openFigiService.ts).
  'Bank CD / Bond',
  '401(k) Index Trust',
  'Delisted / Written Off',
  'Miscellaneous',
] as const;

/** Retired spellings, read as their replacement so old rows land in the right wedge. */
const LEGACY_SECTORS: Record<string, Sector> = {
  'fixed income & cash': 'Fixed Income / Debt',
};

/** The deliberate escape hatch, spelled once. */
export const MISCELLANEOUS: Sector = 'Miscellaneous';

export type Sector = (typeof SECTORS)[number];

/**
 * The placeholders that mean "nobody has decided yet".
 *
 * Written by the ingest paths when a provider returns nothing — see
 * HoldingsService.create and the reconstruction replay. Distinguishing these
 * from a real sector is what lets the UI single them out for review instead of
 * charting them as though they were an answer.
 */
const UNSET = new Set(['', 'unclassified', 'uncategorized', 'unknown', 'n/a', 'none', '-']);

/** True when `sector` is a placeholder rather than a classification. */
export function isUnclassified(sector: string | null | undefined): boolean {
  return UNSET.has((sector ?? '').trim().toLowerCase());
}

/**
 * The label the UI shows for an unclassified position.
 *
 * Deliberately NOT 'Miscellaneous': a position nobody has looked at and a
 * position someone decided is miscellaneous are different states, and collapsing
 * them would hide the queue of work this feature exists to clear.
 */
export const UNCLASSIFIED_LABEL = 'Unclassified';

/**
 * Case-insensitive match onto the canonical spelling, so 'healthcare' or
 * 'HEALTHCARE' from a provider or a hand-typed import both normalise onto
 * 'Healthcare' rather than opening a third wedge in the pie.
 *
 * Returns null for anything not in the vocabulary, including the placeholders —
 * callers decide whether that is a validation error or a fallback.
 */
export function normalizeSector(raw: string | null | undefined): Sector | null {
  const value = (raw ?? '').trim();
  if (!value || isUnclassified(value)) return null;
  const key = value.toLowerCase();
  return SECTORS.find((s) => s.toLowerCase() === key) ?? LEGACY_SECTORS[key] ?? null;
}

/** Longest custom sector a person may type; anything longer is a note, not a category. */
const MAX_CUSTOM_SECTOR = 40;

/**
 * A sector typed by hand in the Edit Security dialog's "Custom…" option.
 *
 * The closed list above stays the default, but a security with no ticker (a
 * 401(k) trust, a bank CD) can need a category the list lacks. To keep the
 * reason the list exists — no second wedge for the same thing spelled
 * differently — a typed value snaps onto the vocabulary, then onto any custom
 * sector already in use (`inUse`), case-insensitively, before it is accepted
 * as new. Returns null for a placeholder or an over-long value.
 */
export function normalizeCustomSector(raw: string | null | undefined, inUse: readonly string[] = []): string | null {
  const value = (raw ?? '').trim().replace(/\s+/g, ' ');
  if (!value || isUnclassified(value) || value.length > MAX_CUSTOM_SECTOR) return null;
  const known = normalizeSector(value);
  if (known) return known;
  return inUse.find((s) => s.trim().toLowerCase() === value.toLowerCase())?.trim() ?? value;
}
