/**
 * The parser's confidence rule (coord, after blind set 4): confidence below 1.0 always comes with at
 * least one flag telling the lead what to check, and no flag appears twice. Checked over every set C
 * ticket, the held-out and hardening inputs' styles, and a few hundred generated tickets.
 * Verify: `npm test -- confidence-rule`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseCsvRecords } from '../../eval/lib/csv';
import type { ParseInput, ParseResult } from '../../shared/intake';
import { parseSteps } from '../../src/intake/parser';
import { silentlySkipped, staleRevisions, staleSizes } from './coverage-property';

const TEAMS = ['Legal', 'Privacy', 'Security', 'Finance'];
const REVIEWERS = ['Ana', 'Ben', 'Priya', 'Sam', 'Tara', 'Fay', 'Will', 'May'];

function input(description: string, comments: string[] = [], summary = ''): ParseInput {
  return {
    summary,
    description,
    comments: comments.map((body, index) => ({ id: `c${index + 1}`, author: 'someone', created: `2027-01-0${(index % 9) + 1}T09:00:00.000Z`, body })),
    teamNames: TEAMS,
    reviewerNames: REVIEWERS,
  };
}

function expectRule(label: string, result: ParseResult, parseInput?: ParseInput): void {
  // The coverage rule: nothing about the steps is skipped silently, and no steps always says so.
  if (parseInput !== undefined) expect(silentlySkipped(parseInput, result), `${label}: skipped without a word`).toEqual([]);
  if (parseInput !== undefined) expect(staleSizes(parseInput, result), `${label}: an old size kept`).toEqual([]);
  if (parseInput !== undefined) expect(staleRevisions(parseInput, result), `${label}: an old size kept beside a revision`).toEqual([]);
  // With no steps the confidence is 0 by definition, and the screen says no steps were found.
  if (result.steps.length > 0 && result.confidence < 1) expect(result.unread.length, `${label}: confidence ${result.confidence} with nothing flagged`).toBeGreaterThan(0);
  const keys = result.unread.map((entry) => `${entry.why}|${JSON.stringify(entry.span.source)}|${entry.span.start}|${entry.span.end}`);
  expect(new Set(keys).size, `${label}: a flag appears twice`).toBe(keys.length);
}

/** A small seeded generator, so a failure always reproduces. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state / 2 ** 31;
  };
}

const DESCRIPTION_PARTS = [
  'Legal 2 days',
  'then Privacy 1 day',
  'Security 3 days',
  'Finance 1 day',
  'Legal 1 day after Privacy 1 day',
  'Privacy 1-2 days',
  'Security a few days',
  'Finance size TBD',
  'if needed, Security 1 day',
  'Privacy 1 day, only if they host data',
  'Ana only',
  'it has to be her',
  'back to Legal for one more day',
  'Legal and Privacy in parallel',
  'Legal took 5 days last time',
  '> Security 4 days',
];
const COMMENT_PARTS = [
  'Legal 3 days.',
  'Correction: Privacy 2 days.',
  'Knock a day off Security.',
  'Add a day to Finance.',
  'Please halve the Security booking.',
  'Double it.',
  'We no longer need the access review.',
  'Make that five.',
  'Use the figure I sent first.',
  'Privacy is no longer needed.',
  'Could Will in Legal take it?',
  'Security wants to trim their time.',
  'Another day on top for Legal.',
  'See OPS-12 for the history.',
];

describe('confidence below 1.0 always comes with a flag, no flag twice, and nothing about the steps skipped silently', () => {
  it('over every set C ticket', () => {
    const fixture = (path: string) => readFileSync(fileURLToPath(new URL(`../../eval/fixtures/set-c/${path}`, import.meta.url)), 'utf8');
    for (const ticket of parseCsvRecords(fixture('messy/queue-export.csv'))) {
      const parseInput = input(ticket.Description, ticket.Comments === '' ? [] : [ticket.Comments], ticket.Summary);
      expectRule(ticket.Key, parseSteps(parseInput), parseInput);
    }
  });

  it('over 400 generated tickets mixing every pattern', () => {
    const random = seeded(20261213);
    for (let index = 0; index < 400; index += 1) {
      const parts = Array.from({ length: 1 + Math.floor(random() * 4) }, () => DESCRIPTION_PARTS[Math.floor(random() * DESCRIPTION_PARTS.length)]);
      const comments = Array.from({ length: Math.floor(random() * 3) }, () => COMMENT_PARTS[Math.floor(random() * COMMENT_PARTS.length)]);
      const description = parts.join(random() < 0.5 ? ', ' : '. ') + '.';
      const parseInput = input(description, comments);
      expectRule(`#${index} ${description} | ${comments.join(' | ')}`, parseSteps(parseInput), parseInput);
    }
  });

  it('when only the summary names a step', () => {
    expectRule('summary only', parseSteps(input('Please review.', [], 'Legal 2 days for the NDA')));
  });
});
