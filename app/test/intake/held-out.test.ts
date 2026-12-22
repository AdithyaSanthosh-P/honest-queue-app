import { describe, expect, it } from 'vitest';
import type { ParseInput, ParseResult } from '../../shared/intake';
import { PARSER_CONFIDENT } from '../../shared/intake';
import { parseSteps } from '../../src/intake/parser';

/**
 * Held-out cases: written by the wave 1 reviewers (docs/reviews/wave1-review.md, L2-3 and L2-9),
 * not by the parser's author. Don't change a case here to make the parser pass it; change the
 * parser, or argue the case in the tracker.
 *
 * Honest caveat: these cases were visible while the fixes were written, so they are a regression
 * set, not a blind measure. A blind set has to come from someone who hasn't seen the parser.
 *
 * The rule each case checks: the parser reads the steps right, or it tells the lead to check
 * (confidence below PARSER_CONFIDENT, with what it couldn't read). It is never confidently wrong.
 */

const TEAMS = ['Legal', 'Privacy', 'Security', 'Finance'];
const REVIEWERS = ['Ana', 'Ben', 'Priya', 'Sam', 'Tara', 'Fay'];

interface Case {
  /** What the reviewers found. */
  name: string;
  description: string;
  comments?: string[];
  teams?: string[];
  reviewers?: string[];
  /** The right steps, in `Legal[Ana]:2>Privacy:1` form, `?` for no size. */
  right: string;
  /** `true`: right or not, the lead must be asked to check. */
  mustFlag?: boolean;
}

const CASES: Case[] = [
  { name: 'a step the text says to skip', description: 'Privacy 1 day. Skip Legal 2 days.', right: 'Privacy:1', mustFlag: true },
  {
    name: 'a comment about past work',
    description: 'Legal 1 day, then Privacy 1 day.',
    comments: ['Last time Privacy took 5 days.'],
    right: 'Legal:1>Privacy:1',
  },
  { name: 'steps done in parallel', description: 'Legal 2 days and Privacy 1 day, in parallel.', right: 'Legal:2>Privacy:1', mustFlag: true },
  {
    name: '"will" is not the reviewer Will',
    description: 'Legal 2 days, will only need a quick look.',
    reviewers: [...REVIEWERS, 'Will', 'May'],
    right: 'Legal:2',
  },
  {
    name: '"may" is not the reviewer May',
    description: 'Privacy 1 day, may only need a skim.',
    reviewers: [...REVIEWERS, 'Will', 'May'],
    right: 'Privacy:1',
  },
  { name: '"3D model" is not three days', description: 'Security review of the 3D model, 2 days.', right: 'Security:2' },
  { name: 'a range with a dash', description: 'Legal 1-2 days.', right: 'Legal:?', mustFlag: true },
  { name: 'a range with "or"', description: 'Legal 2 or 3 days.', right: 'Legal:?', mustFlag: true },
  { name: '"a day or two"', description: 'Legal, a day or two.', right: 'Legal:?', mustFlag: true },
  { name: 'an implausible size', description: 'Legal 400 days.', right: 'Legal:?', mustFlag: true },
  {
    name: 'the team IT is not every "it"',
    description: 'Legal 1 day; it should be quick, then it can go.',
    teams: [...TEAMS, 'IT'],
    right: 'Legal:1',
  },
  { name: 'the team IT, written as IT', description: 'IT 2 days, then Legal 1 day.', teams: [...TEAMS, 'IT'], right: 'IT:2>Legal:1' },
  { name: '"a legal question" is not a Legal step', description: 'Privacy 1 day. Also a legal question about the logo.', right: 'Privacy:1' },
  {
    name: 'A after B after C',
    description: 'Legal 1 day after Privacy 1 day after Security 1 day.',
    right: 'Security:1>Privacy:1>Legal:1',
  },
];

function notation(result: ParseResult): string {
  return result.steps
    .map((step) => `${step.team}${step.reviewer === null ? '' : `[${step.reviewer}]`}:${step.days ?? '?'}`)
    .join('>');
}

function run(testCase: Case): ParseResult {
  const input: ParseInput = {
    summary: '',
    description: testCase.description,
    comments: (testCase.comments ?? []).map((body, index) => ({ id: `c${index}`, author: '', created: '', body })),
    teamNames: testCase.teams ?? TEAMS,
    reviewerNames: testCase.reviewers ?? REVIEWERS,
  };
  return parseSteps(input);
}

describe('held-out cases: right, or flagged for the lead; never confidently wrong', () => {
  it.each(CASES.map((testCase) => [testCase.name, testCase] as const))('%s', (_name, testCase) => {
    const result = run(testCase);
    const flagged = result.confidence < PARSER_CONFIDENT && result.unread.length > 0;
    if (testCase.mustFlag === true) expect(flagged, `${notation(result)} at ${result.confidence}`).toBe(true);
    if (!flagged) expect(notation(result)).toBe(testCase.right);
    // A flagged result may leave a step out, but never states a size the text didn't give.
    const allowed = new Set(testCase.right.split('>'));
    for (const step of notation(result).split('>').filter((part) => part !== '')) {
      if (!step.endsWith(':?')) expect(allowed.has(step), `${step} is not in ${testCase.right}`).toBe(true);
    }
  });
});
