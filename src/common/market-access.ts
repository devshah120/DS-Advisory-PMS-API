import { Market } from '@prisma/client';

export const ALL_BOOKS: Market[] = [Market.INDIA, Market.US];

/**
 * The books a login may work in, from its stored `markets`. Empty (or absent,
 * on a document written before the field existed) means every book.
 */
export function allowedBooks(markets: readonly string[] | null | undefined): Market[] {
  const set = new Set((markets ?? []).filter((m): m is Market => m === Market.INDIA || m === Market.US));
  return set.size ? ALL_BOOKS.filter((m) => set.has(m)) : [...ALL_BOOKS];
}

/** What to store: a choice of every book is saved as "unrestricted" (empty). */
export function storedBooks(choice: readonly string[] | null | undefined): Market[] {
  const allowed = allowedBooks(choice);
  return allowed.length === ALL_BOOKS.length ? [] : allowed;
}

/** The token claim: the restricted list, or undefined when every book is open. */
export function booksClaim(markets: readonly string[] | null | undefined): Market[] | undefined {
  const stored = storedBooks(markets);
  return stored.length ? stored : undefined;
}

export const BOOK_LABEL: Record<Market, string> = { INDIA: 'India', US: 'US' };
