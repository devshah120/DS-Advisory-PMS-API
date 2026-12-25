import { BadRequestException } from '@nestjs/common';

/**
 * The Market & Macro section of a review pack.
 *
 * Its rule is the pack's own: a figure is measured or it is not printed. The
 * snapshot holds measured moves, the draft is written only from the snapshot,
 * and anything else in the section was typed by an advisor.
 */

export type MacroSentiment = 'positive' | 'negative' | 'neutral';
export type MacroFormat = 'bullets' | 'paragraph';
export type MacroSource = 'curated' | 'auto_drafted';

/** One point: a bold lead-in and one or two sentences. */
export interface MacroHighlight {
  title: string;
  body: string;
  sentiment: MacroSentiment;
}

export type IndicatorCode = 'BENCHMARK' | 'US10Y' | 'FED_FUNDS' | 'WTI' | 'GOLD' | 'USDINR';

/** One indicator over the period, from the close it opens on to its last close. */
export interface MacroMove {
  code: IndicatorCode;
  label: string;
  start: number;
  end: number;
  /** The sessions the two figures are the closes of, YYYY-MM-DD. */
  startDate: string;
  endDate: string;
  /** `percent`: the figure is itself a rate, so its move is quoted in basis points. */
  unit: 'level' | 'percent';
  source: string;
}

export interface MacroSnapshot {
  from: string;
  to: string;
  moves: MacroMove[];
  /** What could not be measured, in words an advisor can act on. */
  missing: string[];
}

/** The section as one pack prints it. Stored on the pack. */
export interface PackMacro {
  format: MacroFormat;
  highlights: MacroHighlight[];
  /** The calendar period it covers, YYYY-MM-DD. */
  from: string;
  to: string;
  source: MacroSource;
}

export interface MacroEdit {
  format: MacroFormat;
  highlights: MacroHighlight[];
}

const MAX_HIGHLIGHTS = 6;
const MAX_TITLE = 80;
const MAX_BODY = 700;

const text = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

/**
 * Checks what an advisor sent. Blank rows are dropped rather than refused, and
 * no rows at all is a valid answer: the pack then leaves the section out.
 */
export function parseMacroEdit(raw: unknown): MacroEdit {
  const value = (raw ?? {}) as { format?: unknown; highlights?: unknown };
  if (!Array.isArray(value.highlights)) throw new BadRequestException('Market commentary needs a list of highlights.');

  const highlights = value.highlights
    .map((h): MacroHighlight => {
      const sentiment = h?.sentiment;
      return {
        title: text(h?.title).replace(/:$/, ''),
        body: text(h?.body),
        sentiment: sentiment === 'positive' || sentiment === 'negative' ? sentiment : 'neutral',
      };
    })
    .filter((h) => h.body);

  if (highlights.length > MAX_HIGHLIGHTS) {
    throw new BadRequestException(`Market commentary can have at most ${MAX_HIGHLIGHTS} highlights.`);
  }
  for (const h of highlights) {
    if (h.title.length > MAX_TITLE) throw new BadRequestException(`A highlight title can have at most ${MAX_TITLE} characters.`);
    if (h.body.length > MAX_BODY) throw new BadRequestException(`A highlight can have at most ${MAX_BODY} characters.`);
  }
  return { format: value.format === 'paragraph' ? 'paragraph' : 'bullets', highlights };
}

/** The section as plain text, for the version history and anything that prints a string. */
export function macroText(macro: MacroEdit): string {
  return macro.format === 'paragraph'
    ? macro.highlights.map((h) => h.body).join(' ')
    : macro.highlights.map((h) => (h.title ? `${h.title}: ${h.body}` : h.body)).join('\n');
}
