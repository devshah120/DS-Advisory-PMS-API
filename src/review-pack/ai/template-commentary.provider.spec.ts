import { TemplateCommentaryProvider } from './template-commentary.provider';
import { commentaryInput as baseInput } from '../fixtures';
import { CommentaryInput } from '../review-pack.types';

const provider = new TemplateCommentaryProvider();
const write = (overrides: Partial<CommentaryInput> = {}) => provider.generateCommentary(baseInput(overrides));
const portfolio = async (o: Partial<CommentaryInput> = {}) => (await write(o)).portfolio_commentary;
const positioning = async (o: Partial<CommentaryInput> = {}) => (await write(o)).positioning_commentary;

const driver = (company: string, portfolioContributionPct: number) => ({ company, portfolioContributionPct, weight: 0.05 });
const activity = (a: Partial<CommentaryInput['activity']>) => ({ activity: { ...baseInput().activity, tradeCount: 1, ...a } });

describe('TemplateCommentaryProvider: portfolio commentary', () => {
  // Test 3: outperformance language.
  it('says "outperforming" when the portfolio beats the benchmark by more than the in-line threshold', async () => {
    const text = await portfolio({ performanceDifference: 0.022 });
    expect(text).toContain('outperforming the Nifty 50 by 2.2 percentage points.');
    expect(text).not.toMatch(/\balpha\b/i);
  });

  // Test 4: underperformance language.
  it('says "underperforming" when the portfolio trails the benchmark by more than the in-line threshold', async () => {
    expect(await portfolio({ portfolioReturn: 0.041, benchmarkReturn: 0.06, performanceDifference: -0.019 })).toMatch(
      /underperforming/,
    );
  });

  it('says "broadly in line with" when the difference is within ±0.25 percentage points', async () => {
    expect(await portfolio({ portfolioReturn: 0.062, benchmarkReturn: 0.061, performanceDifference: 0.001 })).toMatch(
      /broadly in line with/,
    );
  });

  // Test 5: no performance data → no fabricated return.
  it('never fabricates a return when portfolioReturn is null', async () => {
    const text = await portfolio({ portfolioReturn: null, benchmarkReturn: null, performanceDifference: null });
    expect(text).toMatch(/could not be reliably measured/i);
    expect(text).not.toMatch(/0\.0%|0%/);
  });

  it('writes the whole paragraph as separate sentences with Oxford commas', async () => {
    const text = await portfolio({
      benchmarkName: 'S&P 500',
      portfolioReturn: 0.0233,
      benchmarkReturn: 0.009,
      performanceDifference: 0.0143,
      topContributors: [driver('Nucor', 0.0135), driver('Arista Networks', 0.0125), driver('Abercrombie & Fitch', 0.0125)],
      topDetractors: [
        driver('Caterpillar', -0.0167),
        driver('US Copper Index Fund', -0.0087),
        driver('iShares Global Clean Energy ETF', -0.0071),
      ],
      ...activity({ newPositions: ['Abercrombie & Fitch', 'L3Harris Technologies', 'iShares Silver Trust'] }),
      dividendPayers: ['Costco Wholesale', 'JPMorgan Chase'],
    });
    expect(text).toBe(
      'The portfolio returned 2.3% during the period, outperforming the S&P 500 by 1.4 percentage points. ' +
        'Performance was supported by contributions from Nucor, Arista Networks, and Abercrombie & Fitch. ' +
        'These gains were partly offset by weakness in Caterpillar, US Copper Index Fund, and iShares Global Clean Energy ETF. ' +
        'During the period, the portfolio initiated new positions in Abercrombie & Fitch, L3Harris Technologies, and iShares Silver Trust. ' +
        'Dividend income from Costco Wholesale and JPMorgan Chase further supported total returns during the period.',
    );
  });

  it('does not say a losing portfolio was "supported"', async () => {
    const text = await portfolio({
      portfolioReturn: -0.05,
      performanceDifference: -0.112,
      topContributors: [driver('Reliance Industries', 0.01)],
      topDetractors: [driver('HDFC Bank', -0.04)],
      dividendPayers: ['ITC'],
    });
    expect(text).not.toContain('supported');
    expect(text).toContain('Performance was held back by weakness in HDFC Bank.');
  });

  it('never says a company completed a dividend, and groups the actions that did happen', async () => {
    const text = await portfolio({
      dividendPayers: ['Costco Wholesale'],
      corporateActions: [
        { company: 'Amphenol', actionType: 'STOCK_SPLIT' },
        { company: 'Netflix', actionType: 'STOCK_SPLIT' },
        { company: 'Meta Platforms', actionType: 'NAME_CHANGE' },
      ],
    });
    expect(text).not.toMatch(/completed a dividend/i);
    expect(text).toContain('Amphenol and Netflix each completed a stock split during the period.');
    expect(text).not.toContain('Meta Platforms');
  });
});

