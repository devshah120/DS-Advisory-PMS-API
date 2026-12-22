/**
 * Which of a household's members a single-book view may count.
 *
 * A household (Family) may hold accounts from BOTH books, so an NRI's US and
 * Indian mandates can roll up into one net worth in the Global Consolidated
 * view, converted at the USD/INR rate. Every OTHER view of a household is a
 * single-book view, in one currency, with no FX conversion: the Holdings
 * drawer, the household Performance sheet, the fee invoice, the review pack,
 * the watchlist. Summing a dollar member into any of those would add dollars
 * to rupees.
 *
 * So a single-book view counts the members in the household's HOME book
 * (Family.market, fixed at creation) and nothing else. A member from the other
 * book still appears on its own as an individual account in its own book, and
 * the whole household (both books) only in the Global view.
 *
 * Every reader of `family.clients` outside the consolidated module goes
 * through this. Select `market` on the members to use it.
 */
export function homeBookMembers<T extends { market?: string | null }>(
  family: { market: string },
  clients: T[],
): T[] {
  return clients.filter((c) => c.market === family.market);
}

/** The members the home-book views leave out, for a "+1 US account in Global view" note. */
export function otherBookMembers<T extends { market?: string | null }>(
  family: { market: string },
  clients: T[],
): T[] {
  return clients.filter((c) => c.market !== family.market);
}
