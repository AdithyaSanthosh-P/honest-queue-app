import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseCsvRecords } from '../../eval/lib/csv';
import { formatSteps, parseSteps as parseNotation } from '../../eval/lib/notation';
import type { ParseInput, ParseResult } from '../../shared/intake';
import { PARSER_CONFIDENT } from '../../shared/intake';
import { MAX_TEXT_LENGTH, parseSteps } from '../../src/intake/parser';
import { headroom, slowdown } from '../support/machine-speed';

const TEAMS = ['Legal', 'Privacy', 'Security', 'Finance'];
const REVIEWERS = ['Ana', 'Ben', 'Priya', 'Sam', 'Tara', 'Fay'];

function fixture(path: string): string {
  return readFileSync(fileURLToPath(new URL(`../../eval/fixtures/set-c/${path}`, import.meta.url)), 'utf8');
}

/** Builds the parser's input from plain text, with the set C desk's teams and reviewers. */
function input(description: string, ...comments: string[]): ParseInput {
  return {
    summary: '',
    description,
    comments: comments.map((body, index) => ({
      id: `c${index + 1}`,
      author: 'someone',
      created: `2027-01-0${index + 1}T09:00:00.000Z`,
      body,
    })),
    teamNames: TEAMS,
    reviewerNames: REVIEWERS,
  };
}

/** The steps in the test sets' short notation, `Legal[Ana]:2>Privacy:1`, with `?` for a missing size. */
function notation(result: ParseResult): string {
  return result.steps
    .map((step) => `${step.team}${step.reviewer === null ? '' : `[${step.reviewer}]`}:${step.days ?? '?'}`)
    .join('>');
}

/** Each quoted piece of evidence must be exactly the text at its offsets. */
function expectSpansTrue(parseInput: ParseInput, result: ParseResult): void {
  const textOf = (source: ParseResult['unread'][number]['span']['source']): string => {
    if (source.kind === 'summary') return parseInput.summary;
    if (source.kind === 'description') return parseInput.description;
    const comment = parseInput.comments.find((candidate) => candidate.id === source.commentId);
    if (comment === undefined) throw new Error(`no comment ${source.commentId}`);
    return comment.body;
  };
  const spans = [...result.steps.flatMap((step) => step.spans), ...result.unread.map((entry) => entry.span)];
  for (const span of spans) {
    expect(span.end).toBeGreaterThan(span.start);
    expect(textOf(span.source).slice(span.start, span.end)).toBe(span.text);
  }
  for (const step of result.steps) expect(step.spans.length).toBeGreaterThan(0);
}

// ---------------------------------------------------------------- set C: the real tickets

