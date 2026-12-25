import { NewsService } from './news.service';

const FROM = new Date('2026-06-30T00:00:00.000Z');
const TO = new Date('2026-09-30T00:00:00.000Z');

function build(titles: string[]) {
  const titlesBetween = jest.fn().mockResolvedValue(
    titles.map((title) => ({ title, publisher: 'Reuters', publishedAt: new Date('2026-09-01T10:00:00.000Z') })),
  );
  const prisma = {
    holding: { findMany: jest.fn().mockResolvedValue([{ ticker: 'NUE', company: 'Nucor', clientId: 'c1', quantity: 5 }]) },
    watchlist: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const service = new NewsService(prisma as any, { titlesBetween } as any, {} as any, {} as any, {} as any);
  return { service, titlesBetween, prisma };
}

const pick = async (titles: string[]) =>
  (await build(titles).service.macroHeadlines('US', FROM, TO, { id: 'pm1', role: 'PORTFOLIO_MANAGER' })).map((h) => h.title);

describe('NewsService.macroHeadlines', () => {
  it('picks out stories about the economy and passes over company news', async () => {
    const macro = [
      'Fed officials split as the Federal Reserve cuts rates again',
      'Oil prices slide as OPEC+ raises output',
      'New tariffs on steel take effect',
    ];
    const company = ['Nucor beats estimates', 'Analysts rate Nucor a buy', 'Nucor workers fed up with overtime'];
    expect(await pick([...macro, ...company])).toEqual(macro);
  });

  it('lists a syndicated story once, and at most six', async () => {
    expect(await pick(['Inflation cools in August', 'Inflation cools in August!'])).toHaveLength(1);
    expect(await pick(Array.from({ length: 9 }, (_, i) => `Inflation story ${i}`))).toHaveLength(6);
  });

  it('looks only at names the caller tracks, inside the period', async () => {
    const { service, titlesBetween, prisma } = build([]);
    await service.macroHeadlines('US', FROM, TO, { id: 'pm1', role: 'PORTFOLIO_MANAGER' });
    expect(titlesBetween).toHaveBeenCalledWith('US', ['NUE'], FROM, TO);
    expect(JSON.stringify(prisma.holding.findMany.mock.calls[0][0].where)).toContain('pm1');
  });
});
