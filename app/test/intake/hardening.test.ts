import { describe, expect, it } from 'vitest';
import type { ParseInput, ParseResult } from '../../shared/intake';
import { PARSER_CONFIDENT } from '../../shared/intake';
import { parseSteps } from '../../src/intake/parser';
import { silentlySkipped, staleRevisions, staleSizes } from './coverage-property';

/**
 * Parser hardening (lane L2, after blind set 3). Coord shared only the PATTERNS the blind set
 * caught, not its tickets; every case below is written fresh, in my own words, to avoid fitting
 * that set. The rule is the same as the held-out set's: right, or flagged for the lead (confidence
 * below PARSER_CONFIDENT with something it couldn't read); never confidently wrong.
 */

const TEAMS = ['Legal', 'Privacy', 'Security', 'Finance'];
const REVIEWERS = ['Ana', 'Ben', 'Priya', 'Sam', 'Tara', 'Fay', 'Will', 'May'];

interface Case {
  pattern: number;
  name: string;
  description: string;
  comments?: string[];
  /** The right steps, `Legal[Ana]:2>Privacy:1`, `?` for no size. */
  right: string;
  /** Right or not, the lead must be asked to check. */
  mustFlag?: boolean;
  /** Must be right and NOT flagged: nothing in it is about the steps (noise check). */
  clean?: boolean;
}