describe('set C: the 21 tickets in the queue export', () => {
  const tickets = parseCsvRecords(fixture('messy/queue-export.csv'));
  const truth = new Map(parseCsvRecords(fixture('requests.csv')).map((row) => [row.request_id, row.steps]));
  const hazards = JSON.parse(fixture('messy/hazards.json')) as {
    excluded: Record<string, string>;
    no_estimate: string[];
  };
  const parsed = new Map(
    tickets.map((ticket) => {
      const parseInput: ParseInput = {
        ...input(ticket.Description, ...(ticket.Comments === '' ? [] : [ticket.Comments])),
        summary: ticket.Summary,
      };
      return [ticket.Key, { parseInput, result: parseSteps(parseInput) }];
    }),
  );

  it('the export has 21 tickets: 18 real ones in the tidy truth, and 3 traps', () => {
    expect(tickets).toHaveLength(21);
    expect(truth.size).toBe(18);
    const traps = [...Object.keys(hazards.excluded), ...hazards.no_estimate].sort();
    expect(traps).toEqual(['DESK-421', 'DESK-433', 'DESK-440']);
    expect(tickets.filter((ticket) => !truth.has(ticket.Key)).map((ticket) => ticket.Key).sort()).toEqual(traps);
  });

  it('all 18 real tickets parse to the sealed tidy truth', () => {
    const wrong: string[] = [];
    for (const [key, steps] of truth) {
      const { result } = parsed.get(key) as { result: ParseResult };
      const expected = formatSteps(parseNotation(steps));
      if (notation(result) !== expected) wrong.push(`${key}: expected ${expected}, read ${notation(result)}`);
    }
    console.log(`set C: ${truth.size - wrong.length}/${truth.size} tickets parse to the tidy truth`);
    expect(wrong).toEqual([]);
  });

  it('and with nothing left over that the parser could not read', () => {
    for (const key of truth.keys()) {
      const { result } = parsed.get(key) as { result: ParseResult };
      // Round 2 rule: a ticket a comment changed (DESK-388) points the lead at that comment, and only at it.
      const evidence = new Set(result.steps.flatMap((step) => step.spans.map((quote) => JSON.stringify(quote))));
      const leftOver = result.unread.filter((entry) => !evidence.has(JSON.stringify(entry.span)));
      expect([key, leftOver]).toEqual([key, []]);
    }
    expect((parsed.get('DESK-388') as { result: ParseResult }).result.unread.length).toBeGreaterThan(0);
  });

  it('the unsized ticket returns "size missing", not a guess', () => {
    const { result } = parsed.get('DESK-440') as { result: ParseResult };
    expect(notation(result)).toBe('Legal:1>Security:?');
    expect(result.steps[1].days).toBeNull();
    expect(result.unread).toHaveLength(1);
    expect(result.unread[0]).toMatchObject({ why: 'size-missing', span: { text: 'size TBD' } });
    expect(result.confidence).toBeLessThan(PARSER_CONFIDENT);
  });

  it('the withdrawn and the duplicate ticket parse, and point at the comment that says so', () => {
    const withdrawn = parsed.get('DESK-421')?.result as ParseResult;
    expect(notation(withdrawn)).toBe('Legal:2');
    expect(withdrawn.unread).toEqual([
      expect.objectContaining({
        why: 'unclear',
        span: expect.objectContaining({ text: 'withdrew this on Saturday, no longer needed' }),
      }),
    ]);
    expect(withdrawn.confidence).toBeLessThan(PARSER_CONFIDENT);

    const duplicate = parsed.get('DESK-433')?.result as ParseResult;
    expect(notation(duplicate)).toBe('Legal:2');
    expect(duplicate.unread.map((entry) => entry.span.text)).toEqual(['duplicate of DESK-401 - same document']);
    expect(duplicate.confidence).toBeLessThan(PARSER_CONFIDENT);
  });

  it('the corrections come from the comments, quoted', () => {
    const hooli = parsed.get('DESK-388')?.result as ParseResult;
    expect(notation(hooli)).toBe('Security:3>Legal:1');
    expect(hooli.steps[0].spans.map((span) => [span.source.kind, span.text])).toEqual([
      ['description', 'Security to review scope (2 days'],
      ['comment', '3 days of Security'],
    ]);

    const umbrella = parsed.get('DESK-377')?.result as ParseResult;
    expect(notation(umbrella)).toBe('Legal[Ana]:2>Privacy:1');
    expect(umbrella.steps[0].spans.map((span) => [span.source.kind, span.text])).toEqual([
      ['description', 'Legal 2 days'],
      ['comment', 'has to be Ana'],
    ]);
  });

  it('every quote is exactly the text at its place, and every step has one', () => {
    for (const { parseInput, result } of parsed.values()) expectSpansTrue(parseInput, result);
  });

  it('a ticket read cleanly from its description is fully confident; one a comment resized asks the lead to check', () => {
    expect(parsed.get('DESK-412')?.result.confidence).toBe(1);
    // Blind set 2: any comment that changes a size keeps confidence below the "check every step" line.
    expect(parsed.get('DESK-388')?.result.confidence).toBeLessThan(PARSER_CONFIDENT);
    // Round 2 rule: a lowered confidence always says what to check: here, the comment that resized it.
    const checks = parsed.get('DESK-388')?.result.unread ?? [];
    expect(checks.length).toBeGreaterThan(0);
    for (const check of checks) expect(check.span.source.kind).toBe('comment');
  });
});

// ---------------------------------------------------------------- the ways people write steps

describe('the ways people write steps', () => {
  it.each([
    ['Legal 2 days', 'Legal:2'],
    ['Legal: 2 days.', 'Legal:2'],
    ['Legal 1d', 'Legal:1'],
    ['Legal - one day.', 'Legal:1'],
    ['Legal, a day', 'Legal:1'],
    ['Security x2 days', 'Security:2'],
    ['3 days of Security work', 'Security:3'],
    ['Legal 2 working days', 'Legal:2'],
    ['Legal 1 day, then Privacy 1 day.', 'Legal:1>Privacy:1'],
    ['Needs Legal 1d -> Privacy 1d.', 'Legal:1>Privacy:1'],
    ['Legal 1d → Privacy 2d → Security 1d', 'Legal:1>Privacy:2>Security:1'],
    ['Privacy 2d, followed by Legal 1d', 'Privacy:2>Legal:1'],
    ['1) Legal 2d  2) Security 1d  3) Finance 1d', 'Legal:2>Security:1>Finance:1'],
    ['Legal sign-off (1 day) once Finance have done their 2 days of modelling.', 'Finance:2>Legal:1'],
    ['Legal (1 day) after Security (2 days).', 'Security:2>Legal:1'],
    ['Security 2 days, but Legal first, 1 day.', 'Legal:1>Security:2'],
    ['Legal and Privacy, 1 day each.', 'Legal:1>Privacy:1'],
    ['LEGAL 2 DAYS then privacy 1 day', 'Legal:2>Privacy:1'],
  ])('%s', (text, expected) => {
    const parseInput = input(text);
    const result = parseSteps(parseInput);
    expect(notation(result)).toBe(expected);
    expect(result.unread).toEqual([]);
    expectSpansTrue(parseInput, result);
  });

  it('Legal twice is two steps', () => {
    expect(notation(parseSteps(input('Legal 1 day, then Privacy 1 day, then Legal 1 day again.')))).toBe(
      'Legal:1>Privacy:1>Legal:1',
    );
  });
});

