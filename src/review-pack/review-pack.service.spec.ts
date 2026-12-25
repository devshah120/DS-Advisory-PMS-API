import { ReviewPackService } from './review-pack.service';
import { PrismaService } from '../common/prisma/prisma.service';
import { ReviewPackAnalysisService } from './review-pack-analysis.service';
import { CommentaryProviderFactory } from './ai/commentary-provider.factory';
import { TemplateCommentaryProvider } from './ai/template-commentary.provider';
import { Actor } from '../common/ownership-scope';
import { commentaryInput, portfolioAnalysis } from './fixtures';
import { MacroCommentaryService } from './macro/macro-commentary.service';
import { PackMacro } from './macro/macro.types';
import { PROMPT_VERSION } from './ai/gemini-commentary.provider';

const SUPER_ADMIN: Actor = { id: 'u_super', role: 'SUPER_ADMIN' };

const DRAFT: PackMacro = {
  format: 'bullets',
  highlights: [{ title: 'Equity Markets', body: 'The Nifty 50 index gained 2.0%.', sentiment: 'positive' }],
  from: '2026-06-30',
  to: '2026-09-30',
  source: 'auto_drafted',
};

const EDIT = {
  format: 'bullets',
  highlights: [{ title: 'Rates & Monetary Policy', body: 'The RBI held the repo rate.', sentiment: 'neutral' }],
};

function build(opts: { primaryProviderName?: string; primaryThrows?: boolean; primaryOutput?: any }) {
  const prisma = {
    reviewPack: {
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async ({ data }: any) => ({ id: 'rp1', ...data })),
      update: jest.fn(async ({ data }: any) => ({ id: 'rp1', ...data })),
    },
    reviewPackVersion: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockResolvedValue({}),
    },
    client: {
      findUnique: jest.fn().mockResolvedValue({
        id: 'c1',
        ownerId: null,
        market: 'INDIA',
        inceptionDate: new Date('2026-01-01T00:00:00.000Z'),
      }),
    },
    transaction: { findMany: jest.fn().mockResolvedValue([]) },
    holding: { findMany: jest.fn().mockResolvedValue([]) },
    portfolioBaseline: { findMany: jest.fn().mockResolvedValue([]) },
    family: {
      findUnique: jest.fn(),
    },
  } as unknown as PrismaService;

  const analysis = {
    analyse: jest.fn().mockResolvedValue(portfolioAnalysis()),
    buildCommentaryInput: jest.fn().mockReturnValue(
      commentaryInput({ concentration: { ...commentaryInput().concentration, numberOfHoldings: 5 }, numberOfHoldings: 5, numberOfSectors: 3 }),
    ),
  } as unknown as ReviewPackAnalysisService;

  const template = new TemplateCommentaryProvider();

  const primary = {
    name: opts.primaryProviderName ?? 'gemini',
    model: 'gemini-2.0-flash',
    generateCommentary: jest.fn(async () => {
      if (opts.primaryThrows) throw new Error('Gemini unavailable');
      return opts.primaryOutput;
    }),
    generateTitle: jest.fn(),
    regenerateCommentary: jest.fn(),
  };

  const providers = {
    getPrimary: jest.fn().mockReturnValue(primary),
    getFallback: jest.fn().mockReturnValue(template),
  } as unknown as CommentaryProviderFactory;

  const macros = {
    forPack: jest.fn().mockResolvedValue(DRAFT),
    edited: jest.fn(async (_scope: unknown, edit: object) => ({ ...edit, from: DRAFT.from, to: DRAFT.to, source: 'curated' })),
    preview: jest.fn().mockResolvedValue({ highlights: [] }),
    save: jest.fn().mockResolvedValue({}),
  };

  const service = new ReviewPackService(prisma, analysis, providers, macros as unknown as MacroCommentaryService);
  return { service, prisma, primary, template, macros };
}

