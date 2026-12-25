import { ReviewPack } from '@prisma/client';
import * as chrome from './pdf-chrome';
import { portfolioAnalysis } from './fixtures';
import { DrawnText, record } from './pdf-recorder';
import { macroBlocks, ReviewPackPdfService } from './review-pack-pdf.service';
import { ReviewPackAnalysisService } from './review-pack-analysis.service';
import { TemplateCommentaryProvider } from './ai/template-commentary.provider';
import { ContributorRow, PortfolioAnalysis, SectorRow } from './review-pack.types';

const BOOK: Array<[string, string]> = [
  ['NUE', 'Nucor'],
  ['ANET', 'Arista Networks'],
  ['ANF', 'Abercrombie & Fitch'],
  ['CAT', 'Caterpillar'],
  ['CPER', 'US Copper Index Fund'],
  ['ICLN', 'iShares Global Clean Energy ETF'],
  ['LHX', 'L3Harris Technologies'],
  ['SLV', 'iShares Silver Trust'],
  ['COST', 'Costco Wholesale'],
  ['JPM', 'JPMorgan Chase'],
  ['TSM', 'Taiwan Semiconductor Manufacturing'],
  ['SCHE', 'Charles Schwab Emerging Markets Equity ETF'],
];
const named = BOOK.map(([symbol, company]) => ({ symbol, company }));

const contributor = (i: number, portfolioContributionPct: number | null, pnlContribution: number): ContributorRow => ({
  ...named[i],
  returnPct: null,
  pnlContribution,
  portfolioContributionPct,
  weight: 0.08,
});

const ANALYSIS = portfolioAnalysis({
  subjectName: 'The Venkataraghavan Krishnamurthy & Associates Family Office Trust',
  market: 'US',
  currency: 'USD',
  periodLabel: 'Q4 CY26 to date',
  openPeriod: true,
  portfolioValueStart: 105_617.42,
  netFlows: 49_345.31,
  portfolioValueEnd: 157_915.55,
  investmentGainLoss: 2_952.82,
  cashValue: 0,
  cashWeight: 0,
  benchmarkName: 'S&P 500',
  topHoldings: named.slice(0, 5).map((n) => ({ ...n, weight: 0.08 })),
  topContributors: [contributor(0, 0.0135, 1_700), contributor(1, 0.0125, 1_580), contributor(2, null, 1_570)],
  topDetractors: [contributor(3, -0.0167, -2_100), contributor(4, -0.0087, -1_090), contributor(5, -0.0071, -890)],
  sectorAllocation: Array.from({ length: 10 }, (_, i): SectorRow => ({
    sector: ['Communication Equipment & Services', 'Industrials'][i] ?? `Sector ${i}`,
    weight: 0.1,
    previousWeight: null,
    changePct: null,
    portfolioContributionPct: null,
  })),
  activity: {
    newPositions: named,
    exitedPositions: [],
    addedTo: named.slice(0, 4),
    trimmed: [],
    openedAndClosed: [],
    tradeCount: 20,
  },
  concentration: { numberOfHoldings: 12, numberOfSectors: 10, top1WeightPct: 0.1, top5WeightPct: 0.4, top10WeightPct: 0.8 },
  dividends: { totalAmount: 50, payers: named.slice(8, 10).map((n) => ({ ...n, amount: 25 })) },
});

const MACRO = {
  format: 'bullets',
  highlights: [
    { title: 'Rates & Monetary Policy', body: 'The US 10-year Treasury yield fell from 5.29% to 5.03%.', sentiment: 'positive' },
    { title: 'Commodities & Energy', body: 'WTI crude oil fell 12.9% to $80.93 a barrel.', sentiment: 'positive' },
    { title: 'Geopolitics & Global Flows', body: 'Typed by the advisor.', sentiment: 'neutral' },
  ],
  from: '2026-06-30',
  to: '2026-09-30',
  source: 'curated',
};

/** A pack as generation leaves it: the real wording for this analysis. */
async function packFor(a: PortfolioAnalysis, over: Partial<ReviewPack> = {}): Promise<ReviewPack> {
  const { buildCommentaryInput } = ReviewPackAnalysisService.prototype;
  const written = await new TemplateCommentaryProvider().generateCommentary(buildCommentaryInput(a));
  return {
    id: 'rp1',
    subjectType: 'CLIENT',
    subjectId: 'c1',
    market: a.market,
    periodCode: 'Q3-CY26',
    periodStart: a.periodStart,
    periodEnd: a.periodEnd,
    ownerId: null,
    portfolioCommentary: written.portfolio_commentary,
    positioningCommentary: written.positioning_commentary,
    macroCommentary: '',
    macro: MACRO,
    ...over,
  } as unknown as ReviewPack;
}

async function render(a: PortfolioAnalysis, pack: Partial<ReviewPack> = {}) {
  let texts: DrawnText[] = [];
  const real = chrome.newDoc;
  const spy = jest.spyOn(chrome, 'newDoc').mockImplementation((...args) => {
    const doc = real(...args);
    texts = record(doc).texts;
    return doc;
  });
  const service = new ReviewPackPdfService({ analyse: async () => a } as unknown as ReviewPackAnalysisService);
  const pdf = await service.build(await packFor(a, pack));
  spy.mockRestore();
  return { pdf, texts, words: texts.map((t) => t.text).join(' ') };
}

