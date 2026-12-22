/**
 * The coverage rule as a property, written apart from the parser's own code (coord, after blind set 5):
 * every sentence or table row that names a team or gives days must overlap a step's quote or a flag's
 * quote, and an answer with no steps always carries a flag. Used by confidence-rule.test.ts (set C and
 * 400 generated tickets) and hardening.test.ts (every case).
 */
import type { ParseInput, ParseResult } from '../../shared/intake';
import { MAX_TEXT_LENGTH } from '../../src/intake/parser';

const DAYS = /\d+(?:[.,]\d+)?\s*(?:-\s*)?(?:days?|d|weeks?|w)(?![a-z])/iu;

/** Every sentence or table row of every text that matters to the steps but that nothing quotes. */
export function silentlySkipped(input: ParseInput, result: ParseResult): string[] {
  const teams = new RegExp(`(?<![\\p{L}])(?:${input.teamNames.map((name) => name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|')})(?![\\p{L}])`, 'iu');
  const quotes = [...result.steps.flatMap((step) => step.spans), ...result.unread.map((entry) => entry.span)];
  const texts = [
    { source: JSON.stringify({ kind: 'description' }), text: input.description },
    ...input.comments.map((comment) => ({ source: JSON.stringify({ kind: 'comment', commentId: comment.id }), text: comment.body })),
  ];
  const skipped: string[] = [];
  for (const { source, text } of texts) {
    const read = text.slice(0, MAX_TEXT_LENGTH);
    for (const piece of read.matchAll(/[^.!?\n]+/gu)) {
      const words = piece[0];
      if (!teams.test(words) && !DAYS.test(words)) continue;
      const start = piece.index;
      const end = start + words.length;
      const quoted = quotes.some((quote) => JSON.stringify(quote.source) === source && quote.start < end && start < quote.end);
      if (!quoted) skipped.push(words.trim());
    }
  }
  if (result.steps.length === 0 && result.unread.length === 0) skipped.push('(no steps, and no flag)');
  return skipped;
}

const CHANGE = /(?<![\p{L}])(?:knock|add|added|less|fewer|more|extra|halve|halved|double|doubled|triple|trim|cut|reduce|extend|shorten)(?![\p{L}])/iu;

/**
 * Final round (coord, after blind set 6): a flag that changes a step's size never leaves the old size.
 * For every flag holding a size-change word with exactly one of the desk's teams in the same clause,
 * each step of that team has no size, or quotes that very flag (the change was applied).
 */
export function staleSizes(input: ParseInput, result: ParseResult): string[] {
  const stale: string[] = [];
  for (const flag of result.unread) {
    for (const clause of flag.span.text.split(/[,.;!?\n]/u)) {
      if (!CHANGE.test(clause)) continue;
      const named = input.teamNames.filter((team) => new RegExp(`(?<![\\p{L}])${team}(?![\\p{L}])`, 'iu').test(clause));
      if (named.length !== 1) continue;
      for (const step of result.steps.filter((candidate) => candidate.team === named[0])) {
        const applied = step.spans.some((quote) => JSON.stringify(quote.source) === JSON.stringify(flag.span.source) && quote.start === flag.span.start && quote.end === flag.span.end);
        if (step.days !== null && !applied) stale.push(`${step.team}:${step.days} kept despite "${flag.span.text}"`);
      }
    }
  }
  return stale;
}

const SIZE_IN = /(?<![\p{L}\d])(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:more\s+|working\s+|full\s+)?(?:days?|weeks?)(?![\p{L}])/iu;
const NUMBERS: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const CONTEXT = /(?<![\p{L}])(?:took|last\s+time|previously|used\s+to)(?![\p{L}])|[A-Z][A-Z0-9]+-\d+/u;

/**
 * Widened after blind set 7: a size in a flagged comment is applied, or leaves no other size behind.
 * For a clause naming one team, that team's steps have no size, the new size, or quote the flag.
 * For a clause naming no team, the flag is quoted by a step (applied), or no step keeps a size that
 * differs from the new one. Past work and other tickets are context, not revisions.
 */
export function staleRevisions(input: ParseInput, result: ParseResult): string[] {
  const stale: string[] = [];
  for (const flag of result.unread) {
    if (flag.span.source.kind !== 'comment' || flag.why === 'team-unknown' || CONTEXT.test(flag.span.text)) continue;
    const quoted = (step: ParseResult['steps'][number]) =>
      step.spans.some((quote) => JSON.stringify(quote.source) === JSON.stringify(flag.span.source) && quote.start <= flag.span.start && flag.span.end <= quote.end);
    for (const clause of flag.span.text.split(/[,.;!?\n]/u)) {
      const size = SIZE_IN.exec(clause);
      if (size === null) continue;
      const days = /^\d+$/u.test(size[1]) ? Number(size[1]) : NUMBERS[size[1].toLowerCase()];
      const named = input.teamNames.filter((team) => new RegExp(`(?<![\\p{L}])${team}(?![\\p{L}])`, 'iu').test(clause));
      if (named.length > 1) continue;
      const steps = named.length === 1 ? result.steps.filter((step) => step.team === named[0]) : result.steps;
      if (named.length === 0 && steps.some(quoted)) continue;
      for (const step of steps) {
        if (step.days !== null && step.days !== days && !quoted(step)) stale.push(`${step.team}:${step.days} kept beside "${flag.span.text}"`);
      }
    }
  }
  return stale;
}