describe('ReviewPackService', () => {
  // Test 6: Gemini unavailable/throws → template fallback still produces a savable pack.
  it('falls back to the template provider when the primary AI call throws', async () => {
    const { service, prisma } = build({ primaryThrows: true });

    const pack = await service.generate('client', 'c1', 'Q2-FY27', SUPER_ADMIN);

    expect(pack).toBeDefined();
    expect((prisma.reviewPack.create as jest.Mock)).toHaveBeenCalled();
    const createCall = (prisma.reviewPack.create as jest.Mock).mock.calls[0][0];
    expect(createCall.data.aiProvider).toBe('template');
    expect(createCall.data.status).toBe('GENERATED');
  });

  // Test 9 (integration angle): a fact-check failure also falls back to template.
  it('falls back to the template provider when the AI output fails fact validation', async () => {
    const { service, prisma } = build({
      primaryThrows: false,
      primaryOutput: {
        portfolio_commentary: 'The portfolio surged an incredible 999.9% this quarter.',
        positioning_commentary: 'Deployable cash stood at approximately 15.7% of portfolio value.',
        headline: 'Test',
        key_points: [],
      },
    });

    await service.generate('client', 'c1', 'Q2-FY27', SUPER_ADMIN);

    const createCall = (prisma.reviewPack.create as jest.Mock).mock.calls[0][0];
    expect(createCall.data.aiProvider).toBe('template');
  });

  it('uses the primary provider when it succeeds and passes fact validation', async () => {
    const { service, prisma } = build({
      primaryThrows: false,
      primaryOutput: {
        portfolio_commentary: 'The portfolio returned 8.4% during the quarter.',
        positioning_commentary: 'Deployable cash stood at approximately 15.7% of portfolio value.',
        headline: 'Test',
        key_points: [],
      },
    });

    await service.generate('client', 'c1', 'Q2-FY27', SUPER_ADMIN);

    const createCall = (prisma.reviewPack.create as jest.Mock).mock.calls[0][0];
    expect(createCall.data.aiProvider).toBe('gemini');
  });

  it('reuses an existing GENERATED pack for the same subject+period without regenerating', async () => {
    const { service, prisma, primary } = build({ primaryThrows: false, primaryOutput: {} });
    (prisma.reviewPack.findUnique as jest.Mock).mockResolvedValue({
      id: 'rp1',
      status: 'GENERATED',
      subjectType: 'CLIENT',
      subjectId: 'c1',
      periodCode: 'Q2-FY27',
    });

    const pack = await service.generate('client', 'c1', 'Q2-FY27', SUPER_ADMIN, false);

    expect(pack.id).toBe('rp1');
    expect(primary.generateCommentary).not.toHaveBeenCalled();
  });

  it('files a custom range under its own dates, so two ranges are two packs', async () => {
    const { service, prisma } = build({ primaryThrows: true });
    const range = { from: '2026-07-01', to: '2026-09-15' };
    await service.generate('client', 'c1', 'CUSTOM', SUPER_ADMIN, false, range);

    const { data } = (prisma.reviewPack.create as jest.Mock).mock.calls[0][0];
    expect(data.periodCode).toBe('CUSTOM@2026-07-01..2026-09-15');
    expect(data.periodStart).toEqual(new Date('2026-07-01T00:00:00.000Z'));
    expect(data.periodEnd).toEqual(new Date('2026-09-15T00:00:00.000Z'));
  });

  it('refuses a custom pack with no start date or an unreadable one', async () => {
    const { service } = build({ primaryThrows: true });
    await expect(service.generate('client', 'c1', 'CUSTOM', SUPER_ADMIN)).rejects.toThrow(/needs/);
    await expect(
      service.generate('client', 'c1', 'CUSTOM', SUPER_ADMIN, false, { from: '15/09/2026' }),
    ).rejects.toThrow(/Invalid date/);
  });

  it('regenerates (bypassing the cache) when regenerate=true', async () => {
    const { service, prisma, primary } = build({
      primaryThrows: false,
      primaryOutput: {
        portfolio_commentary: 'The portfolio returned 8.4% during the quarter.',
        positioning_commentary: 'Deployable cash stood at approximately 15.7% of portfolio value.',
        headline: 'Test',
        key_points: [],
      },
    });
    (prisma.reviewPack.findUnique as jest.Mock).mockResolvedValue({
      id: 'rp1',
      status: 'GENERATED',
      subjectType: 'CLIENT',
      subjectId: 'c1',
      periodCode: 'Q2-FY27',
    });

    await service.generate('client', 'c1', 'Q2-FY27', SUPER_ADMIN, true);

    expect(primary.generateCommentary).toHaveBeenCalled();
    expect(prisma.reviewPack.update).toHaveBeenCalled();
  });

  describe('market section', () => {
    const stored = (over: object = {}): Record<string, unknown> => ({
      id: 'rp1',
      status: 'GENERATED',
      subjectType: 'CLIENT',
      subjectId: 'c1',
      market: 'INDIA',
      periodCode: 'Q2-FY27',
      periodStart: new Date('2026-06-30'),
      periodEnd: new Date('2026-09-30'),
      ownerId: null,
      keyPoints: [],
      promptVersion: PROMPT_VERSION,
      macroCommentary: 'Equity Markets: The Nifty 50 index gained 2.0%.',
      macro: DRAFT,
      ...over,
    });
    const setup = (pack?: object) => {
      const built = build({ primaryThrows: true });
      if (pack) (built.prisma.reviewPack.findUnique as jest.Mock).mockResolvedValue(pack);
      const written = (method: 'create' | 'update') => (built.prisma.reviewPack[method] as jest.Mock).mock.calls[0][0].data;
      return { ...built, written };
    };

    it('uses the period\'s note or draft, and keeps it as points and as text', async () => {
      const { service, written, macros } = setup();
      await service.generate('client', 'c1', 'Q2-FY27', SUPER_ADMIN);
      expect(written('create').macro).toEqual(DRAFT);
      expect(written('create').macroCommentary).toBe('Equity Markets: The Nifty 50 index gained 2.0%.');
      expect(macros.edited).not.toHaveBeenCalled();
    });

    it('prints what the advisor typed when they typed something', async () => {
      const { service, written, macros } = setup();
      await service.generate('client', 'c1', 'Q2-FY27', SUPER_ADMIN, false, {}, EDIT);
      expect(written('create').macro).toMatchObject({ highlights: EDIT.highlights, source: 'curated' });
      expect(macros.forPack).not.toHaveBeenCalled();
    });

    it('asks for the calendar period, not the client\'s shorter one', async () => {
      const { service, prisma, macros } = setup();
      (prisma.client.findUnique as jest.Mock).mockResolvedValue({
        id: 'c1',
        ownerId: 'pm1',
        market: 'INDIA',
        inceptionDate: new Date('2026-08-10T00:00:00.000Z'),
      });
      (prisma.portfolioBaseline.findMany as jest.Mock).mockResolvedValue([]);
      await service.generate('client', 'c1', 'Q2-FY27', SUPER_ADMIN);
      const scope = macros.forPack.mock.calls[0][0];
      expect(scope).toMatchObject({ market: 'INDIA', ownerId: 'pm1' });
      expect(scope.period.from.toISOString().slice(0, 10)).toBe('2026-06-30');
    });

    it('changes only the market section when only that is edited', async () => {
      const { service, written } = setup(stored({ portfolioCommentary: 'P', positioningCommentary: 'S' }));
      await service.editCommentary('rp1', SUPER_ADMIN, { macro: EDIT });
      expect(written('update')).toMatchObject({
        portfolioCommentary: 'P',
        positioningCommentary: 'S',
        macroCommentary: 'Rates & Monetary Policy: The RBI held the repo rate.',
        status: 'EDITED',
      });
    });

    it('prints plain text typed over the points, and leaves the points alone when it is unchanged', async () => {
      const typed = setup(stored());
      await typed.service.editCommentary('rp1', SUPER_ADMIN, { macroCommentary: 'My own words.' });
      expect(typed.written('update').macro).toMatchObject({ format: 'paragraph', highlights: [{ body: 'My own words.' }] });

      const same = setup(stored());
      await same.service.editCommentary('rp1', SUPER_ADMIN, { macroCommentary: String(stored().macroCommentary) });
      expect(same.written('update')).not.toHaveProperty('macro');
    });

    it('keeps an advisor\'s section through a regenerate, but redraws one nobody touched', async () => {
      const curated = setup(stored({ macro: { ...DRAFT, ...EDIT, source: 'curated' } }));
      await curated.service.regenerate('rp1', SUPER_ADMIN);
      expect(curated.written('update').macro).toMatchObject({ highlights: EDIT.highlights });

      const drafted = setup(stored());
      await drafted.service.regenerate('rp1', SUPER_ADMIN);
      expect(drafted.macros.forPack).toHaveBeenCalled();
    });

    it('refuses to preview or save for another manager\'s client', async () => {
      const { service, prisma, macros } = setup();
      (prisma.client.findUnique as jest.Mock).mockResolvedValue({ id: 'c1', ownerId: 'pm1', market: 'INDIA' });
      const other: Actor = { id: 'pm2', role: 'PORTFOLIO_MANAGER' };
      const selection = { subjectType: 'client' as const, subjectId: 'c1', periodCode: 'Q2-FY27' };
      await expect(service.macroPreview(selection, other)).rejects.toThrow(/not found/i);
      await expect(service.saveMacro(selection, EDIT, other)).rejects.toThrow(/not found/i);
      expect(macros.save).not.toHaveBeenCalled();
    });

    it('marks a pack from before this version as outdated, and says dragger in its key points', async () => {
      const { service } = setup(stored({ promptVersion: 'review-pack-v1', keyPoints: ['Top detractor: Caterpillar.'] }));
      expect(await service.get('rp1', SUPER_ADMIN)).toMatchObject({ outdated: true, keyPoints: ['Top dragger: Caterpillar.'] });
      expect((await setup(stored()).service.get('rp1', SUPER_ADMIN)).outdated).toBe(false);
    });
  });
});
