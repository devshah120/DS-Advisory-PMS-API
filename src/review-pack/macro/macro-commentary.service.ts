import { BadRequestException, Injectable } from '@nestjs/common';
import { MacroCommentaryNote, Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service';
import { Market } from '../../common/market-scope';
import { Actor } from '../../common/ownership-scope';
import { MacroHeadline, NewsService } from '../../news/news.service';
import { ResolvedPeriod } from '../../portfolio-reconstruction/periods';
import { draftHighlights } from './macro-draft';
import { MacroSnapshotService } from './macro-snapshot.service';
import { MacroEdit, MacroHighlight, MacroSnapshot, PackMacro } from './macro.types';

/** A note must share at least this much of the longer of the two periods to be offered for it. */
const MIN_OVERLAP = 0.5;

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Whose packs, in which book, over which calendar period. */
export interface MacroScope {
  market: Market;
  /** The manager the subject belongs to. Null for an unassigned one. */
  ownerId: string | null;
  /**
   * The CALENDAR period, not the subject's own window. A client funded in
   * August has a shorter Q3 than the rest of the book, and a note written for
   * Q3 has to reach both.
   */
  period: ResolvedPeriod;
}

export interface MacroPreview extends PackMacro {
  periodLabel: string;
  /** Set when the text is a saved note rather than a fresh draft. */
  note: {
    /** False when it was written for another period and its figures need checking. */
    exact: boolean;
    periodLabel: string;
    from: string;
    to: string;
    updatedAt: Date;
  } | null;
  /** The draft for exactly this period, to go back to. */
  draft: MacroHighlight[];
  snapshot: MacroSnapshot;
  /** News stories from the period, for the advisor to draw on. Never printed. */
  headlines: MacroHeadline[];
}

/** How much of the longer period the two share, 0 to 1. */
export function overlapOf(a: { from: Date; to: Date }, b: { from: Date; to: Date }): number {
  const shared = Math.min(+a.to, +b.to) - Math.max(+a.from, +b.from);
  const longer = Math.max(+a.to - +a.from, +b.to - +b.from);
  return longer > 0 ? Math.max(0, shared) / longer : 0;
}

/** "Q4 CY26 to date" is the same quarter as "Q4 CY26". */
const periodLabel = (label: string) => label.replace(/ to date$/, '');

@Injectable()
export class MacroCommentaryService {
  constructor(
    private prisma: PrismaService,
    private snapshots: MacroSnapshotService,
    private news: NewsService,
  ) {}

  /** What the dialog opens on: a saved note for the period, else a draft from its market moves. */
  async preview(scope: MacroScope, actor: Actor): Promise<MacroPreview> {
    const { period, market } = scope;
    const [found, snapshot, headlines] = await Promise.all([
      this.findNote(scope),
      this.snapshots.snapshot(market, period.from, period.to),
      this.news.macroHeadlines(market, period.from, period.to, actor),
    ]);
    const { note, exact } = found ?? { note: null, exact: false };
    const draft = draftHighlights(snapshot, market);
    return {
      ...(note ? fromNote(note) : { format: 'bullets', highlights: draft, source: 'auto_drafted' }),
      from: iso(period.from),
      to: iso(period.to),
      periodLabel: periodLabel(period.label),
      note: note && {
        exact,
        periodLabel: note.periodLabel,
        from: iso(note.startDate),
        to: iso(note.endDate),
        updatedAt: note.updatedAt,
      },
      draft,
      snapshot,
      headlines,
    };
  }

  /**
   * The section for a pack nobody edited. A note written for a different
   * period is not used here: only the dialog can show an advisor that its
   * figures need checking.
   */
  async forPack(scope: MacroScope): Promise<PackMacro> {
    const { period, market } = scope;
    const span = { from: iso(period.from), to: iso(period.to) };
    const found = await this.findNote(scope);
    if (found?.exact) return { ...fromNote(found.note), ...span };
    const snapshot = await this.snapshots.snapshot(market, period.from, period.to);
    return { format: 'bullets', highlights: draftHighlights(snapshot, market), source: 'auto_drafted', ...span };
  }

  /** An advisor's text as a pack stores it. Text left exactly as drafted is still a draft. */
  async edited(scope: MacroScope, edit: MacroEdit): Promise<PackMacro> {
    const { period, market } = scope;
    const snapshot = await this.snapshots.snapshot(market, period.from, period.to);
    const asDrafted = JSON.stringify(edit.highlights) === JSON.stringify(draftHighlights(snapshot, market));
    return { ...edit, from: iso(period.from), to: iso(period.to), source: asDrafted ? 'auto_drafted' : 'curated' };
  }

  /** Files the text for every pack of this period in the same manager's book. */
  async save(scope: MacroScope, edit: MacroEdit, actor: Actor): Promise<MacroCommentaryNote> {
    if (edit.highlights.length === 0) {
      throw new BadRequestException('Write at least one highlight before saving it for all clients.');
    }
    const { period, market, ownerId } = scope;
    const [{ source }, snapshot] = await Promise.all([
      this.edited(scope, edit),
      this.snapshots.snapshot(market, period.from, period.to),
    ]);

    const data = {
      workspace: market,
      periodLabel: periodLabel(period.label),
      startDate: period.from,
      endDate: period.to,
      summaryFormat: edit.format,
      highlights: edit.highlights as unknown as Prisma.InputJsonValue,
      macroSnapshot: snapshot as unknown as Prisma.InputJsonValue,
      source,
      ownerId,
      updatedBy: actor.id,
    };
    const existing = await this.prisma.macroCommentaryNote.findFirst({
      where: { ownerId, workspace: market, startDate: period.from, endDate: period.to },
      select: { id: true },
    });
    return existing
      ? this.prisma.macroCommentaryNote.update({ where: { id: existing.id }, data })
      : this.prisma.macroCommentaryNote.create({ data });
  }

  /** The note for exactly this period, else the one that shares the most of it. */
  private async findNote(scope: MacroScope): Promise<{ note: MacroCommentaryNote; exact: boolean } | null> {
    const { market, ownerId, period } = scope;
    const notes = await this.prisma.macroCommentaryNote.findMany({
      where: {
        ownerId,
        workspace: { in: [market, 'GLOBAL'] },
        startDate: { lt: period.to },
        endDate: { gt: period.from },
      },
    });
    const ranked = notes
      .map((note) => ({
        note,
        exact: +note.startDate === +period.from && +note.endDate === +period.to,
        overlap: overlapOf(period, { from: note.startDate, to: note.endDate }),
      }))
      .filter((n) => n.overlap >= MIN_OVERLAP)
      .sort(
        (a, b) =>
          b.overlap - a.overlap ||
          Number(b.note.workspace === market) - Number(a.note.workspace === market) ||
          +b.note.updatedAt - +a.note.updatedAt,
      );
    return ranked[0] ?? null;
  }
}

function fromNote(note: MacroCommentaryNote): Pick<PackMacro, 'format' | 'highlights' | 'source'> {
  return {
    format: note.summaryFormat === 'paragraph' ? 'paragraph' : 'bullets',
    highlights: note.highlights as unknown as MacroHighlight[],
    source: note.source === 'auto_drafted' ? 'auto_drafted' : 'curated',
  };
}
