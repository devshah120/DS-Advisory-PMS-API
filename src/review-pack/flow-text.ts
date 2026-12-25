import { jsPDF } from 'jspdf';
import { ascii, CONTENT_W, drawSectionTitle, GOLD, HAIRLINE, INK, MARGIN, PDF_FONT, STONE } from './pdf-chrome';

/**
 * Prose for the review pack: paragraphs and bullets with a bold lead-in, set
 * in a tinted box that grows with its text and continues on the next page.
 *
 * Every line is measured in the style and size it is drawn in, word by word,
 * so none can be wider than the box. That holds for any text an advisor types,
 * including a single word longer than a line.
 */

export interface TextBlock {
  /** Set in bold ahead of the text: "Rates & Monetary Policy:". */
  lead?: string;
  text: string;
  bullet?: boolean;
}

interface Segment {
  text: string;
  bold: boolean;
  /** From the left edge of the text area. */
  x: number;
}

export interface TextLine {
  segments: Segment[];
  bullet: boolean;
  /** Extra space above the line, between one block and the next. */
  gap: number;
}

const SIZE = 9;
const LINE_H = 12;
const BLOCK_GAP = 5;
const BULLET_INDENT = 11;

const PAD_LEFT = 14;
const PAD_RIGHT = 12;
/** Box edge to the first baseline, and from the last baseline to the box edge. */
const PAD_TOP = 17;
const PAD_BOTTOM = 10;

/** The width text may use inside the box. */
export const TEXT_W = CONTENT_W - PAD_LEFT - PAD_RIGHT;

/** A box this short is moved to the next page whole rather than split. */
const KEEP_WHOLE_H = 150;
/** What `drawSectionTitle` takes up above the box. */
const TITLE_H = 18;

function setStyle(doc: jsPDF, bold: boolean): void {
  doc.setFont(PDF_FONT, bold ? 'bold' : 'normal');
  doc.setFontSize(SIZE);
}

function measure(doc: jsPDF, text: string, bold: boolean): number {
  setStyle(doc, bold);
  return doc.getTextWidth(text);
}

/** A word cut into pieces that each fit on a line. Nearly always the word itself. */
function pieces(doc: jsPDF, word: string, bold: boolean, width: number): string[] {
  if (measure(doc, word, bold) <= width) return [word];
  const out: string[] = [];
  let piece = '';
  for (const char of word) {
    if (piece && measure(doc, piece + char, bold) > width) {
      out.push(piece);
      piece = char;
    } else {
      piece += char;
    }
  }
  return piece ? [...out, piece] : out;
}

/** Breaks the blocks into lines no wider than `width`. */
export function layoutText(doc: jsPDF, blocks: readonly TextBlock[], width = TEXT_W): TextLine[] {
  const lines: TextLine[] = [];

  for (const block of blocks) {
    const bullet = block.bullet ?? false;
    const indent = bullet ? BULLET_INDENT : 0;
    // Unsupported characters are replaced before measuring: "₹" draws as "INR ".
    const words = [
      { source: block.lead ?? '', bold: true },
      { source: block.text, bold: false },
    ].flatMap(({ source, bold }) =>
      ascii(source.replace(/\s+/g, ' '))
        .split(' ')
        .filter(Boolean)
        .flatMap((word) => pieces(doc, word, bold, width - indent))
        .map((text) => ({ text, bold })),
    );
    if (words.length === 0) continue;

    let line: TextLine = { segments: [], bullet, gap: lines.length ? BLOCK_GAP : 0 };
    let used = indent;
    for (const word of words) {
      const last = line.segments[line.segments.length - 1];
      const joined = last && last.bold === word.bold;
      // Measured as one run where the style is the same, as it will be drawn.
      const x = joined ? last.x : last ? used + measure(doc, ' ', false) : used;
      const text = joined ? `${last.text} ${word.text}` : word.text;
      const right = x + measure(doc, text, word.bold);

      if (last && right > width) {
        lines.push(line);
        line = { segments: [{ ...word, x: indent }], bullet: false, gap: 0 };
        used = indent + measure(doc, word.text, word.bold);
        continue;
      }
      if (joined) last.text = text;
      else line.segments.push({ ...word, x });
      used = right;
    }
    lines.push(line);
  }
  return lines;
}

/** The first line of a box needs no space above it. */
const boxHeight = (lines: readonly TextLine[]) =>
  PAD_TOP + PAD_BOTTOM + lines.reduce((h, line, i) => h + (i === 0 ? 0 : LINE_H + line.gap), 0);

function linesThatFit(lines: readonly TextLine[], room: number): number {
  let n = lines.length;
  while (n > 1 && boxHeight(lines.slice(0, n)) > room) n -= 1;
  // Not one line alone at the top of the next page.
  return lines.length - n === 1 && n > 2 ? n - 1 : n;
}

function drawBox(doc: jsPDF, y: number, lines: readonly TextLine[]): number {
  const h = boxHeight(lines);
  doc.setFillColor(...STONE);
  doc.setDrawColor(...HAIRLINE);
  doc.setLineWidth(0.5);
  doc.rect(MARGIN, y, CONTENT_W, h, 'FD');
  doc.setFillColor(...GOLD);
  doc.rect(MARGIN, y, 2.5, h, 'F');

  doc.setTextColor(...INK);
  const left = MARGIN + PAD_LEFT;
  let baseline = y + PAD_TOP;
  lines.forEach((line, i) => {
    if (i > 0) baseline += LINE_H + line.gap;
    if (line.bullet) {
      setStyle(doc, false);
      doc.text('•', left, baseline);
    }
    for (const segment of line.segments) {
      setStyle(doc, segment.bold);
      doc.text(segment.text, left + segment.x, baseline);
    }
  });
  return y + h;
}

/** A titled box of text. Returns the y below it, or `y` unchanged when there is nothing to say. */
export function drawTextSection(doc: jsPDF, y: number, title: string, blocks: readonly TextBlock[]): number {
  let rest = layoutText(doc, blocks);
  if (rest.length === 0) return y;

  // The limit drawSectionTitle uses, clear of the page number.
  const bottom = doc.internal.pageSize.getHeight() - MARGIN - 30;
  let cursor = drawSectionTitle(doc, title, y, TITLE_H + Math.min(boxHeight(rest), KEEP_WHOLE_H));
  for (;;) {
    const n = linesThatFit(rest, bottom - cursor);
    cursor = drawBox(doc, cursor, rest.slice(0, n));
    rest = rest.slice(n);
    if (rest.length === 0) return cursor + 20;
    doc.addPage();
    cursor = MARGIN + 10;
  }
}

/** Typed text as blocks, one per line the advisor broke. */
export function paragraphs(text: string | null | undefined): TextBlock[] {
  return (text ?? '')
    .split(/\n+/)
    .map((line) => ({ text: line.trim() }))
    .filter((block) => block.text);
}