const CASES: Case[] = [
  // 1. Quoted email history is not this request's text.
  {
    pattern: 1,
    name: 'a reply quoting an older email with ">" lines',
    description: 'Please review the vendor contract: Legal 2 days.\n\n> Earlier thread:\n> Security 4 days and Finance 1 day for the old version.',
    right: 'Legal:2',
  },
  {
    pattern: 1,
    name: '"On <date>, X wrote:" starts quoted history',
    description: 'Legal 1 day for the renewal.\n\nOn Tue, 3 Nov 2026 at 10:12, Mark Hill wrote:\nWe will need Privacy 3 days and Security 2 days.',
    right: 'Legal:1',
  },
  {
    pattern: 1,
    name: 'an Outlook "From: / Sent:" block below the new text',
    description: 'Finance 1 day, then Legal 1 day.\n\nFrom: Dana Ortiz\nSent: Monday, 2 November 2026 09:14\nTo: Contracts\nSubject: RE: NDA\n\nPrivacy 2 days please.',
    right: 'Finance:1>Legal:1',
  },
  {
    pattern: 1,
    name: '"-----Original Message-----" and everything after it',
    description: 'Security 2 days.\n-----Original Message-----\nLegal 5 days was what we said before.',
    right: 'Security:2',
  },
  // 2. A withdrawal that names the work, not the team.
  {
    pattern: 2,
    name: 'a comment withdraws the work by its subject',
    description: 'Legal 2 days for the contract, then Security 1 day for the access review.',
    comments: ['Update: we no longer need the access review, the vendor withdrew that module.'],
    right: 'Legal:2',
    mustFlag: true,
  },
  {
    pattern: 2,
    name: '"scrap the X part" by subject',
    description: 'Privacy 1 day for the laptop rollout, Finance 2 days for the budget sign-off.',
    comments: ['Scrap the laptop part, IT handles that now.'],
    right: 'Finance:2',
    mustFlag: true,
  },
  // 3. Corrections by arithmetic or relative words.
  {
    pattern: 3,
    name: '"halve" a booking',
    description: 'Legal 2 days, Security 4 days.',
    comments: ['Please halve the Security booking, the scope shrank.'],
    right: 'Legal:2>Security:2',
    mustFlag: true,
  },
  {
    pattern: 3,
    name: '"double it" after naming the team',
    description: 'Privacy 1 day.',
    comments: ['Privacy says the DPIA is bigger than expected, so double it.'],
    right: 'Privacy:2',
    mustFlag: true,
  },
  {
    pattern: 3,
    name: '"one more day for Legal"',
    description: 'Legal 1 day, then Finance 1 day.',
    comments: ['We need one more day for Legal.'],
    right: 'Legal:2>Finance:1',
  },
  {
    pattern: 3,
    name: 'a relative change it cannot work out is not ignored',
    description: 'Security 3 days.',
    comments: ['Security wants to trim their time a bit.'],
    right: 'Security:?',
    mustFlag: true,
  },
  // 4. A newer size it can't read must not leave the old number standing.
  {
    pattern: 4,
    name: 'a newer, unreadable size for the same step drops the old number',
    description: 'Finance 2 days.',
    comments: ['Finance now say somewhere between 3 and 5 days, not sure yet.'],
    right: 'Finance:?',
    mustFlag: true,
  },
  {
    pattern: 4,
    name: 'size now "TBC" for a step that had one',
    description: 'Legal 3 days, Privacy 1 day.',
    comments: ['Legal size is TBC now that the scope changed.'],
    right: 'Legal:?>Privacy:1',
    mustFlag: true,
  },
  // 5. Conditional steps.
  {
    pattern: 5,
    name: '"if X, then Privacy needs a day" is not a booked step',
    description: 'Legal 1 day. If the feed contains customer emails, Privacy needs 1 day.',
    right: 'Legal:1',
    mustFlag: true,
  },
  {
    pattern: 5,
    name: 'a condition after the step: "Security 2 days, only if ..."',
    description: 'Finance 1 day. Security 2 days, only if the supplier hosts our data.',
    right: 'Finance:1',
    mustFlag: true,
  },
  // 6. Tables: every row read, or the unread ones flagged; a repeat visit is its own step.
  {
    pattern: 6,
    name: 'a pipe table with a days column, including a return to Legal',
    description: 'Plan:\n| Team | Days |\n|---|---|\n| Legal | 2 |\n| Privacy | 1 |\n| Legal | 1 |',
    right: 'Legal:2>Privacy:1>Legal:1',
  },
  {
    pattern: 6,
    name: 'a list with the days after a dash',
    description: 'Steps:\n- Security - 3\n- Finance - 1',
    right: 'Security:3>Finance:1',
  },
  // 7. A reviewer named by pronoun.
  {
    pattern: 7,
    name: '"her personally" with exactly one named person before',
    description: 'Privacy 1 day. Priya knows this supplier, so it should be her personally.',
    right: 'Privacy[Priya]:1',
  },
  {
    pattern: 7,
    name: 'a pronoun with two possible people is flagged, not guessed',
    description: 'Legal 2 days. Ana and Ben both worked on the last one; he should do it.',
    right: 'Legal:2',
    mustFlag: true,
  },
  // 8. Number words in other languages: flag, never guess.
  {
    pattern: 8,
    name: 'Hindi number words in Latin script',
    description: 'Legal do din, phir Privacy teen din.',
    right: 'Legal:?>Privacy:?',
    mustFlag: true,
  },
  // Round 2, after blind set 4 (patterns only, my own wording).
  // 9. A reviewer whose name is also an English word.
  {
    pattern: 9,
    name: '"Could Will in Legal ..." names Will on the Legal step',
    description: 'Legal 2 days, then Finance 1 day. Could Will in Legal take this one?',
    right: 'Legal[Will]:2>Finance:1',
  },
  {
    pattern: 9,
    name: '"May from Privacy" names May',
    description: 'Privacy 1 day. May from Privacy has the context.',
    right: 'Privacy[May]:1',
  },
  // 10. "Knock a day off", "add a day", "one less day".
  {
    pattern: 10,
    name: '"knock a day off" the Security step',
    description: 'Legal 1 day, Security 3 days.',
    comments: ['Knock a day off Security, the pen test is smaller.'],
    right: 'Legal:1>Security:2',
  },
  {
    pattern: 10,
    name: '"one less day for Privacy"',
    description: 'Privacy 2 days.',
    comments: ['Actually one less day for Privacy.'],
    right: 'Privacy:1',
  },
  {
    pattern: 10,
    name: '"add a day to Finance"',
    description: 'Finance 1 day, then Legal 1 day.',
    comments: ['Add a day to Finance please.'],
    right: 'Finance:2>Legal:1',
  },
  {
    pattern: 10,
    name: 'taking a day off a one-day step leaves no size, never the old one',
    description: 'Legal 1 day.',
    comments: ['Knock a day off Legal.'],
    right: 'Legal:?',
    mustFlag: true,
  },
  // 11. A correction of a correction: the last word wins, back-references resolve.
  {
    pattern: 11,
    name: '"make that five" then "use the figure I sent first"',
    description: 'Security 3 days.',
    comments: ['Security: make that five.', 'Sorry, ignore that, use the figure I sent first.'],
    right: 'Security:3',
    mustFlag: true,
  },
  {
    pattern: 11,
    name: 'two corrections in a row: the last one counts',
    description: 'Legal 2 days.',
    comments: ['Correction: Legal 4 days.', 'Correction again: Legal 3 days.'],
    right: 'Legal:3',
    mustFlag: true,
  },
  // 12. A pronoun with the name in another comment.
  {
    pattern: 12,
    name: '"it has to be her" in a comment, the one named person in the description',
    description: 'Privacy 1 day. Priya drafted the DPIA.',
    comments: ['For the Privacy part it has to be her.'],
    right: 'Privacy[Priya]:1',
  },
  // 13. The coverage rule (after blind set 5): every team, number, size-change word, name, pronoun and
  // table row is used by a step or flagged; an empty answer is always flagged.
  {
    pattern: 13,
    name: 'a size change with no "day" in it is flagged, not skipped',
    description: 'Security 3 days.',
    comments: ['Knock one off for Security, most of the scope was covered in the last audit.'],
    right: 'Security:2',
    mustFlag: true,
  },
  {
    pattern: 13,
    name: '"her" with no one named is flagged',
    description: 'Legal 1 day. We will need her signature on the final version.',
    right: 'Legal:1',
    mustFlag: true,
  },
  {
    pattern: 13,
    name: 'a three-row table keeps every row',
    description: 'Steps:\n| Team | Days |\n|---|---|\n| Legal | 2 |\n| Privacy | 1 |\n| Finance | 1 |',
    right: 'Legal:2>Privacy:1>Finance:1',
    mustFlag: true,
  },
  {
    pattern: 13,
    name: 'the only step is in quoted email: flagged, never an empty quiet answer',
    description: 'See below, thanks.\n\nOn Mon, 4 Jan 2027 at 09:12, Dana wrote:\n> Finance 2 days for the budget check.',
    right: 'Finance:2',
    mustFlag: true,
  },
  {
    pattern: 13,
    name: 'no steps at all is flagged',
    description: 'Can someone take a look at this when there is time?',
    right: '',
    mustFlag: true,
  },
  {
    pattern: 13,
    name: '"this one" is not a number',
    description: 'Legal 2 days. Ana knows this one well, so Ana only.',
    right: 'Legal[Ana]:2',
  },
  // 14. The final round (after blind set 6): a flag touching a size never leaves the old size; a
  // cancellation by team or subject is flagged and, when it names one step, applied; less noise.
  {
    pattern: 14,
    name: '"add that day back" leaves no stale size',
    description: 'Legal 2 days, Security 2 days.',
    comments: ['Knock a day off Security.', 'Actually add that day back for Security, the scope grew again.'],
    right: 'Legal:2>Security:2',
    mustFlag: true,
  },
  {
    pattern: 14,
    name: 'a day off a step named by its subject',
    description: 'Security 3 days for the pen test, then Legal 1 day.',
    comments: ['Knock a day off the pen test, the scope shrank.'],
    right: 'Security:2>Legal:1',
    mustFlag: true,
  },
  {
    pattern: 14,
    name: '"no need for the Privacy check after all"',
    description: 'Legal 1 day, then Privacy 1 day for the DPIA.',
    comments: ['No need for the Privacy check after all.'],
    right: 'Legal:1',
    mustFlag: true,
  },
  {
    pattern: 14,
    name: '"the DPIA can be dropped"',
    description: 'Privacy 1 day for the DPIA, then Finance 1 day.',
    comments: ['The DPIA can be dropped, the vendor already has one on file.'],
    right: 'Finance:1',
    mustFlag: true,
  },
  {
    pattern: 14,
    name: '"skip the vendor review" by subject',
    description: 'Legal 2 days for the contract, Security 1 day for the vendor review.',
    comments: ['We can skip the vendor review this time.'],
    right: 'Legal:2',
    mustFlag: true,
  },
  {
    pattern: 14,
    name: 'a sentence with no team, number, person or size word is not flagged',
    description: 'Legal 2 days. Thanks a lot, we really appreciate the quick turnaround!',
    comments: ['We had to cut costs this quarter, so this deal matters.'],
    right: 'Legal:2',
    clean: true,
  },
  // 15. After blind set 7 (bug fixes only; the parser is frozen after this).
  {
    pattern: 15,
    name: 'a revised total it cannot tie to one step leaves no old size',
    description: 'Legal 5 days, Privacy 1 day.',
    comments: ['On reflection the review should be three days altogether.'],
    right: 'Legal:3>Privacy:1',
    mustFlag: true,
  },
  {
    pattern: 15,
    name: '"once Ben signs off" is a dependency, not the Legal reviewer',
    description: 'Privacy 1 day, then Legal 2 days once Ben signs off.',
    right: 'Privacy:1>Legal:2',
    mustFlag: true,
  },
  {
    pattern: 15,
    name: '"after Priya approves" is not a reviewer for the step it follows',
    description: 'Legal 2 days after Priya approves the DPIA, then Finance 1 day.',
    right: 'Legal:2>Finance:1',
    mustFlag: true,
  },
  // Already safe: keep them safe.
  { pattern: 0, name: 'a range stays flagged', description: 'Legal 2-3 days.', right: 'Legal:?', mustFlag: true },
  { pattern: 0, name: 'a deadline is not a size', description: 'Legal 1 day; we need it back by 15 January.', right: 'Legal:1' },
  { pattern: 0, name: 'a retention period is not a size', description: 'Privacy 1 day. Data is kept for 30 days after the contract ends.', right: 'Privacy:1', mustFlag: true },
];