describe('named reviewers', () => {
  it.each([
    ['Ana only for the legal part - 1 day. Then Finance check, 1 day.', 'Legal[Ana]:1>Finance:1'],
    ['Legal 2 days (Ana only), then Privacy 1 day.', 'Legal[Ana]:2>Privacy:1'],
    ['Legal 2 days, must be Ana. Privacy 1 day.', 'Legal[Ana]:2>Privacy:1'],
    ['Privacy 1 day, Priya to review.', 'Privacy[Priya]:1'],
  ])('%s', (text, expected) => {
    expect(notation(parseSteps(input(text)))).toBe(expected);
  });

  it('a name on its own is not a request for that person', () => {
    expect(notation(parseSteps(input('Legal 1 day. Ana said she is busy this week.')))).toBe('Legal:1');
  });

  it('a later comment names the reviewer', () => {
    const result = parseSteps(input('Legal 2 days, then Privacy 1 day.', 'Ben: has to be Ana for the legal part.'));
    expect(notation(result)).toBe('Legal[Ana]:2>Privacy:1');
  });

  it('someone the desk does not have is reported, not invented', () => {
    const result = parseSteps(input('Legal 1 day, has to be Zoe.'));
    expect(notation(result)).toBe('Legal:1');
    expect(result.unread).toEqual([
      expect.objectContaining({ why: 'reviewer-unknown', span: expect.objectContaining({ text: 'has to be Zoe' }) }),
    ]);
  });

  it('a name the text cannot tie to one step is reported', () => {
    const result = parseSteps(input('Legal 1 day, then Legal 1 day more. Ana only.'));
    expect(result.steps.map((step) => step.reviewer)).toEqual([null, null]);
    expect(result.unread.map((entry) => entry.why)).toEqual(['unclear']);
  });
});

describe('later comments correct earlier text', () => {
  it('a new size replaces the old one', () => {
    const result = parseSteps(input('Security 2 days, then Legal 1 day.', 'Actually this is 3 days of Security work.'));
    expect(notation(result)).toBe('Security:3>Legal:1');
  });

  it('the latest comment wins', () => {
    const result = parseSteps(input('Legal 1 day.', 'Legal will need 3 days.', 'Spoke to them: Legal 2 days is enough.'));
    expect(notation(result)).toBe('Legal:2');
  });

  it('a comment that repeats the size changes nothing and costs no confidence', () => {
    const result = parseSteps(input('Legal 2 days.', 'Confirming Legal 2 days.'));
    expect(result.confidence).toBe(1);
  });

  it('a step only a comment mentions is added at the end, with lower confidence', () => {
    const result = parseSteps(input('Legal 1 day.', 'Also needs Privacy 1 day.'));
    expect(notation(result)).toBe('Legal:1>Privacy:1');
    expect(result.steps[1].spans[0].source).toEqual({ kind: 'comment', commentId: 'c1' });
    expect(result.confidence).toBeLessThan(1);
  });

  it('a comment about a team with two steps does not guess which one it means, and keeps no old size (final round)', () => {
    const result = parseSteps(input('Legal 1 day, Privacy 1 day, then Legal 1 day.', 'Legal 2 days.'));
    // One of them is now 2 days, but which can't be told: neither keeps its old 1 (coord, after blind set 6).
    expect(notation(result)).toBe('Legal:?>Privacy:1>Legal:?');
    expect(result.unread.map((entry) => [entry.why, entry.span.text])).toEqual([['unclear', 'Legal 2 days']]);
  });
});

