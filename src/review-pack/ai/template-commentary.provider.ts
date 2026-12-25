import { Injectable } from '@nestjs/common';
import { AICommentaryProvider } from './ai-commentary-provider.interface';
import { AICommentaryOutput, CommentaryInput } from '../review-pack.types';
import { joinList, joinNames, prosePct as pct, roundTo, theIndex } from '../prose';

/** ±0.25 percentage points — spec §44's "broadly in line with" threshold. */
const IN_LINE_THRESHOLD_PCT = 0.25;

/** How a corporate action reads after "completed": "a stock split". */
const ACTION_LABEL: Record<string, string> = {
  STOCK_SPLIT: 'a stock split',
  REVERSE_SPLIT: 'a reverse stock split',
  BONUS_ISSUE: 'a bonus issue',
  STOCK_DIVIDEND: 'a stock dividend',
  RIGHTS_ISSUE: 'a rights issue',
  SPIN_OFF: 'a spin-off',
  DEMERGER: 'a demerger',
  MERGER: 'a merger',
  ACQUISITION: 'an acquisition',
  DELISTING: 'a delisting',
  BUYBACK: 'a share buyback',
};

/**
 * The deterministic, AI-free commentary generator — spec §35/§95. Must
 * produce a usable, client-ready report on its own, because a Gemini outage
 * or a missing API key must never fail report generation (spec §74).
 *
 * Every sentence here is built directly from CommentaryInput fields with
 * fixed templates — there is nothing to fact-check because nothing is
 * invented; it is arithmetic and string concatenation over already-verified
 * numbers.
 *
 * Two sections, no overlap: the commentary says how the portfolio did and what
 * drove it, the positioning says how it stands at period-end. Diversification
 * is stated once, in the positioning.
 */
@Injectable()
export class TemplateCommentaryProvider implements AICommentaryProvider {
  readonly name = 'template';
  readonly model: string | null = null;

  async generateCommentary(input: CommentaryInput): Promise<AICommentaryOutput> {
    return {
      portfolio_commentary: this.portfolioParagraph(input),
      positioning_commentary: this.positioningParagraph(input),
      headline: this.headline(input),
      key_points: this.keyPoints(input),
    };
  }

  async generateTitle(input: CommentaryInput): Promise<string> {
    return this.headline(input);
  }

  async regenerateCommentary(input: CommentaryInput): Promise<AICommentaryOutput> {
    return this.generateCommentary(input);
  }

  private headline(input: CommentaryInput): string {
    return `${input.subjectName} — Portfolio Review, ${input.periodStart} to ${input.periodEnd}`;
  }

  // ── Portfolio commentary ────────────────────────────────────────────────

  private portfolioParagraph(input: CommentaryInput): string {
    return [
      this.benchmarkSentence(input),
      ...this.driverSentences(input),
      this.positionsSentence(input),
      this.dividendSentence(input),
      ...this.corporateActionSentences(input),
    ]
      .filter(Boolean)
      .join(' ');
  }

  private benchmarkSentence(input: CommentaryInput): string {
    const { portfolioReturn: r, benchmarkReturn: b, performanceDifference: d, benchmarkName } = input;

    if (r === null) {
      return 'Portfolio performance could not be reliably measured for the period because sufficient historical data was unavailable.';
    }
    if (b === null || d === null || !benchmarkName) {
      return `The portfolio returned ${pct(r)} during the period.`;
    }

    const index = theIndex(benchmarkName);
    const points = Math.abs(d) * 100;
    if (points <= IN_LINE_THRESHOLD_PCT) {
      return `The portfolio returned ${pct(r)} during the period, performing broadly in line with ${index} at ${pct(b)}.`;
    }
    return `The portfolio returned ${pct(r)} during the period, ${d > 0 ? 'outperforming' : 'underperforming'} ${index} by ${points.toFixed(1)} percentage points.`;
  }