function notation(result: ParseResult): string {
  return result.steps.map((step) => `${step.team}${step.reviewer === null ? '' : `[${step.reviewer}]`}:${step.days ?? '?'}`).join('>');
}

function runInput(testCase: Case): ParseInput {
  return {
    summary: '',
    description: testCase.description,
    comments: (testCase.comments ?? []).map((body, index) => ({ id: `c${index}`, author: '', created: '', body })),
    teamNames: TEAMS,
    reviewerNames: REVIEWERS,
  };
}

function run(testCase: Case): ParseResult {
  return parseSteps(runInput(testCase));
}

type Verdict = 'right' | 'flagged' | 'confidently wrong';
function verdict(testCase: Case): Verdict {
  const result = run(testCase);
  const flagged = result.confidence < PARSER_CONFIDENT && result.unread.length > 0;
  if (flagged) return 'flagged';
  if (testCase.mustFlag) return 'confidently wrong';
  return notation(result) === testCase.right ? 'right' : 'confidently wrong';
}

describe('parser hardening: right, or flagged for the lead; never confidently wrong', () => {
  it('reports the score', () => {
    const tally = { right: 0, flagged: 0, 'confidently wrong': 0 };
    for (const testCase of CASES) {
      tally[verdict(testCase)] += 1;
    }
    console.log(`[parser hardening] ${CASES.length} cases: ${tally.right} right, ${tally.flagged} flagged, ${tally['confidently wrong']} confidently wrong`);
  });

  it.each(CASES.map((testCase) => [`${testCase.pattern}. ${testCase.name}`, testCase] as const))('%s', (_name, testCase) => {
    const result = run(testCase);
    const flagged = result.confidence < PARSER_CONFIDENT && result.unread.length > 0;
    if (testCase.mustFlag) expect(flagged, `${notation(result)} at ${result.confidence}`).toBe(true);
    if (testCase.clean) expect([flagged, notation(result)], result.unread.map((entry) => entry.span.text).join(' | ')).toEqual([false, testCase.right]);
    // The coverage rule, checked apart from the parser's code: nothing about the steps skipped silently.
    expect(silentlySkipped(runInput(testCase), result)).toEqual([]);
    // A flag that changes a size never leaves the old one (final round).
    expect(staleSizes(runInput(testCase), result)).toEqual([]);
    expect(staleRevisions(runInput(testCase), result)).toEqual([]);
    // Rule: less than full confidence always comes with something for the lead to check.
    if (result.steps.length > 0 && result.confidence < 1) expect(result.unread.length, `confidence ${result.confidence} with nothing flagged`).toBeGreaterThan(0);
    // No flag twice.
    const keys = result.unread.map((entry) => `${entry.why}|${JSON.stringify(entry.span.source)}|${entry.span.start}|${entry.span.end}`);
    expect(new Set(keys).size).toBe(keys.length);
    if (!flagged) expect(notation(result)).toBe(testCase.right);
    // Flagged or not, never a size the text didn't give: every sized step is in the right answer.
    const allowed = new Set(testCase.right.split('>'));
    for (const step of notation(result).split('>').filter((part) => part !== '' && !part.endsWith(':?'))) {
      expect(allowed.has(step), `${step} is not in ${testCase.right}`).toBe(true);
    }
  });
});
