import { jsPDF } from 'jspdf';
import { ascii } from './pdf-chrome';

export interface DrawnText {
  page: number;
  text: string;
  left: number;
  right: number;
  /** Baseline. */
  y: number;
  size: number;
}

export interface DrawnRect {
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * For specs: notes where every line of text and every box lands, with the width
 * each line really has in the font and size current when it is drawn.
 */
export function record(doc: jsPDF): { texts: DrawnText[]; rects: DrawnRect[] } {
  const texts: DrawnText[] = [];
  const rects: DrawnRect[] = [];
  const page = () => (doc.internal as any).getCurrentPageInfo().pageNumber as number;

  const text = doc.text.bind(doc);
  (doc as any).text = (t: string | string[], x: number, y: number, ...rest: any[]) => {
    const size = doc.getFontSize();
    const lineH = size * doc.getLineHeightFactor();
    (Array.isArray(t) ? t : [t]).forEach((line, i) => {
      const width = doc.getTextWidth(ascii(line));
      const left = rest[0]?.align === 'right' ? x - width : x;
      texts.push({ page: page(), text: line, left, right: left + width, y: y + i * lineH, size });
    });
    return text(t, x, y, ...rest);
  };

  const rect = doc.rect.bind(doc);
  (doc as any).rect = (x: number, y: number, w: number, h: number, style?: string) => {
    rects.push({ page: page(), x, y, w, h });
    return rect(x, y, w, h, style);
  };
  return { texts, rects };
}