/** The figure printed to the right of a label, on its line or within `slack` points of it. */
function valueOf(texts: DrawnText[], label: string, slack = 1): string {
  const row = texts.find((t) => t.text === label)!;
  return texts.find((t) => t.page === row.page && Math.abs(t.y - row.y) < slack && t.left > row.right)!.text;
}

const dollars = (s: string) => Number(s.replace(/[($,)]/g, '')) * (s.startsWith('(') ? -1 : 1);

describe('ReviewPackPdfService', () => {
  it('prints nothing outside the page margins, with twelve long names and a long client name', async () => {
    const { pdf, texts } = await render(ANALYSIS);
    expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
    expect(texts.length).toBeGreaterThan(60);
    for (const t of texts) {
      expect(t.left).toBeGreaterThanOrEqual(chrome.MARGIN - 0.01);
      expect(t.right).toBeLessThanOrEqual(chrome.PAGE_W - chrome.MARGIN + 0.01);
      expect(t.y).toBeLessThan(chrome.PAGE_H);
    }
  });

  it('never prints two pieces of text over each other', async () => {
    const { texts } = await render(ANALYSIS);
    texts.forEach((a, i) => {
      for (const b of texts.slice(i + 1)) {
        const sameLine = a.page === b.page && Math.abs(a.y - b.y) < Math.min(a.size, b.size) * 0.6;
        if (sameLine) expect(a.left < b.right - 0.5 && b.left < a.right - 0.5).toBe(false);
      }
    });
  });

  it('writes tickers only beneath a holding\'s name in the table', async () => {
    const { texts } = await render(ANALYSIS);
    for (const [symbol, company] of BOOK) {
      const where = texts.filter((t) => new RegExp(`\\b${symbol}\\b`).test(t.text));
      for (const t of where) {
        expect(t.text).toBe(symbol);
        expect(t.size).toBe(6.5);
        expect(texts.some((n) => n.text === company && n.page === t.page && n.y < t.y && t.y - n.y < 14)).toBe(true);
      }
    }
  });

  it('prints a value panel that adds up to the dollar', async () => {
    const { texts } = await render(ANALYSIS);
    const read = (label: string) => dollars(valueOf(texts, label));
    expect(read('Opening value') + read('Net deposits / withdrawals') + read('Investment gain / loss')).toBe(
      read('Closing value'),
    );
    expect(valueOf(texts, 'Investment gain / loss')).toBe('$2,954');
    expect(valueOf(texts, 'Of which cash')).toBe('$0');
  });

  it('shows $0 when nothing was deposited or withdrawn', async () => {
    const { texts } = await render({ ...ANALYSIS, netFlows: 0 });
    expect(valueOf(texts, 'Net deposits / withdrawals')).toBe('$0');
  });

  it('prints an allocation that totals 100.00%', async () => {
    const { texts } = await render({ ...ANALYSIS, cashWeight: 0.1, cashValue: 17_546 });
    const labels = ['Industrials', 'Sector 2', 'Sector 3', 'Sector 4', 'Other Sectors (5)', 'Cash'];
    const printed = labels.map((l) => Number(valueOf(texts, l).replace('%', '')));
    const first = texts.filter((t) => /^\d+\.\d\d%$/.test(t.text) && t.left > 400);
    const all = first.reduce((s, t) => s + Math.round(Number(t.text.replace('%', '')) * 100), 0);
    expect(printed.every((n) => n > 0)).toBe(true);
    expect(all).toBe(10_000);
  });

  it('prints the market section as bullets with bold lead-ins, or as a paragraph', async () => {
    const bullets = await render(ANALYSIS);
    expect(bullets.texts.filter((t) => t.text === '•')).toHaveLength(3);
    expect(bullets.words).toContain('MARKET & MACRO');
    expect(bullets.texts.map((t) => t.text)).toContain('Commodities & Energy:');

    const paragraph = await render(ANALYSIS, { macro: { ...MACRO, format: 'paragraph' } as any });
    expect(paragraph.words).not.toContain('•');
    expect(paragraph.words).toContain('WTI crude oil fell 12.9% to $80.93 a barrel.');
  });

  it('leaves the market section out rather than tell a client it is unavailable', async () => {
    const old = await render(ANALYSIS, {
      macro: null,
      macroCommentary: 'Market commentary was unavailable for this reporting period.',
    });
    expect(old.words).not.toMatch(/unavailable/i);
    expect(old.words).not.toContain('MARKET & MACRO');
    expect((await render(ANALYSIS, { macro: { ...MACRO, highlights: [] } as any })).words).not.toContain('MARKET & MACRO');
  });

  it('still prints the text an older pack was approved with', () => {
    expect(macroBlocks({ macro: null, macroCommentary: 'Written by hand.' })).toEqual([{ text: 'Written by hand.' }]);
  });

  it('heads the table "Holding" and calls the losers draggers', async () => {
    const { texts, words } = await render(ANALYSIS);
    const all = texts.map((t) => t.text);
    expect(all).toContain('KEY CONTRIBUTORS & DRAGGERS');
    expect(all).toContain('Holding');
    expect(all).not.toContain('Symbol');
    expect(words).not.toMatch(/detract/i);
    // A contribution that cannot be measured is a dash, not 0.00%.
    expect(valueOf(texts, 'Abercrombie & Fitch', 8)).toBe('—');
    expect(valueOf(texts, 'Caterpillar', 8)).toBe('-1.67%');
  });
});
