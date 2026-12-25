import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../common/prisma/prisma.service';
import { ReviewPackAnalysisService } from './review-pack-analysis.service';
import { CommentaryProviderFactory } from './ai/commentary-provider.factory';
import { PROMPT_VERSION } from './ai/gemini-commentary.provider';
import { validateCommentary } from './fact-validator';
import { packPeriodCode, parsePackDate, resolvePackPeriod, storedPackPeriod } from './pack-period';
import { ResolvedPeriod } from '../portfolio-reconstruction/periods';
import { loadSubjectInception } from '../portfolio-reconstruction/account-funding';
import { homeBookMembers } from '../common/family-book';
import { Market, parseMarket } from '../common/market-scope';
import { Actor, assertCanAccessClient, assertOwns } from '../common/ownership-scope';
import { AICommentaryOutput, ReviewSubjectKind } from './review-pack.types';
import { MacroCommentaryService, MacroPreview, MacroScope } from './macro/macro-commentary.service';
import { macroText, PackMacro, parseMacroEdit } from './macro/macro.types';
import { Prisma, ReviewSubjectType as PrismaSubjectType, CommentaryStatus, ReviewPack } from '@prisma/client';

const toPrismaSubjectType = (kind: ReviewSubjectKind): PrismaSubjectType =>
  kind === 'family' ? PrismaSubjectType.FAMILY : PrismaSubjectType.CLIENT;

/** Who and when, as the generate and macro routes receive it. */
export interface PackSelection {
  subjectType: ReviewSubjectKind;
  subjectId: string;
  periodCode: string;
  /** The range, as YYYY-MM-DD, when periodCode is CUSTOM. */
  from?: string;
  to?: string;
}

/** A pack as the API returns it. */
export type PresentedPack = ReviewPack & {
  /** Written by an earlier version, whose figures and wording have since been corrected. */
  outdated: boolean;
};

/** Older packs use the firm's former word for a dragger. */
const present = (pack: ReviewPack): PresentedPack => ({
  ...pack,
  keyPoints: (pack.keyPoints ?? []).map((p) => p.replace(/detractor/g, 'dragger')),
  outdated: pack.promptVersion !== PROMPT_VERSION,
});

const dates = (range: { from?: string; to?: string }) => ({
  from: range.from ? parsePackDate(range.from) : undefined,
  to: range.to ? parsePackDate(range.to) : undefined,
});

/**
 * The period on the calendar, before the subject's own start date narrows it,
 * so every client in the book shares one market note for it. Null for a period
 * that closed before the house's own records begin: only a client with older
 * history can have one, and it is then that client's window.
 */
function calendarPeriod(
  selection: { periodCode: string; from?: string; to?: string },
  market: Market,
): ResolvedPeriod | null {
  try {
    return resolvePackPeriod(selection.periodCode, { market, ...dates(selection) });
  } catch {
    return null;
  }
}

const json = (macro: PackMacro) => macro as unknown as Prisma.InputJsonValue;

/**
 * Orchestrates the Review Pack workflow — spec §66. Every step delegates to a
 * verified engine or a well-scoped helper; this class's own job is sequencing
 * and persistence, never calculation:
 *
 *   1. Resolve subject + market + period (periods.ts, the subject's own record).
 *   2. Analyse the portfolio (ReviewPackAnalysisService — real numbers only).
 *   3. Build the compact CommentaryInput.
 *   4. Ask the configured AI provider; validate its numeric claims; fall back
 *      to the deterministic template on any failure (missing key, API error,
 *      malformed JSON, or a failed fact-check) so generation never fails.
 *   5. Take the Market & Macro section from the advisor's edit, else from the
 *      note or draft for the period (macro/macro-commentary.service.ts).
 *   6. Upsert the ReviewPack row (the [subjectType, subjectId, periodCode]
 *      cache key means a second "Generate" click reuses the row unless the
 *      caller passes regenerate: true) and append a ReviewPackVersion. The
 *      code of a running or custom window carries its dates (pack-period.ts).
 */
@Injectable()
export class ReviewPackService {
  private readonly logger = new Logger(ReviewPackService.name);

