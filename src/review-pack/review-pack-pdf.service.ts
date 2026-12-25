import { Injectable } from '@nestjs/common';
import { jsPDF } from 'jspdf';
import { autoTable, UserOptions } from 'jspdf-autotable';
import { ReviewPack } from '@prisma/client';
import { ReviewPackAnalysisService } from './review-pack-analysis.service';
import { storedPackPeriod } from './pack-period';
import { allocationRows, valueBridge } from './pack-figures';
import { drawTextSection, paragraphs, TextBlock } from './flow-text';
import { PackMacro } from './macro/macro.types';
import { ContributorRow, PortfolioAnalysis } from './review-pack.types';
import { Actor } from '../common/ownership-scope';
import {
  CONTENT_W,
  COL_W,
  DANGER,
  drawBanner,
  drawFooter,
  drawHoldingCode,
  drawIdentity,
  drawSectionTitle,
  fmtDate,
  GOLD_FILL,
  GREY,
  GUTTER,
  HAIRLINE,
  holdingCell,
  INK,
  MARGIN,
  moneyFormatter,
  NAVY,
  newDoc,
  PAGE_W,
  signedPct,
  stampPageNumbers,
  STONE,
  SUCCESS,
  WHITE,
  wrapText,
} from './pdf-chrome';

type Money = (n: number) => string;

/** How every table in the pack is set. */
const TABLE: Partial<UserOptions> = {
  theme: 'plain',
  headStyles: {
    fillColor: NAVY,
    textColor: WHITE,
    fontStyle: 'bold',
    fontSize: 8,
    cellPadding: { top: 5, bottom: 5, left: 6, right: 6 },
  },
  styles: {
    font: 'helvetica',
    fontSize: 8.5,
    cellPadding: { top: 4.5, bottom: 4.5, left: 6, right: 6 },
    lineColor: HAIRLINE,
    lineWidth: 0.4,
    textColor: INK,
  },
};

/** What a pack written before the macro engine stored when it had no data. */
const NO_MACRO_DATA = /\bunavailable\b/i;

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** The lines that fit, the last one ending in "…" when there was more to say. */
function clampLines(doc: jsPDF, text: string, width: number, max: number, size: number, style?: 'italic'): string[] {
  const lines = wrapText(doc, text, width, size, style);
  if (lines.length <= max) return lines;
  let last = lines[max - 1];
  while (last && doc.getTextWidth(`${last}…`) > width) last = last.slice(0, -1);
  return [...lines.slice(0, max - 1), `${last.trimEnd()}…`];
}

/** The market section of a pack as text blocks. Empty when there is nothing a client should read. */
export function macroBlocks(pack: Pick<ReviewPack, 'macro' | 'macroCommentary'>): TextBlock[] {
  const macro = pack.macro as unknown as PackMacro | null;
  if (!macro) {
    return NO_MACRO_DATA.test(pack.macroCommentary ?? '') ? [] : paragraphs(pack.macroCommentary);
  }
  if (macro.format === 'paragraph') return paragraphs(macro.highlights.map((h) => h.body).join(' '));
  return macro.highlights.map((h) => ({ lead: h.title ? `${h.title}:` : undefined, text: h.body, bullet: true }));
}

/**
 * Server-side PDF for the Automated Client Review Pack — spec §70.
 *
 * Drawn with pdf-chrome.ts, the server's copy of the frontend's letterhead, so
 * a pack and a performance statement look like one firm's documents.
 *
 * Runs entirely server-side so an approved pack can be downloaded (or, in a
 * later phase, emailed) without a browser in the loop.
 */
@Injectable()
export class ReviewPackPdfService {
  constructor(private analysis: ReviewPackAnalysisService) {}

  async build(pack: ReviewPack): Promise<Buffer> {
    const actor: Actor = { id: pack.ownerId ?? 'system', role: 'SUPER_ADMIN' };
    const subjectType = pack.subjectType === 'FAMILY' ? 'family' : 'client';

    // Re-derive the position-level detail (contributors, allocation) the
    // same way the analysis that produced this pack's numbers did — never a
    // second, independent calculation, just the same read repeated for the
    // PDF's presentation layer.
    const a = await this.analysis.analyse(subjectType, pack.subjectId, storedPackPeriod(pack), actor);

    const doc = newDoc();
    doc.setProperties({
      title: `Client Review Pack — ${a.subjectName} — ${a.periodLabel}`,
      author: 'Orbit360',
      subject: 'Client Review Pack',
    });

    const money = moneyFormatter(a.currency);

    let y = drawBanner(doc, 'Client Review Pack');
    const subjectLabel = subjectType === 'family' ? `${a.subjectName} (household)` : a.subjectName;
    const windowLabel = `${a.periodLabel} · ${fmtDate(a.periodStart)} to ${fmtDate(a.periodEnd)}${a.openPeriod ? ' (period still open)' : ''}`;
    y = drawIdentity(doc, subjectLabel, new Date(), windowLabel, y);

    y = this.drawReturnBand(doc, y, a);

    const valueY = this.drawValuePanel(doc, y, a, money);
    const allocY = this.drawAllocationPanel(doc, y, a);
    y = Math.max(valueY, allocY) + 22;

    y = drawTextSection(doc, y, 'Portfolio Commentary', paragraphs(pack.portfolioCommentary));
    y = drawTextSection(doc, y, 'Market & Macro', macroBlocks(pack));
    y = drawTextSection(doc, y, 'Portfolio Positioning', paragraphs(pack.positioningCommentary));

    y = this.drawContributors(doc, y, a, money);

    drawFooter(doc, y, a.currency, this.notes(a, pack), { legend: false });
    stampPageNumbers(doc);

    return Buffer.from(doc.output('arraybuffer'));
  }