describe('what it will not guess', () => {
  it.each([
    ['Legal, size TBD.', 'Legal:?', 'size-missing', 'size TBD'],
    ['Legal - not yet sized.', 'Legal:?', 'size-missing', 'not yet sized'],
    ['Legal review needed.', 'Legal:?', 'size-missing', 'Legal'],
    ['Legal half a day.', 'Legal:?', 'unclear', 'half a day'],
    ['Legal 1.5 days.', 'Legal:?', 'unclear', '1.5 days'],
    ['Legal 4 hours.', 'Legal:?', 'unclear', '4 hours'],
    ['Legal 2 weeks.', 'Legal:?', 'unclear', '2 weeks'],
  ])('%s', (text, expected, why, quoted) => {
    const result = parseSteps(input(text));
    expect(notation(result)).toBe(expected);
    expect(result.unread.map((entry) => [entry.why, entry.span.text])).toEqual([[why, quoted]]);
    expect(result.confidence).toBeLessThan(PARSER_CONFIDENT);
  });

  it('a team the desk does not have', () => {
    const result = parseSteps(input('Legal 1 day, then Compliance 2 days.'));
    expect(notation(result)).toBe('Legal:1');
    expect(result.unread.map((entry) => [entry.why, entry.span.text])).toEqual([['team-unknown', 'Compliance 2 days']]);
  });

  it('dates and ticket numbers are not sizes', () => {
    const result = parseSteps(input('Due 15/Jan/27, see DESK-401. Legal 2d by 2027-01-06.'));
    expect(notation(result)).toBe('Legal:2');
    expect(result.unread).toEqual([]);
  });

  it('no steps at all is never a quiet answer: the lead is asked to add them (coord, after blind set 5)', () => {
    for (const text of ['', 'Please look at this when you can.', 'Customer go-live depends on it.']) {
      const result = parseSteps(input(text));
      expect(result.steps).toEqual([]);
      expect(result.confidence).toBe(0);
      expect(result.unread).toEqual([{ why: 'unclear', span: expect.objectContaining({ source: { kind: 'description' }, text }) }]);
    }
  });

  it('the summary is read only when nothing else names a step, and only a team with a size', () => {
    const fromSummary = parseSteps({ ...input(''), summary: 'Oscorp NDA - Legal 1d' });
    expect(notation(fromSummary)).toBe('Legal:1');
    expect(fromSummary.steps[0].spans[0].source).toEqual({ kind: 'summary' });
    expect(fromSummary.confidence).toBeLessThan(PARSER_CONFIDENT);

    expect(parseSteps({ ...input(''), summary: 'Pricing exception - Finance request' }).steps).toEqual([]);
    expect(notation(parseSteps({ ...input('Privacy 1 day.'), summary: 'Legal 2d' }))).toBe('Privacy:1');
  });

  it('a desk with no teams reads nothing', () => {
    expect(parseSteps({ ...input('Legal 2 days.'), teamNames: [] }).steps).toEqual([]);
  });
});