  constructor(
    private prisma: PrismaService,
    private analysis: ReviewPackAnalysisService,
    private providers: CommentaryProviderFactory,
    private macros: MacroCommentaryService,
  ) {}

  async generate(
    subjectType: ReviewSubjectKind,
    subjectId: string,
    periodCode: string,
    actor: Actor,
    regenerate = false,
    range: { from?: string; to?: string } = {},
    /** The market section as the advisor left it. Without one, the period's note or draft is used. */
    macroEdit?: unknown,
  ): Promise<PresentedPack> {
    const market = await this.marketFor(subjectType, subjectId, actor);
    const resolved = resolvePackPeriod(periodCode, {
      market,
      clientInception: await this.inceptionFor(subjectType, subjectId),
      ...dates(range),
    });
    const storedCode = packPeriodCode(resolved);

    const existing = await this.prisma.reviewPack.findUnique({
      where: {
        subjectType_subjectId_periodCode: {
          subjectType: toPrismaSubjectType(subjectType),
          subjectId,
          periodCode: storedCode,
        },
      },
    });

    // Cache hit: same subject + period, no explicit regenerate — spec §76-77.
    if (existing && !regenerate && existing.status !== 'FAILED') {
      return present(existing);
    }

    const edit = macroEdit === undefined ? null : parseMacroEdit(macroEdit);
    const ownerId = await this.ownerIdFor(subjectType, subjectId);
    const scope: MacroScope = { market, ownerId, period: calendarPeriod({ periodCode, ...range }, market) ?? resolved };

    const [portfolioAnalysis, macro] = await Promise.all([
      this.analysis.analyse(subjectType, subjectId, resolved, actor),
      edit ? this.macros.edited(scope, edit) : this.macros.forPack(scope),
    ]);
    const commentaryInput = this.analysis.buildCommentaryInput(portfolioAnalysis);

    const { output, providerUsed, modelUsed } = await this.generateWithFallback(commentaryInput);

    const data = {
      subjectType: toPrismaSubjectType(subjectType),
      subjectId,
      market,
      periodCode: storedCode,
      periodStart: resolved.from,
      periodEnd: resolved.to,
      benchmarkCode: portfolioAnalysis.benchmarkName ?? undefined,
      portfolioValue: portfolioAnalysis.portfolioValueEnd,
      portfolioReturn: portfolioAnalysis.portfolioReturnPct ?? undefined,
      benchmarkReturn: portfolioAnalysis.benchmarkReturnPct ?? undefined,
      difference: portfolioAnalysis.differencePct ?? undefined,
      headline: output.headline,
      portfolioCommentary: output.portfolio_commentary,
      macroCommentary: macroText(macro),
      macro: json(macro),
      positioningCommentary: output.positioning_commentary,
      keyPoints: output.key_points,
      dataQuality: portfolioAnalysis.dataQuality,
      warnings: portfolioAnalysis.warnings,
      status: CommentaryStatus.GENERATED,
      aiProvider: providerUsed,
      aiModel: modelUsed,
      promptVersion: PROMPT_VERSION,
      generatedAt: new Date(),
      generatedBy: actor.id,
      ownerId: ownerId ?? undefined,
    };

    const pack = existing
      ? await this.prisma.reviewPack.update({ where: { id: existing.id }, data })
      : await this.prisma.reviewPack.create({ data });

    await this.appendVersion(pack.id, output, macroText(macro), providerUsed, modelUsed);

    return present(pack);
  }

  async get(id: string, actor: Actor): Promise<PresentedPack> {
    return present(await this.load(id, actor));
  }

  /** The market section the dialog opens on for this subject and period. */
  async macroPreview(selection: PackSelection, actor: Actor): Promise<MacroPreview> {
    return this.macros.preview(await this.macroScope(selection, actor), actor);
  }

  /** Files an advisor's market section for every pack of the period in the same book. */
  async saveMacro(selection: PackSelection, macroEdit: unknown, actor: Actor): Promise<MacroPreview> {
    const scope = await this.macroScope(selection, actor);
    await this.macros.save(scope, parseMacroEdit(macroEdit), actor);
    return this.macros.preview(scope, actor);
  }