  private drawReturnBand(doc: jsPDF, y: number, a: PortfolioAnalysis): number {
    const h = 72;
    doc.setFillColor(...STONE);
    doc.setDrawColor(...HAIRLINE);
    doc.setLineWidth(0.5);
    doc.rect(MARGIN, y, CONTENT_W, h, 'FD');

    const third = CONTENT_W / 3;
    const cellW = third - 24;
    const caption = (x: number, text: string) => {
      const line = clampLines(doc, text.toUpperCase(), cellW, 1, 7.5);
      doc.setTextColor(...GREY);
      doc.text(line, x, y + 18);
    };
    const small = (x: number, top: number, text: string, style?: 'italic') => {
      const lines = clampLines(doc, text, cellW, 2, 7, style);
      doc.setTextColor(...GREY);
      doc.text(lines, x, top);
    };

    caption(MARGIN + 12, `Return — ${a.periodLabel}`);
    if (a.portfolioReturnPct === null) {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(...GREY);
      doc.text('Not available', MARGIN + 12, y + 42);
      small(MARGIN + 12, y + 54, a.returnUnavailableReason ?? 'No measurable period yet.', 'italic');
    } else {
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(24);
      doc.setTextColor(...(a.portfolioReturnPct >= 0 ? NAVY : DANGER));
      doc.text(signedPct(a.portfolioReturnPct), MARGIN + 12, y + 44);
      small(MARGIN + 12, y + 58, 'Money-weighted (XIRR), flow-adjusted');
    }

    doc.setDrawColor(...HAIRLINE);
    doc.line(MARGIN + third, y + 10, MARGIN + third, y + h - 10);
    doc.line(MARGIN + third * 2, y + 10, MARGIN + third * 2, y + h - 10);

    const cell = (i: number, label: string, value: string, sub: string, tone?: [number, number, number]) => {
      const x = MARGIN + third * i + 12;
      caption(x, label);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(15);
      doc.setTextColor(...(tone ?? INK));
      doc.text(value, x, y + 42);
      small(x, y + 56, sub);
    };

    cell(
      1,
      'Benchmark',
      a.benchmarkReturnPct === null ? '—' : signedPct(a.benchmarkReturnPct),
      a.benchmarkName ?? 'No benchmark configured',
    );

    cell(
      2,
      'Difference',
      a.differencePct === null ? '—' : signedPct(a.differencePct),
      a.differencePct === null ? 'Needs both figures above' : a.differencePct >= 0 ? 'Ahead of the benchmark' : 'Behind the benchmark',
      a.differencePct === null ? undefined : a.differencePct >= 0 ? SUCCESS : DANGER,
    );

    return y + h + 18;
  }

  /** Opening + net flows + gain = closing, on the printed figures (see valueBridge). */
  private drawValuePanel(doc: jsPDF, y: number, a: PortfolioAnalysis, money: Money): number {
    const bridge = valueBridge({
      opening: a.portfolioValueStart,
      netFlows: a.netFlows,
      closing: a.portfolioValueEnd,
    });
    const rows: Array<[string, string]> = [
      ['Opening value', money(bridge.opening)],
      ['Net deposits / withdrawals', money(bridge.netFlows)],
      ['Investment gain / loss', money(bridge.gain)],
      ['Closing value', money(bridge.closing)],
      ['Of which cash', money(a.cashValue)],
    ];
    const total = 3;

    autoTable(doc, {
      ...TABLE,
      startY: y,
      margin: { left: MARGIN, right: PAGE_W - MARGIN - COL_W },
      tableWidth: COL_W,
      head: [['PORTFOLIO VALUE', '']],
      body: rows,
      columnStyles: { 0: { cellWidth: COL_W * 0.58, textColor: GREY }, 1: { cellWidth: COL_W * 0.42, halign: 'right', fontStyle: 'bold' } },
      didParseCell: (data) => {
        if (data.section !== 'body') return;
        if (data.row.index === total) {
          data.cell.styles.fillColor = GOLD_FILL;
          data.cell.styles.fontStyle = 'bold';
          if (data.column.index === 0) data.cell.styles.textColor = NAVY;
        } else if (data.row.index % 2 === 0) {
          data.cell.styles.fillColor = STONE;
        }
      },
    });

    return (doc as any).lastAutoTable.finalY as number;
  }