describe('the parser is plain code', () => {
  it('same input, same output', () => {
    const parseInput = input('Legal 2 days (Ana only), then Privacy 1 day.', 'Make that 3 days of Legal.');
    expect(parseSteps(parseInput)).toEqual(parseSteps(parseInput));
  });

  it('leaves its input untouched', () => {
    const parseInput = input('Legal 2 days, then Privacy 1 day.', 'has to be Ana for the legal part');
    const before = JSON.stringify(parseInput);
    parseSteps(parseInput);
    expect(JSON.stringify(parseInput)).toBe(before);
  });

  it('never throws on odd text', () => {
    const odd = ['((((', 'Legal Legal Legal', '0 days of Legal', 'Legal -1 days', '🙂 Legal 1d 🙂', 'x'.repeat(5000), 'Legal\n\n1 day'];
    for (const text of odd) expect(() => parseSteps(input(text, text))).not.toThrow();
  });

  it('imports nothing from Forge, and never reads the clock', () => {
    const folder = fileURLToPath(new URL('../../src/intake/parser/', import.meta.url));
    for (const name of readdirSync(folder).filter((file) => file.endsWith('.ts'))) {
      const source = readFileSync(`${folder}${name}`, 'utf8');
      expect(source, name).not.toMatch(/(?:from|import|require\()\s*['"]@forge\//);
      expect(source, name).not.toMatch(/Date\.now\s*\(|new Date\(\s*\)|Math\.random/);
    }
  });
});

// ---------------------------------------------------------------- wave 1 review fixes (L2-2, L2-3, L2-9)
// The reviewers' own cases are in held-out.test.ts; these are different wordings of the same problems.

describe('review L2-3: text that must not be read as a plain step', () => {
  const flagged = (result: ParseResult) => result.confidence < PARSER_CONFIDENT && result.unread.length > 0;

  it.each([
    ['No Security needed; Legal 1 day.', 'Legal:1'],
    ['Legal 1 day, Privacy not needed.', 'Legal:1'],
    ['Legal 1 day without Privacy.', 'Legal:1'],
    ['Drop Finance 1 day, Legal 2 days.', 'Legal:2'],
  ])('a team the text rules out is not a step, and the lead is told: %s', (text, expected) => {
    const result = parseSteps(input(text));
    expect(notation(result)).toBe(expected);
    expect(flagged(result)).toBe(true);
  });

  it('a comment about past work does not change the size, and the lead is told (blind check, class 2)', () => {
    const result = parseSteps(input('Security 2 days.', 'Security spent 6 days on the last one.'));
    expect(notation(result)).toBe('Security:2');
    expect(flagged(result)).toBe(true);
  });

  it('a comment about past work does not add a step', () => {
    expect(notation(parseSteps(input('Legal 1 day.', 'Previously Privacy needed 3 days for these.')))).toBe('Legal:1');
  });

  it('past work in the description is not a step, and is flagged', () => {
    const result = parseSteps(input('Last time Legal took 3 days.'));
    expect(result.steps).toEqual([]);
    expect(result.unread.map((entry) => entry.why)).toEqual(['unclear']);
  });

  it('steps at the same time are flagged: the desk does steps one after another', () => {
    expect(flagged(parseSteps(input('Security and Privacy at the same time, 1 day each.')))).toBe(true);
    expect(flagged(parseSteps(input('Legal 2 days; Finance 1 day simultaneously.')))).toBe(true);
  });

  it('reviewer names are matched as written, so a capitalised name still counts', () => {
    const withWill = { ...input('Legal 2 days, Will only.'), reviewerNames: ['Will'] };
    expect(notation(parseSteps(withWill))).toBe('Legal[Will]:2');
    const lowerCase = { ...input('Legal 2 days, we will only need a look.'), reviewerNames: ['Will'] };
    expect(notation(parseSteps(lowerCase))).toBe('Legal:2');
  });

  it('a capital D, H or W is not a unit', () => {
    const result = parseSteps(input('Legal 2D.'));
    expect(notation(result)).toBe('Legal:?');
    expect(notation(parseSteps(input('Legal 2d.')))).toBe('Legal:2');
  });

  it.each([
    ['Legal 2 to 3 days.', '2 to 3 days'],
    ['Legal 1–2 days.', '1–2 days'],
    ['Legal 2 days or 3.', '2 days or 3'],
    ['Legal, a couple of days.', 'a couple of days'],
    ['Legal, a few days.', 'a few days'],
    ['Legal 31 days.', '31 days'],
  ])('a range, a vague size or an implausible one is unclear, quoted whole: %s', (text, quoted) => {
    const result = parseSteps(input(text));
    expect(notation(result)).toBe('Legal:?');
    expect(result.unread.map((entry) => [entry.why, entry.span.text])).toEqual([['unclear', quoted]]);
  });

  it('the largest size it accepts', () => {
    expect(notation(parseSteps(input('Legal 30 days.')))).toBe('Legal:30');
  });

  it('a short team name in capitals is matched only in capitals', () => {
    const desk = { teamNames: [...TEAMS, 'HR'] };
    expect(notation(parseSteps({ ...input('Legal 1 day, then HR 1 day. hr can sign off later.'), ...desk }))).toBe('Legal:1>HR:1');
  });

  it('a team written in lower case is a step only when it is used as one', () => {
    expect(notation(parseSteps(input('Privacy 1 day. The legal team will have a look, 1 day.')))).toBe('Privacy:1>Legal:1');
    expect(notation(parseSteps(input('Privacy 2 days; there are legal concerns about the logo.')))).toBe('Privacy:2');
    expect(notation(parseSteps(input('privacy 2 days')))).toBe('Privacy:2');
  });
});

describe('review L2-9: chains of "after" and "once"', () => {
  it.each([
    ['Legal 1 day after Privacy 1 day after Finance 1 day.', 'Finance:1>Privacy:1>Legal:1'],
    ['Legal 1 day once Privacy 1 day after Security 1 day.', 'Security:1>Privacy:1>Legal:1'],
    ['Finance 1 day, then Legal 1 day after Privacy 1 day.', 'Finance:1>Privacy:1>Legal:1'],
  ])('%s', (text, expected) => {
    expect(notation(parseSteps(input(text)))).toBe(expected);
  });
});

describe('review L2-2: time on long or hostile text', () => {
  const timed = (text: string, comments: string[] = []) => {
    const started = performance.now();
    const result = parseSteps(input(text, ...comments));
    return { result, ms: performance.now() - started };
  };

  it.each([
    ['the review\'s case', 'Legal. '.repeat(1400) + '1 day each. '.repeat(1400)],
    ['long runs of spaces after a number', ('1' + ' '.repeat(5000) + 'x ').repeat(10)],
    ['one sentence of team names', 'Legal '.repeat(10000) + '1 day each'],
    ['a long chain of "after"', 'Legal 1d after Privacy 1d after '.repeat(2000)],
    ['sizes everywhere', '1 day each '.repeat(5000)],
    ['the same in every comment', 'Legal 1 day.', Array.from({ length: 50 }, () => 'Legal. '.repeat(1400) + '1 day each. '.repeat(1400))],
    ['a comment full of loose sizes', 'Legal 1 day, then Privacy 1 day.', ['Sorry, I meant 2 days for the contract, '.repeat(250)]],
    ['a comment full of pronouns', 'Legal 1 day.', ['Ana, so it has to be her. '.repeat(400)]],
    ['a comment full of conditions and other tickets', 'Legal 1 day.', ['If Legal needs it, as in OPS-1 where Legal took 3 days; '.repeat(180)]],
  ])('%s: under a second (3 s for 50 such comments), on the quiet laptop', (_name, text, comments = []) => {
    // Scaled by how much slower the machine is right now (a busy laptop took 3.9 s on 50 comments).
    const factor = slowdown();
    const { ms } = timed(text, comments as string[]);
    // The cubic version took 5.2 s on one text and 295 s on 50 comments; these bounds still
    // catch that, with room for a machine busy with other work.
    expect(ms).toBeLessThan(((comments as string[]).length > 10 ? 3000 : 1000) * headroom(factor));
  }, 60_000);

  it('text past the reading limit is not read, and the parser says where it stopped', () => {
    const text = `Legal 1 day. ${'Background. '.repeat(1000)}Privacy 1 day.`;
    expect(text.length).toBeGreaterThan(MAX_TEXT_LENGTH);
    const parseInput = input(text);
    const { result } = timed(text);
    expect(notation(result)).toBe('Legal:1');
    expect(result.unread).toEqual([
      expect.objectContaining({ why: 'unclear', span: expect.objectContaining({ start: MAX_TEXT_LENGTH }) }),
    ]);
    expectSpansTrue(parseInput, result);
  });
});

// ---------------------------------------------------------------- blind check, 11 Dec (six classes of failure)
// Codex scored the parser on ten tickets it wrote without seeing the code; the tickets stay sealed.
// These tests are written from the failure classes only, in our own words, not the tickets' text.

describe('blind check: what the comments and the text around a step really say', () => {
  const flagged = (result: ParseResult) => result.confidence < PARSER_CONFIDENT && result.unread.length > 0;

  it('1. a comment correcting a size applies when it points at exactly one step', () => {
    const byWord = parseSteps(input('Legal 2 days for the contract, then Privacy 1 day for the DPIA.', 'Sorry, I meant 3 days for the DPIA.'));
    expect(notation(byWord)).toBe('Legal:2>Privacy:3');
    expect(byWord.steps[1].spans.map((span) => span.source.kind)).toEqual(['description', 'comment']);
    const onlyStep = parseSteps(input('Security review, 2 days.', 'Correction: it should be 4 days.'));
    expect(notation(onlyStep)).toBe('Security:4');
  });

  it('1. ...and is flagged, and no step keeps an old size, when it could mean more than one step', () => {
    const result = parseSteps(input('Legal 1 day, then Privacy 1 day.', 'Sorry, meant 2 days.'));
    // One of them is now 2 days, but which can't be told: neither keeps its old 1 (after blind set 7).
    expect(notation(result)).toBe('Legal:?>Privacy:?');
    expect(flagged(result)).toBe(true);
  });

  it('1. a size in a comment that belongs to no step is never silently ignored', () => {
    expect(flagged(parseSteps(input('Legal 1 day, then Privacy 1 day.', 'This one will probably take 4 days.')))).toBe(true);
  });

  it('2. a sentence about another ticket is context: no step from it, and the lead is told', () => {
    const inDescription = parseSteps(input('Privacy 1 day. For reference, OPS-412 needed Legal for 3 days.'));
    expect(notation(inDescription)).toBe('Privacy:1');
    expect(flagged(inDescription)).toBe(true);
    const inComment = parseSteps(input('Security 2 days.', 'Same shape as FIN-88, where Security had 4 days.'));
    expect(notation(inComment)).toBe('Security:2');
    expect(flagged(inComment)).toBe(true);
  });

  it('2. "needed N days" is past work', () => {
    const result = parseSteps(input('Finance 1 day.', 'Last quarter Legal needed 5 days for one of these.'));
    expect(notation(result)).toBe('Finance:1');
    expect(flagged(result)).toBe(true);
  });

  it('3. a team named in a condition is not a step, and the condition is flagged', () => {
    const result = parseSteps(input('Legal 2 days, then Privacy 1 day, unless Security raises a concern; if so, hold Privacy.'));
    expect(notation(result)).toBe('Legal:2>Privacy:1');
    expect(flagged(result)).toBe(true);
    expect(result.unread.map((entry) => entry.span.text)).toContain('unless Security raises a concern');
  });

  it('3. a step done only "if needed" is flagged', () => {
    const result = parseSteps(input('Legal 1 day, then Finance 1 day if needed.'));
    expect(notation(result)).toBe('Legal:1>Finance:1');
    expect(flagged(result)).toBe(true);
  });

  it('4. going back to a team is a new step', () => {
    expect(notation(parseSteps(input('Legal 2 days, then Privacy 1 day. Once Privacy is done, back to Legal for one more day.')))).toBe(
      'Legal:2>Privacy:1>Legal:1',
    );
    expect(notation(parseSteps(input('Legal 1 day, then 2 extra days of Privacy.')))).toBe('Legal:1>Privacy:2');
  });

  it('4. a repeat visit with no size is a step with its size missing, not nothing', () => {
    const result = parseSteps(input('Security 1 day, then Legal 1 day, then Security again.'));
    expect(notation(result)).toBe('Security:1>Legal:1>Security:?');
    expect(flagged(result)).toBe(true);
  });

  it('5. a reviewer who is the subject of the sentence is tied to its step', () => {
    expect(notation(parseSteps(input('Priya needs a day with Privacy, then Legal 1 day.')))).toBe('Privacy[Priya]:1>Legal:1');
    expect(notation(parseSteps(input('Legal 2 days; Ben will review it.')))).toBe('Legal[Ben]:2');
  });

  it('6. "it has to be him" means the reviewer named just before', () => {
    const named = parseSteps(input('Legal 1 day, then Security 2 days.', 'Sam holds the keys to the vault, so it has to be him for the security part.'));
    expect(notation(named)).toBe('Legal:1>Security[Sam]:2');
    const onlyStep = parseSteps(input('Security 2 days.', 'Tara set up the tooling, so it has to be her.'));
    expect(notation(onlyStep)).toBe('Security[Tara]:2');
  });

  it('6. ...and is flagged when it could mean more than one step', () => {
    const result = parseSteps(input('Legal 1 day, then Privacy 1 day.', 'Ana knows the client, so it has to be her.'));
    expect(result.steps.map((step) => step.reviewer)).toEqual([null, null]);
    expect(flagged(result)).toBe(true);
  });

  it('a comment ruling out exactly one step removes it, and the lead is told', () => {
    const result = parseSteps(input('Legal 1 day, then Privacy 1 day.', 'Privacy is no longer needed.'));
    expect(notation(result)).toBe('Legal:1');
    expect(flagged(result)).toBe(true);
  });
});

describe('blind re-run: a comment about a team that already has a step', () => {
  const flagged = (result: ParseResult) => result.confidence < PARSER_CONFIDENT && result.unread.length > 0;

  it('a comment sending the request back to a team adds a new step after the one it follows', () => {
    const afterPrivacy = parseSteps(
      input('Legal 2 days, then Privacy 1 day.', 'After Privacy signs off, it goes back to Legal for one more day.'),
    );
    expect(notation(afterPrivacy)).toBe('Legal:2>Privacy:1>Legal:1');
    const inTheMiddle = parseSteps(
      input('Legal 2 days, then Privacy 1 day, then Finance 1 day.', 'Once Privacy is done, return it to Legal for a day.'),
    );
    expect(notation(inTheMiddle)).toBe('Legal:2>Privacy:1>Legal:1>Finance:1');
  });

  it('a return visit it cannot place goes last, and the lead is told', () => {
    const result = parseSteps(input('Legal 1 day, then Privacy 1 day.', 'At some point this goes back to Legal for one more day.'));
    expect(notation(result)).toBe('Legal:1>Privacy:1>Legal:1');
    expect(flagged(result)).toBe(true);
  });

  it('a return visit with no size is a new step with its size missing', () => {
    const result = parseSteps(input('Legal 2 days, then Privacy 1 day.', 'Once Privacy has looked, back to Legal.'));
    expect(notation(result)).toBe('Legal:2>Privacy:1>Legal:?');
    expect(flagged(result)).toBe(true);
  });

  it('a comment changing a step\'s size without saying it is a correction is applied, and the lead is told', () => {
    const result = parseSteps(input('Legal 2 days, then Privacy 1 day.', 'Legal 1 day.'));
    expect(notation(result)).toBe('Legal:1>Privacy:1');
    expect(flagged(result)).toBe(true);
  });

  it('a comment that says it corrects a size is applied, and the lead is pointed at that correction to check', () => {
    for (const comment of ['Correction: Legal 3 days.', 'Make that 3 days of Legal.', 'Legal is 3 days, not 2.']) {
      const result = parseSteps(input('Legal 2 days.', comment));
      expect([comment, notation(result)]).toEqual([comment, 'Legal:3']);
      // Round 2 rule: less than full confidence always says what to check.
      expect(result.unread.length).toBeGreaterThan(0);
      for (const check of result.unread) expect([comment, check.span.source.kind]).toEqual([comment, 'comment']);
      expect(result.confidence).toBeLessThan(PARSER_CONFIDENT);
    }
  });
});

// Blind set 2 (Codex, 11 Dec, sealed): 7/10 safe, 2 confidently wrong. Tests from the failure classes, in our words.
describe('blind set 2: what a comment changes, and what is only context', () => {
  const asksToCheck = (result: ParseResult) => result.confidence < PARSER_CONFIDENT;

  it('1. a comment adding days to a step adds them to its size', () => {
    for (const [comment, expected] of [
      ['Legal will need an extra day on top of that.', 'Legal:3>Privacy:1'],
      ['Privacy needs 2 more days.', 'Legal:2>Privacy:3'],
      ['We will need another day for Legal.', 'Legal:3>Privacy:1'],
    ]) {
      const result = parseSteps(input('Legal 2 days, then Privacy 1 day.', comment));
      expect([comment, notation(result)]).toEqual([comment, expected]);
      expect(asksToCheck(result)).toBe(true);
    }
  });

  it('1. "another day" with no team is never silently ignored', () => {
    expect(asksToCheck(parseSteps(input('Legal 2 days, then Privacy 1 day.', 'It will need another day on top.')))).toBe(true);
  });

  it('2. text referring back to another ticket is context, as well as the sentence with its key', () => {
    const inDescription = parseSteps(input('Privacy 1 day. Similar to HR-77. That ticket\'s note says "Legal needs 4 days on the template".'));
    expect(notation(inDescription)).toBe('Privacy:1');
    expect(asksToCheck(inDescription)).toBe(true);
    const inComment = parseSteps(input('Security 2 days.', 'See SEC-9. The note on that one reads "Legal 2 days".'));
    expect(notation(inComment)).toBe('Security:2');
    expect(asksToCheck(inComment)).toBe(true);
  });

  it('2. "this one" without another ticket is still this request', () => {
    expect(notation(parseSteps(input('Legal 1 day. This one also needs Privacy 1 day.')))).toBe('Legal:1>Privacy:1');
  });

  it('3. other ways of cancelling a step remove it, and the lead is asked to check', () => {
    for (const [comment, expected] of [
      ['Please cancel the Privacy check.', 'Legal:1'],
      ['We can scrap the Legal review.', 'Privacy:1'],
      ['Take out Privacy, it is covered elsewhere.', 'Legal:1'],
      ["We won't need Legal after all.", 'Privacy:1'],
    ]) {
      const result = parseSteps(input('Legal 1 day, then Privacy 1 day.', comment));
      expect([comment, notation(result)]).toEqual([comment, expected]);
      expect(asksToCheck(result)).toBe(true);
    }
  });

  it('4. planning in the past tense is still a step', () => {
    expect(notation(parseSteps(input('I had Legal down for 3 days, then Privacy 1 day.')))).toBe('Legal:3>Privacy:1');
    expect(notation(parseSteps(input('Could Legal take a day, after Privacy has had two days?')))).toBe('Privacy:2>Legal:1');
  });

  it('5. any comment that changes the steps, or mentions another ticket, asks the lead to check', () => {
    expect(asksToCheck(parseSteps(input('Legal 1 day.', 'Also see OPS-3 for background.')))).toBe(true);
    expect(asksToCheck(parseSteps(input('Legal 1 day.', 'Also needs Privacy 1 day.')))).toBe(true);
    expect(parseSteps(input('Legal 1 day.', 'Thanks, all clear.')).confidence).toBe(1);
  });

  it('6. a hyphenated size before the team', () => {
    expect(notation(parseSteps(input('A one-day Legal read, then a two-day Privacy review.')))).toBe('Legal:1>Privacy:2');
  });
});

describe('review note L2-11: a size in hours before the real one', () => {
  it('"Legal (24h SLA) 2 days" reads Legal 2 days, and still points at the hours', () => {
    const result = parseSteps(input('Legal (24h SLA) 2 days, then Privacy 1 day.'));
    expect(notation(result)).toBe('Legal:2>Privacy:1');
    expect(result.unread.map((entry) => entry.span.text)).toEqual(['24h']);
  });

  it('a size in hours on its own is still not a number of days', () => {
    expect(notation(parseSteps(input('Legal 4 hours, then Privacy 1 day.')))).toBe('Legal:?>Privacy:1');
  });
});
