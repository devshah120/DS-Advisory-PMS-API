import { MacroCommentaryNote } from '@prisma/client';
import { MacroCommentaryService, MacroScope, overlapOf } from './macro-commentary.service';
import { MacroSnapshotService } from './macro-snapshot.service';
import { MacroSnapshot, macroText, parseMacroEdit } from './macro.types';
import { PrismaService } from '../../common/prisma/prisma.service';
import { NewsService } from '../../news/news.service';
import { resolvePackPeriod } from '../pack-period';
import { Actor } from '../../common/ownership-scope';

const ACTOR: Actor = { id: 'pm1', role: 'PORTFOLIO_MANAGER' };
const NOW = new Date('2026-12-25T00:00:00.000Z');

/** Just enough of the collection to answer the queries the service makes. */
function notesTable(rows: any[] = []) {
  const matches = (row: any, where: any) =>
    Object.entries(where).every(([key, want]: [string, any]) => {
      const have = row[key];
      if (want instanceof Date) return +have === +want;
      if (want && typeof want === 'object') {
        return (
          (!want.in || want.in.includes(have)) && (!want.lt || have < want.lt) && (!want.gt || have > want.gt)
        );
      }
      return have === want;
    });
  return {
    rows,
    findMany: jest.fn(async ({ where }: any) => rows.filter((r) => matches(r, where))),
    findFirst: jest.fn(async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: `n${rows.length + 1}`, updatedAt: new Date(), ...data };
      rows.push(row);
      return row as MacroCommentaryNote;
    }),
    update: jest.fn(async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id), data)),
  };
}

const measured = (from: Date, to: Date): MacroSnapshot => {
  const span = { startDate: from.toISOString().slice(0, 10), endDate: to.toISOString().slice(0, 10), source: 'test' };
  return {
    from: span.startDate,
    to: span.endDate,
    moves: [
      { code: 'BENCHMARK', label: 'S&P 500', start: 7_000, end: 7_140, unit: 'level', ...span },
      { code: 'US10Y', label: 'US 10-year Treasury yield', start: 5.29, end: 5.03, unit: 'percent', ...span },
      { code: 'WTI', label: 'WTI crude oil', start: 92.87, end: 80.93, unit: 'level', ...span },
      { code: 'GOLD', label: 'Gold', start: 4_202, end: 3_647, unit: 'level', ...span },
    ],
    missing: ['Federal funds rate'],
  };
};

function build(rows: any[] = []) {
  const table = notesTable(rows);
  const service = new MacroCommentaryService(
    { macroCommentaryNote: table } as unknown as PrismaService,
    { snapshot: jest.fn(async (_m: string, from: Date, to: Date) => measured(from, to)) } as unknown as MacroSnapshotService,
    { macroHeadlines: jest.fn().mockResolvedValue([]) } as unknown as NewsService,
  );
  return { service, table };
}

const scope = (code: string, over: Partial<MacroScope> = {}, range: { from?: string; to?: string } = {}): MacroScope => ({
  market: 'US',
  ownerId: 'pm1',
  period: resolvePackPeriod(code, {
    market: 'US',
    from: range.from ? new Date(range.from) : undefined,
    to: range.to ? new Date(range.to) : undefined,
  }),
  ...over,
});

const EDIT = parseMacroEdit({
  format: 'bullets',
  highlights: [{ title: 'Rates & Monetary Policy', body: 'The Federal Reserve cut twice.', sentiment: 'positive' }],
});

beforeAll(() => jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] }));
afterAll(() => jest.useRealTimers());

