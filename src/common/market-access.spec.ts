import { allowedBooks, booksClaim, storedBooks } from './market-access';
import { canAccessClient, clientWhere, relatedClientWhere } from './ownership-scope';

describe('manager books', () => {
  it('reads an empty or missing list as every book', () => {
    expect(allowedBooks([])).toEqual(['INDIA', 'US']);
    expect(allowedBooks(undefined)).toEqual(['INDIA', 'US']);
    expect(allowedBooks(['US'])).toEqual(['US']);
  });

  it('stores a choice of both books as unrestricted, and puts no claim in the token', () => {
    expect(storedBooks(['US', 'INDIA'])).toEqual([]);
    expect(storedBooks(['INDIA'])).toEqual(['INDIA']);
    expect(booksClaim([])).toBeUndefined();
    expect(booksClaim(['INDIA'])).toEqual(['INDIA']);
  });

  it("narrows a limited manager's client queries under AND, so a spread market cannot widen it", () => {
    const actor = { id: 'pm', role: 'PORTFOLIO_MANAGER', markets: ['INDIA'] };
    const where = { ...clientWhere(actor), market: 'US' };
    expect(where).toEqual({ ownerId: 'pm', AND: [{ market: { in: ['INDIA'] } }], market: 'US' });
    expect(relatedClientWhere(actor)).toEqual({ client: { ownerId: 'pm', AND: [{ market: { in: ['INDIA'] } }] } });
  });

  it('leaves an unrestricted manager and a Super Admin as they were', () => {
    expect(clientWhere({ id: 'pm', role: 'PORTFOLIO_MANAGER', markets: null })).toEqual({ ownerId: 'pm' });
    expect(clientWhere({ id: 'a', role: 'SUPER_ADMIN', markets: ['INDIA'] })).toEqual({});
  });

  it('refuses a client in another book when its market is known', () => {
    const actor = { id: 'pm', role: 'PORTFOLIO_MANAGER', markets: ['INDIA'] };
    expect(canAccessClient(actor, { id: 'c', ownerId: 'pm', market: 'US' })).toBe(false);
    expect(canAccessClient(actor, { id: 'c', ownerId: 'pm', market: 'INDIA' })).toBe(true);
    expect(canAccessClient(actor, { id: 'c', ownerId: 'pm' })).toBe(true);
  });
});