  async editCommentary(
    id: string,
    actor: Actor,
    edits: {
      portfolioCommentary?: string;
      macroCommentary?: string;
      positioningCommentary?: string;
      macro?: unknown;
    },
  ): Promise<PresentedPack> {
    const pack = await this.load(id, actor);
    const macro = await this.editedMacro(pack, edits);

    const updated = await this.prisma.reviewPack.update({
      where: { id },
      data: {
        portfolioCommentary: edits.portfolioCommentary ?? pack.portfolioCommentary,
        macroCommentary: macro ? macroText(macro) : (edits.macroCommentary ?? pack.macroCommentary),
        ...(macro ? { macro: json(macro) } : {}),
        positioningCommentary: edits.positioningCommentary ?? pack.positioningCommentary,
        status: CommentaryStatus.EDITED,
      },
    });

    await this.appendVersion(
      id,
      {
        portfolio_commentary: updated.portfolioCommentary ?? '',
        positioning_commentary: updated.positioningCommentary ?? '',
        headline: updated.headline ?? '',
        key_points: updated.keyPoints,
      },
      updated.macroCommentary ?? '',
      'user',
      null,
      actor.id,
    );

    return present(updated);
  }

  async approve(id: string, actor: Actor): Promise<PresentedPack> {
    await this.load(id, actor); // ownership check
    const approved = await this.prisma.reviewPack.update({
      where: { id },
      data: { status: CommentaryStatus.APPROVED, approvedAt: new Date(), approvedBy: actor.id },
    });
    return present(approved);
  }

  /** Writes the pack again. A market section somebody edited is kept unless a new one is sent. */
  async regenerate(id: string, actor: Actor, macroEdit?: unknown): Promise<PresentedPack> {
    const pack = await this.load(id, actor);
    const macro = pack.macro as unknown as PackMacro | null;
    return this.generate(
      pack.subjectType === PrismaSubjectType.FAMILY ? 'family' : 'client',
      pack.subjectId,
      pack.periodCode,
      actor,
      true,
      {},
      macroEdit ?? (macro?.source === 'curated' ? macro : undefined),
    );
  }

  // ── internals ─────────────────────────────────────────────────────────

  private async load(id: string, actor: Actor): Promise<ReviewPack> {
    const pack = await this.prisma.reviewPack.findUnique({ where: { id } });
    this.assertAccess(actor, pack);
    if (!pack) throw new NotFoundException('Review pack not found');
    return pack;
  }

  private async macroScope(selection: PackSelection, actor: Actor): Promise<MacroScope> {
    const { subjectType, subjectId } = selection;
    if ((subjectType !== 'client' && subjectType !== 'family') || !subjectId || !selection.periodCode) {
      throw new BadRequestException('Choose a client or a family, and a period.');
    }
    const market = await this.marketFor(subjectType, subjectId, actor);
    const period =
      calendarPeriod(selection, market) ??
      resolvePackPeriod(selection.periodCode, {
        market,
        clientInception: await this.inceptionFor(subjectType, subjectId),
        ...dates(selection),
      });
    return { market, ownerId: await this.ownerIdFor(subjectType, subjectId), period };
  }

  /** The market section after an edit, or null when the edit does not touch it. */
  private async editedMacro(
    pack: ReviewPack,
    edits: { macroCommentary?: string; macro?: unknown },
  ): Promise<PackMacro | null> {
    const current = pack.macro as unknown as PackMacro | null;
    if (edits.macro !== undefined) {
      const edit = parseMacroEdit(edits.macro);
      const period = calendarPeriod(pack, pack.market) ?? storedPackPeriod(pack);
      return this.macros.edited({ market: pack.market, ownerId: pack.ownerId, period }, edit);
    }
    // Plain text typed over structured points: the text is what was approved, so it is what prints.
    if (current && edits.macroCommentary !== undefined && edits.macroCommentary !== macroText(current)) {
      const body = edits.macroCommentary.trim();
      return {
        ...current,
        format: 'paragraph',
        highlights: body ? [{ title: '', body, sentiment: 'neutral' }] : [],
        source: 'curated',
      };
    }
    return null;
  }