  /** What helped and what hurt, led by whichever decided the period. */
  private driverSentences(input: CommentaryInput): string[] {
    const helped = joinList(input.topContributors.map((c) => c.company));
    const hurt = joinList(input.topDetractors.map((c) => c.company));

    if (helped && hurt) {
      // A book that lost money was not "supported" with losses "partly offsetting".
      return (input.portfolioReturn ?? 0) < 0
        ? [`Performance was held back by weakness in ${hurt}.`, `These losses were partly offset by gains in ${helped}.`]
        : [
            `Performance was supported by contributions from ${helped}.`,
            `These gains were partly offset by weakness in ${hurt}.`,
          ];
    }
    if (helped) return [`Performance was supported by contributions from ${helped}.`];
    if (hurt) return [`Performance was held back by weakness in ${hurt}.`];
    return [];
  }

  private positionsSentence(input: CommentaryInput): string {
    const { newPositions, exitedPositions } = input.activity;
    const parts: string[] = [];
    if (newPositions.length) {
      parts.push(`initiated ${newPositions.length === 1 ? 'a new position' : 'new positions'} in ${joinNames(newPositions)}`);
    }
    if (exitedPositions.length) parts.push(`fully exited ${joinNames(exitedPositions)}`);
    return parts.length ? `During the period, the portfolio ${parts.join(' and ')}.` : '';
  }

  private dividendSentence(input: CommentaryInput): string {
    if (input.dividendPayers.length === 0) return '';
    const from = joinNames(input.dividendPayers, 3);
    return (input.portfolioReturn ?? 0) < 0
      ? `Dividend income from ${from} partly cushioned returns during the period.`
      : `Dividend income from ${from} further supported total returns during the period.`;
  }

  /** One sentence per kind of action, so three splits are not three sentences. */
  private corporateActionSentences(input: CommentaryInput): string[] {
    const byLabel = new Map<string, string[]>();
    for (const { company, actionType } of input.corporateActions) {
      const label = ACTION_LABEL[actionType];
      // A new name or ticker is bookkeeping, not something that happened to the client.
      if (!label) continue;
      byLabel.set(label, [...(byLabel.get(label) ?? []), company]);
    }
    return [...byLabel.entries()].map(([label, companies]) => {
      const several = new Set(companies).size > 1;
      return `${joinNames(companies)} ${several ? 'each ' : ''}completed ${label} during the period.`;
    });
  }

  // ── Positioning ─────────────────────────────────────────────────────────

  private positioningParagraph(input: CommentaryInput): string {
    if (input.numberOfHoldings === 0) {
      return [this.cashSentence(input), 'No securities were held at period-end.', this.activitySentence(input)].join(' ');
    }
    return [
      this.cashSentence(input),
      this.diversificationSentence(input),
      this.concentrationSentence(input),
      this.activitySentence(input),
    ]
      .filter(Boolean)
      .join(' ');
  }

  /**
   * The bands are read off the figure as printed, so "cash at 1.0%" never
   * appears in the sentence written for less than 1%.
   */
  private cashSentence(input: CommentaryInput): string {
    const cash = roundTo(input.cashWeight * 100, 1);
    const shown = pct(input.cashWeight);
    if (cash < 1) {
      if (input.numberOfHoldings === 0) return 'The portfolio held no cash at period-end.';
      return `The portfolio ended the period fully invested (cash at ${shown}), keeping capital actively deployed across core positions.`;
    }
    if (cash < 5) {
      return `Cash represented ${shown} of portfolio value at period-end, maintaining near-full market participation alongside a modest liquidity buffer.`;
    }
    if (cash < 15) {
      return `Deployable cash stood at ${shown} of portfolio value at period-end, offering dry powder for rebalancing and opportunistic additions.`;
    }
    return `The portfolio held an elevated cash balance of ${shown} at period-end, reflecting a defensive stance and meaningful liquidity available for staged deployment.`;
  }

  private diversificationSentence(input: CommentaryInput): string {
    const n = input.numberOfSectors;
    if (n === 0) return '';
    const leaders = joinList(input.sectorAllocation.slice(0, 2).map((s) => s.sector));
    if (n === 1) return `Holdings were concentrated in a single sector${leaders ? `, ${leaders}` : ''}.`;

    const spread = n <= 4 ? 'concentrated' : n <= 7 ? 'selectively positioned' : 'broadly diversified';
    return `Holdings were ${spread} across ${n} sectors${leaders ? `, with the largest exposures in ${leaders}` : ''}.`;
  }