describe('TemplateCommentaryProvider: positioning', () => {
  it.each([
    [0, 'The portfolio ended the period fully invested (cash at 0.0%), keeping capital actively deployed across core positions.'],
    [0.0094, 'fully invested (cash at 0.9%)'],
    [0.01, 'Cash represented 1.0% of portfolio value at period-end, maintaining near-full market participation alongside a modest liquidity buffer.'],
    [0.085, 'Deployable cash stood at 8.5% of portfolio value at period-end, offering dry powder for rebalancing and opportunistic additions.'],
    [0.2, 'The portfolio held an elevated cash balance of 20.0% at period-end, reflecting a defensive stance and meaningful liquidity available for staged deployment.'],
  ])('writes the sentence for cash at %s', async (cashWeight, expected) => {
    const text = await positioning({ cashWeight });
    expect(text).toContain(expected);
    expect(text).not.toMatch(/flexibility for future deployment/i);
  });

  it('never offers 0.0% cash as something to deploy', async () => {
    const text = await positioning({ cashWeight: 0 });
    expect(text).toContain('fully invested');
    expect(text).not.toMatch(/dry powder|deployable|flexibility/i);
  });

  it('describes cash as an allocation measure, never as a client deposit', async () => {
    expect(await positioning({ cashWeight: 0.2 })).not.toMatch(/deposit|withdrew/i);
  });

  it.each([
    [1, 'concentrated in a single sector'],
    [4, 'concentrated across 4 sectors'],
    [5, 'selectively positioned across 5 sectors'],
    [7, 'selectively positioned across 7 sectors'],
    [8, 'broadly diversified across 8 sectors'],
  ])('describes %s sectors', async (numberOfSectors, expected) => {
    expect(await positioning({ numberOfSectors })).toContain(expected);
  });

  it.each([
    [0.3, 'balanced top-position concentration'],
    [0.35, 'moderate conviction in core holdings'],
    [0.5, 'moderate conviction in core holdings'],
    [0.51, 'high-conviction concentration in top holdings'],
  ])('reads a top-five weight of %s', async (top5WeightPct, expected) => {
    expect(await positioning({ concentration: { ...baseInput().concentration, top5WeightPct } })).toContain(expected);
  });

  it('says nothing was traded when nothing was', async () => {
    expect(await positioning()).toContain(
      'No portfolio trades were executed during the period, maintaining steady positioning.',
    );
  });

  it('does not call it a rotation when nothing was sold', async () => {
    const bought = await positioning(activity({ newPositions: ['iShares Silver Trust'] }));
    expect(bought).toContain('new capital was deployed selectively—initiating a new position in iShares Silver Trust.');
    const both = await positioning(activity({ newPositions: ['Nucor'], exitedPositions: ['Caterpillar'] }));
    expect(both).toContain('capital was rotated selectively—initiating a new position in Nucor and exiting Caterpillar.');
  });

  it('describes changes among existing holdings', async () => {
    expect(await positioning(activity({ addedTo: ['Nucor'], trimmed: ['Caterpillar'] }))).toContain(
      'Positioning was selectively adjusted among existing holdings during the period, with additions to Nucor and reductions in Caterpillar.',
    );
  });
});

describe('TemplateCommentaryProvider: key points', () => {
  it('names the top dragger', async () => {
    const { key_points } = await write({ topDetractors: [driver('Caterpillar', -0.0167)] });
    expect(key_points).toContain('Top dragger: Caterpillar.');
  });
});