  private async generateWithFallback(
    input: ReturnType<ReviewPackAnalysisService['buildCommentaryInput']>,
  ): Promise<{ output: AICommentaryOutput; providerUsed: string; modelUsed: string | null }> {
    const primary = this.providers.getPrimary();

    if (primary.name !== 'template') {
      try {
        const output = await primary.generateCommentary(input);
        const check = validateCommentary(output, input);
        if (check.ok) {
          return { output, providerUsed: primary.name, modelUsed: primary.model };
        }
        this.logger.warn(`Fact validation failed for ${primary.name}: ${check.issues.join('; ')}`);
      } catch (error) {
        this.logger.warn(`${primary.name} commentary generation failed: ${(error as Error).message}`);
      }
    }

    const fallback = this.providers.getFallback();
    const output = await fallback.generateCommentary(input);
    return { output, providerUsed: fallback.name, modelUsed: fallback.model };
  }

  private async appendVersion(
    reviewPackId: string,
    output: AICommentaryOutput,
    macroCommentary: string,
    provider: string,
    model: string | null,
    generatedBy?: string,
  ): Promise<void> {
    const last = await this.prisma.reviewPackVersion.findFirst({
      where: { reviewPackId },
      orderBy: { versionNumber: 'desc' },
    });

    await this.prisma.reviewPackVersion.create({
      data: {
        reviewPackId,
        versionNumber: (last?.versionNumber ?? 0) + 1,
        portfolioCommentary: output.portfolio_commentary,
        macroCommentary,
        positioningCommentary: output.positioning_commentary,
        headline: output.headline,
        keyPoints: output.key_points,
        generatedBy: generatedBy ?? provider,
        provider,
        model: model ?? undefined,
      },
    });
  }

  private async marketFor(subjectType: ReviewSubjectKind, subjectId: string, actor: Actor): Promise<Market> {
    if (subjectType === 'family') {
      const family = await this.prisma.family.findUnique({
        where: { id: subjectId },
        select: { id: true, ownerId: true, market: true },
      });
      assertOwns(actor, family, 'Family');
      if (!family) throw new NotFoundException('Family not found');
      return parseMarket(family.market);
    }

    const client = await this.prisma.client.findUnique({
      where: { id: subjectId },
      select: { id: true, ownerId: true, market: true },
    });
    assertCanAccessClient(actor, client, 'Client');
    if (!client) throw new NotFoundException('Client not found');
    return parseMarket(client.market);
  }

  /** Where the subject's history opens, as on its Performance sheet. Access is already checked. */
  private async inceptionFor(subjectType: ReviewSubjectKind, subjectId: string): Promise<Date | undefined> {
    const accounts =
      subjectType === 'family'
        ? await this.prisma.family
            .findUnique({
              where: { id: subjectId },
              select: { market: true, clients: { select: { id: true, market: true, inceptionDate: true } } },
            })
            .then((f) => (f ? homeBookMembers(f, f.clients) : []))
        : await this.prisma.client
            .findUnique({ where: { id: subjectId }, select: { id: true, inceptionDate: true } })
            .then((c) => (c ? [c] : []));
    return (await loadSubjectInception(this.prisma, accounts)).floor;
  }

  private async ownerIdFor(subjectType: ReviewSubjectKind, subjectId: string): Promise<string | null> {
    if (subjectType === 'family') {
      const family = await this.prisma.family.findUnique({ where: { id: subjectId }, select: { ownerId: true } });
      return family?.ownerId ?? null;
    }
    const client = await this.prisma.client.findUnique({ where: { id: subjectId }, select: { ownerId: true } });
    return client?.ownerId ?? null;
  }

  private assertAccess(actor: Actor, pack: ReviewPack | null): void {
    if (!pack) throw new NotFoundException('Review pack not found');
    // A review pack's ownership mirrors its subject's — see ownerId's comment
    // in schema.prisma. Firm-wide actors pass through assertOwns as usual.
    assertOwns(actor, pack, 'Review pack');
  }
}