  private concentrationSentence(input: CommentaryInput): string {
    const { numberOfHoldings, topHoldings, concentration } = input;
    const led = joinList(topHoldings.slice(0, 3).map((h) => h.company));
    // With five holdings or fewer, "the five largest" is the whole portfolio.
    if (numberOfHoldings <= 5) {
      return numberOfHoldings === 1
        ? `The portfolio held one position, ${led}.`
        : `The portfolio held ${numberOfHoldings} positions, led by ${led}.`;
    }

    const top5 = roundTo(concentration.top5WeightPct * 100, 1);
    if (top5 <= 0) return '';
    const reading =
      top5 < 35
        ? 'balanced top-position concentration'
        : top5 <= 50
          ? 'moderate conviction in core holdings'
          : 'high-conviction concentration in top holdings';
    return `The five largest positions, led by ${led}, accounted for ${pct(concentration.top5WeightPct)} of portfolio value, reflecting ${reading}.`;
  }

  /** What was done in the period, from the trades themselves (see PortfolioActivity). */
  private activitySentence(input: CommentaryInput): string {
    const { newPositions, exitedPositions, addedTo, trimmed, openedAndClosed, tradeCount } = input.activity;
    if (tradeCount === 0) {
      return 'No portfolio trades were executed during the period, maintaining steady positioning.';
    }

    if (newPositions.length === 0 && exitedPositions.length === 0) {
      if (addedTo.length || trimmed.length) {
        const steps = [
          addedTo.length ? `additions to ${joinNames(addedTo, 3)}` : '',
          trimmed.length ? `reductions in ${joinNames(trimmed, 3)}` : '',
        ].filter(Boolean);
        return `Positioning was selectively adjusted among existing holdings during the period, with ${joinList(steps)}.`;
      }
      return openedAndClosed.length
        ? `Positions in ${joinNames(openedAndClosed, 3)} were opened and closed within the period.`
        : 'Positioning was selectively adjusted among existing holdings during the period.';
    }

    const bought = newPositions.length > 0 || addedTo.length > 0;
    const sold = exitedPositions.length > 0 || trimmed.length > 0;

    const lead = [
      newPositions.length
        ? `initiating ${newPositions.length === 1 ? 'a new position' : 'new positions'} in ${joinNames(newPositions)}`
        : '',
      exitedPositions.length ? `exiting ${joinNames(exitedPositions)}` : '',
    ].filter(Boolean);
    const alongside = [
      addedTo.length ? `adding to ${joinNames(addedTo, 3)}` : '',
      trimmed.length ? `trimming ${joinNames(trimmed, 3)}` : '',
    ].filter(Boolean);

    // "Rotated" claims that sales paid for purchases. With no sale, it was new money.
    const verb = bought && sold ? 'capital was rotated' : bought ? 'new capital was deployed' : 'exposure was reduced';
    return `During the period, ${verb} selectively—${lead.join(' and ')}${alongside.length ? ` while ${alongside.join(' and ')}` : ''}.`;
  }

  // ── Key points ──────────────────────────────────────────────────────────

  private keyPoints(input: CommentaryInput): string[] {
    const points: string[] = [
      input.portfolioReturn === null
        ? 'Performance could not be reliably measured this period.'
        : `Portfolio return: ${pct(input.portfolioReturn)}${
            input.benchmarkReturn !== null && input.benchmarkName
              ? ` vs. ${pct(input.benchmarkReturn)} for ${theIndex(input.benchmarkName)}`
              : ''
          }.`,
    ];
    if (input.topContributors.length > 0) points.push(`Top contributor: ${input.topContributors[0].company}.`);
    if (input.topDetractors.length > 0) points.push(`Top dragger: ${input.topDetractors[0].company}.`);
    points.push(`Cash weight: ${pct(input.cashWeight)}.`);
    return points;
  }
}