describe('MacroCommentaryService', () => {
  it.each([
    ['a standard quarter', 'Q3-CY26', {}],
    ['a running quarter', 'QTD', {}],
    ['a custom range inside a quarter', 'CUSTOM', { from: '2026-08-05', to: '2026-09-15' }],
  ])('drafts three or four points for %s, over its exact dates', async (_name, code, range) => {
    const { service } = build();
    const s = scope(code, {}, range);
    const macro = await service.forPack(s);
    expect(macro.highlights.length).toBeGreaterThanOrEqual(3);
    expect(macro.highlights.length).toBeLessThanOrEqual(4);
    expect(macro).toMatchObject({
      format: 'bullets',
      source: 'auto_drafted',
      from: s.period.from.toISOString().slice(0, 10),
      to: s.period.to.toISOString().slice(0, 10),
    });
  });

  it('uses a saved note for every other client of the period', async () => {
    const { service } = build();
    await service.save(scope('Q3-CY26'), EDIT, ACTOR);
    expect(await service.forPack(scope('Q3-CY26'))).toMatchObject({ highlights: EDIT.highlights, source: 'curated' });
    expect((await service.preview(scope('Q3-CY26'), ACTOR)).note).toMatchObject({ exact: true, periodLabel: 'Q3 CY26' });
  });

  it('saves over the note already there instead of adding a second', async () => {
    const { service, table } = build();
    await service.save(scope('Q3-CY26'), EDIT, ACTOR);
    await service.save(scope('Q3-CY26'), { ...EDIT, format: 'paragraph' }, ACTOR);
    expect(table.rows).toHaveLength(1);
    expect(table.rows[0].summaryFormat).toBe('paragraph');
  });

  it('keeps notes inside one manager\'s book, and one market', async () => {
    const { service } = build();
    await service.save(scope('Q3-CY26'), EDIT, ACTOR);
    expect((await service.forPack(scope('Q3-CY26', { ownerId: 'pm2' }))).source).toBe('auto_drafted');
    expect((await service.forPack(scope('Q3-CY26', { market: 'INDIA' }))).source).toBe('auto_drafted');
  });

  it('offers a note from an overlapping period to the advisor, but never prints it unseen', async () => {
    const { service } = build();
    await service.save(scope('Q3-CY26'), EDIT, ACTOR);
    const most = scope('CUSTOM', {}, { from: '2026-07-15', to: '2026-09-30' });

    const preview = await service.preview(most, ACTOR);
    expect(preview.highlights).toEqual(EDIT.highlights);
    expect(preview.note).toMatchObject({ exact: false, from: '2026-06-30', to: '2026-09-30' });
    // With this period's own draft beside it, to use instead.
    expect(preview.draft.length).toBeGreaterThanOrEqual(3);
    expect((await service.forPack(most)).source).toBe('auto_drafted');
  });

  it('does not offer a note that covers little of the period', async () => {
    const { service } = build();
    await service.save(scope('Q3-CY26'), EDIT, ACTOR);
    const week = scope('CUSTOM', {}, { from: '2026-09-23', to: '2026-09-30' });
    expect((await service.preview(week, ACTOR)).note).toBeNull();
  });

  it('knows a draft left untouched from one an advisor changed', async () => {
    const { service } = build();
    const s = scope('Q3-CY26');
    const draft = await service.forPack(s);
    expect((await service.edited(s, { format: 'bullets', highlights: draft.highlights })).source).toBe('auto_drafted');
    expect((await service.edited(s, EDIT)).source).toBe('curated');
  });

  it('refuses to save an empty note', async () => {
    const { service } = build();
    await expect(service.save(scope('Q3-CY26'), { format: 'bullets', highlights: [] }, ACTOR)).rejects.toThrow(/at least one/);
  });
});

describe('overlapOf', () => {
  const span = (from: string, to: string) => ({ from: new Date(from), to: new Date(to) });
  it('is measured against the longer period', () => {
    expect(overlapOf(span('2026-07-01', '2026-09-29'), span('2026-07-01', '2026-09-29'))).toBe(1);
    expect(overlapOf(span('2026-07-01', '2026-07-11'), span('2026-07-01', '2026-10-09'))).toBeCloseTo(0.1, 5);
    expect(overlapOf(span('2026-01-01', '2026-02-01'), span('2026-07-01', '2026-10-09'))).toBe(0);
  });
});

describe('parseMacroEdit', () => {
  it('drops blank points, trims, and defaults the sentiment', () => {
    expect(
      parseMacroEdit({ highlights: [{ title: ' Rates: ', body: ' Up.\n ' }, { title: 'Empty', body: ' ' }, null] }),
    ).toEqual({ format: 'bullets', highlights: [{ title: 'Rates', body: 'Up.', sentiment: 'neutral' }] });
  });

  it('refuses text too long for the page, and anything that is not a list', () => {
    expect(() => parseMacroEdit({ highlights: [{ body: 'x'.repeat(701) }] })).toThrow(/700/);
    expect(() => parseMacroEdit({ highlights: Array(7).fill({ body: 'x' }) })).toThrow(/at most 6/);
    expect(() => parseMacroEdit({})).toThrow(/list/);
  });

  it('reads as text in either format', () => {
    expect(macroText(EDIT)).toBe('Rates & Monetary Policy: The Federal Reserve cut twice.');
    expect(macroText({ ...EDIT, format: 'paragraph' })).toBe('The Federal Reserve cut twice.');
  });
});
