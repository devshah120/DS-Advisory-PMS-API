import { Market } from '../../common/market-scope';
import { theIndex, roundTo } from '../prose';
import { IndicatorCode, MacroHighlight, MacroMove, MacroSentiment, MacroSnapshot } from './macro.types';

/**
 * The first draft of a period's market commentary, written only from measured
 * moves. It states what moved and, where the reading is not in dispute, what
 * that means for a portfolio. It never says why something moved: the cause is
 * news, and news is the advisor's to add.
 *
 * An indicator that could not be measured is left out. With none at all there
 * is no draft, and the pack prints no section.
 */

/** Below these a move is "little changed": a direction would be read as a trend. */
const FLAT_BPS = 10;
const FLAT_PCT = 1;

const pctMove = (m: MacroMove) => roundTo((m.end / m.start - 1) * 100, 1);
const signOf = (n: number, flat: number) => (Math.abs(n) < flat ? 0 : Math.sign(n));

const level = (n: number, decimals: number) =>
  n.toLocaleString('en-US', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

const good = (sign: number): MacroSentiment => (sign > 0 ? 'positive' : sign < 0 ? 'negative' : 'neutral');

/** "rose 4.2% to $80.93 a barrel" */
function moved(m: MacroMove, to: string): string {
  const change = pctMove(m);
  if (signOf(change, FLAT_PCT) === 0) return `was little changed at ${to}`;
  return `${change > 0 ? 'rose' : 'fell'} ${Math.abs(change).toFixed(1)}% to ${to}`;
}

/** "fell from 5.29% to 5.03%, a move of 26 basis points" */
function rateMoved(m: MacroMove): { words: string; sign: number } {
  const start = roundTo(m.start, 2);
  const end = roundTo(m.end, 2);
  // From the printed figures, so the reader's own subtraction agrees.
  const bps = Math.round((end - start) * 100);
  const sign = signOf(bps, FLAT_BPS);
  return sign === 0
    ? { words: `was little changed at ${end.toFixed(2)}%`, sign }
    : {
        words: `${sign > 0 ? 'rose' : 'fell'} from ${start.toFixed(2)}% to ${end.toFixed(2)}%, a move of ${Math.abs(bps)} basis points`,
        sign,
      };
}

function rates(fed: MacroMove | undefined, tenYear: MacroMove | undefined, market: Market): MacroHighlight | null {
  if (!fed && !tenYear) return null;
  const sentences: string[] = [];
  let sign = 0;
  if (fed) {
    const f = rateMoved(fed);
    sentences.push(`The effective federal funds rate ${f.words}.`);
    sign = f.sign;
  }
  if (tenYear) {
    const t = rateMoved(tenYear);
    sentences.push(`The US 10-year Treasury yield ${t.words}.`);
    sign = t.sign || sign;
    if (t.sign < 0) sentences.push('Lower yields support bond prices and equity valuations.');
    if (t.sign > 0) sentences.push('Higher yields weigh on bond prices and equity valuations.');
  }
  return {
    title: market === 'INDIA' ? 'Global Rates' : 'Rates & Monetary Policy',
    body: sentences.join(' '),
    // Falling rates are the good direction.
    sentiment: good(-sign),
  };
}

function commodities(oil: MacroMove | undefined, gold: MacroMove | undefined): MacroHighlight | null {
  if (!oil && !gold) return null;
  const parts = [
    oil ? `WTI crude oil ${moved(oil, `$${level(oil.end, 2)} a barrel`)}` : '',
    gold ? `gold ${moved(gold, `$${level(gold.end, 0)} an ounce`)}` : '',
  ].filter(Boolean);
  const joined = parts.join(', while ');
  const sentences = [`${joined.charAt(0).toUpperCase()}${joined.slice(1)}.`];
  const sign = oil ? signOf(pctMove(oil), FLAT_PCT) : 0;
  if (sign < 0) sentences.push('Cheaper energy eases input costs and inflation pressure.');
  if (sign > 0) sentences.push('Dearer energy adds to input costs and inflation pressure.');
  return { title: 'Commodities & Energy', body: sentences.join(' '), sentiment: good(-sign) };
}

function equities(index: MacroMove | undefined): MacroHighlight | null {
  if (!index) return null;
  const change = pctMove(index);
  const sign = signOf(change, FLAT_PCT);
  const name = theIndex(index.label);
  const subject = `${name.charAt(0).toUpperCase()}${name.slice(1)} index`;
  return {
    title: 'Equity Markets',
    body:
      sign === 0
        ? `${subject} was little changed over the period, ending at ${level(index.end, 0)}.`
        : `${subject} ${sign > 0 ? 'gained' : 'lost'} ${Math.abs(change).toFixed(1)}% over the period, moving from ${level(index.start, 0)} to ${level(index.end, 0)}.`,
    sentiment: good(sign),
  };
}

function currency(usdInr: MacroMove | undefined): MacroHighlight | null {
  if (!usdInr) return null;
  const change = pctMove(usdInr);
  const sign = signOf(change, FLAT_PCT);
  return {
    title: 'Currency',
    body:
      sign === 0
        ? `The rupee was little changed against the US dollar, with USD/INR at ${level(usdInr.end, 2)}.`
        : `The rupee ${sign > 0 ? 'weakened' : 'strengthened'} against the US dollar, as USD/INR moved from ${level(usdInr.start, 2)} to ${level(usdInr.end, 2)}, a ${Math.abs(change).toFixed(1)}% ${sign > 0 ? 'rise' : 'fall'}.`,
    // A stronger rupee is what an Indian investor's purchasing power wants.
    sentiment: good(-sign),
  };
}

export function draftHighlights(snapshot: MacroSnapshot, market: Market): MacroHighlight[] {
  const by = new Map<IndicatorCode, MacroMove>(snapshot.moves.map((m) => [m.code, m]));
  return [
    rates(by.get('FED_FUNDS'), by.get('US10Y'), market),
    commodities(by.get('WTI'), by.get('GOLD')),
    equities(by.get('BENCHMARK')),
    market === 'INDIA' ? currency(by.get('USDINR')) : null,
  ].filter((h): h is MacroHighlight => h !== null);
}