  private drawAllocationPanel(doc: jsPDF, y: number, a: PortfolioAnalysis): number {
    const rows = allocationRows(a.sectorAllocation, a.cashWeight).map((r) => [
      r.label,
      `${(r.basisPoints / 100).toFixed(2)}%`,
    ]);

    autoTable(doc, {
      ...TABLE,
      startY: y,
      margin: { left: MARGIN + COL_W + GUTTER, right: MARGIN },
      tableWidth: COL_W,
      head: [['ALLOCATION', '']],
      body: rows.length ? rows : [['No open positions', '—']],
      columnStyles: { 0: { cellWidth: COL_W * 0.7, textColor: GREY }, 1: { cellWidth: COL_W * 0.3, halign: 'right', fontStyle: 'bold' } },
      didParseCell: (data) => {
        if (data.section === 'body' && data.row.index % 2 === 0) data.cell.styles.fillColor = STONE;
      },
    });

    return (doc as any).lastAutoTable.finalY as number;
  }

  private drawContributors(doc: jsPDF, y: number, a: PortfolioAnalysis, money: Money): number {
    if (a.topContributors.length === 0 && a.topDetractors.length === 0) return y;

    const pad = { top: 4, bottom: 4, left: 6, right: 6 };
    const row = (c: ContributorRow) => [
      holdingCell(c.symbol, c.company, pad),
      c.portfolioContributionPct === null ? '—' : signedPct(c.portfolioContributionPct),
      money(c.pnlContribution),
    ];

    const rows = [...a.topContributors, ...a.topDetractors].map(row);

    autoTable(doc, {
      ...TABLE,
      // Kept in one piece: a dragger alone on the next page has lost its heading.
      startY: drawSectionTitle(doc, 'Key Contributors & Draggers', y, 40 + rows.length * 28),
      margin: { left: MARGIN, right: MARGIN },
      tableWidth: CONTENT_W,
      head: [['Holding', 'Contribution to return', 'P&L']],
      body: rows,
      styles: { ...TABLE.styles, cellPadding: pad, valign: 'middle' },
      columnStyles: {
        0: { cellWidth: CONTENT_W * 0.5 },
        1: { cellWidth: CONTENT_W * 0.25, halign: 'right' },
        2: { cellWidth: CONTENT_W * 0.25, halign: 'right' },
      },
      didParseCell: (data) => {
        // Each heading sits over its own column.
        if (data.section === 'head' && data.column.index > 0) data.cell.styles.halign = 'right';
        if (data.section !== 'body') return;
        const isContributor = data.row.index < a.topContributors.length;
        if (data.column.index === 1) data.cell.styles.textColor = isContributor ? SUCCESS : DANGER;
      },
      didDrawCell: drawHoldingCode,
    });

    return (doc as any).lastAutoTable.finalY as number;
  }

  private notes(a: PortfolioAnalysis, pack: ReviewPack): string[] {
    const notes: string[] = [];
    if (a.openPeriod) {
      notes.push('This period has not closed. The return above is measured to today and will change before the period ends.');
    }
    if (a.portfolioReturnPct !== null) {
      notes.push('Returns are money-weighted (XIRR) and adjusted for deposits and withdrawals.');
    } else if (a.returnUnavailableReason) {
      notes.push(`Return not available: ${a.returnUnavailableReason}`);
    }
    if (a.benchmarkReturnPct !== null && Math.round(a.netFlows) !== 0) {
      notes.push(
        'The benchmark return assumes the same deposits and withdrawals on the same dates, so it can differ from the index\'s own change over the period.',
      );
    }
    if (Math.round(a.cashValue) !== 0) {
      notes.push('Cash is the balance on record today, and is included in both the opening and the closing value.');
    }
    if (pack.subjectType === 'FAMILY') {
      notes.push('Household figures are computed over the combined cash flows of every member account, not as an average of the individual account returns.');
    }
    const macro = pack.macro as unknown as PackMacro | null;
    if (macro?.highlights.length) {
      if (macro.from !== isoDay(a.periodStart) || macro.to !== isoDay(a.periodEnd)) {
        notes.push(`Market & Macro covers ${fmtDate(macro.from)} to ${fmtDate(macro.to)}.`);
      }
      notes.push('Market figures are closing prices from Yahoo Finance unless stated otherwise.');
    }
    return notes;
  }
}
