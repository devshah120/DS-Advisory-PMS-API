import { drawTextSection, layoutText, paragraphs, TEXT_W, TextBlock } from './flow-text';
import { CONTENT_W, MARGIN, newDoc, PAGE_H, wrapText } from './pdf-chrome';
import { DrawnRect, DrawnText, record } from './pdf-recorder';

const NAMES = [
  'Abercrombie & Fitch',
  'L3Harris Technologies',
  'iShares Global Clean Energy ETF',
  'United States Copper Index Fund',
  'Costco Wholesale',
  'International Business Machines',
  'Taiwan Semiconductor Manufacturing',
  'Cholamandalam Investment & Finance',
  'Mahindra & Mahindra Financial Services',
  'Bristol-Myers Squibb',
  'Charles Schwab Emerging Markets Equity ETF',
  'Archer-Daniels-Midland',
];
const SENTENCE = `During the period, the portfolio initiated new positions in ${NAMES.join(', ')}. `;

/** Every line lies inside a box on its page, clear of the padding on both sides. */
function expectInsideBoxes(texts: DrawnText[], rects: DrawnRect[]) {
  const boxes = rects.filter((r) => r.w === CONTENT_W);
  for (const t of texts) {
    if (t.text === t.text.toUpperCase() && t.size === 11) continue; // the section heading
    const box = boxes.find((b) => b.page === t.page && t.y > b.y && t.y < b.y + b.h);
    expect(box).toBeDefined();
    expect(t.left).toBeGreaterThanOrEqual(box!.x + 14 - 0.01);
    expect(t.right).toBeLessThanOrEqual(box!.x + box!.w - 12 + 0.01);
    // Room for descenders above the bottom edge.
    expect(box!.y + box!.h - t.y).toBeGreaterThanOrEqual(6);
  }
}

function draw(blocks: TextBlock[], y = 300) {
  const doc = newDoc();
  const drawn = record(doc);
  const end = drawTextSection(doc, y, 'Portfolio Commentary', blocks);
  return { doc, ...drawn, end };
}

describe('drawTextSection', () => {
  it('keeps a paragraph of long company names inside its box', () => {
    const { texts, rects, doc } = draw(paragraphs(SENTENCE));
    expect(texts.length).toBeGreaterThan(3); // the heading and several lines
    expectInsideBoxes(texts, rects);
    expect(doc.getNumberOfPages()).toBe(1);
  });

  it('does so whatever font size was in use before it', () => {
    const doc = newDoc();
    wrapText(doc, 'A caption', 100, 7);
    const { texts, rects } = record(doc);
    drawTextSection(doc, 300, 'Portfolio Commentary', paragraphs(SENTENCE));
    expectInsideBoxes(texts, rects);
  });

  it('holds text nobody planned for: one endless word, rupee signs, odd characters', () => {
    const { texts, rects } = draw(paragraphs(`${'W'.repeat(400)} ₹1,00,000 → ₹2,00,000 ${'₹'.repeat(120)} 株式`));
    expectInsideBoxes(texts, rects);
  });

  it('sets bullets with a bold lead-in and hangs the lines beneath it', () => {
    const { texts, rects } = draw([
      { lead: 'Rates & Monetary Policy:', text: SENTENCE, bullet: true },
      { lead: 'Commodities & Energy:', text: 'WTI crude oil fell 12.9%.', bullet: true },
    ]);
    expectInsideBoxes(texts, rects);
    expect(texts.filter((t) => t.text === '•')).toHaveLength(2);
    const lead = texts.find((t) => t.text === 'Rates & Monetary Policy:')!;
    const body = texts.find((t) => t.y === lead.y && t.text.startsWith('During'))!;
    expect(body.left).toBeGreaterThan(lead.right);
    const next = texts.find((t) => t.y > lead.y)!;
    expect(next.left).toBeCloseTo(lead.left, 5);
  });

  it('continues a long section on the next page, inside the margins, without losing a word', () => {
    const long = Array.from({ length: 12 }, (_, i) => ({ text: `Paragraph ${i}. ${SENTENCE}` }));
    const { doc, texts, rects } = draw(long, 500);
    expect(doc.getNumberOfPages()).toBeGreaterThan(1);
    expectInsideBoxes(texts, rects);
    for (const r of rects) expect(r.y + r.h).toBeLessThanOrEqual(PAGE_H - MARGIN - 30 + 0.01);

    const written = texts.slice(1).map((t) => t.text).join(' ').split(/\s+/);
    expect(written).toEqual(long.map((b) => b.text).join(' ').trim().split(/\s+/));
  });

  it('moves a short section to the next page whole, heading included', () => {
    const { texts, rects } = draw(paragraphs(SENTENCE), 730);
    expect(new Set(texts.map((t) => t.page))).toEqual(new Set([2]));
    expectInsideBoxes(texts, rects);
  });

  it('draws nothing at all for empty text', () => {
    const { texts, rects, end } = draw(paragraphs(' \n '), 300);
    expect([texts.length, rects.length, end]).toEqual([0, 0, 300]);
  });
});

describe('layoutText', () => {
  it('spaces paragraphs apart and lines evenly', () => {
    const lines = layoutText(newDoc(), paragraphs(`${SENTENCE}\n${SENTENCE}`), TEXT_W);
    const gaps = lines.map((l) => l.gap);
    expect(gaps.filter((g) => g > 0)).toHaveLength(1);
    expect(gaps[lines.length / 2]).toBeGreaterThan(0);
  });
});
