import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Placement, Policy } from '../shared/scheduler';
import { parseSteps } from '../src/intake/parser';
import { compareOffers, schedule } from '../src/scheduler';
import { parseCsvRecords } from './lib/csv';
import { loadDemoDesk, moveAbsence } from './lib/demo-desk';
import { loadSet, SET_NAMES } from './lib/load';
import { formatSteps, parseSteps as parseNotation } from './lib/notation';
import { deskForOption, scoreSet } from './lib/run';
import { toDesk, type TidyDesk } from './lib/tidy';

/**
 * `npm run eval`: every number the README quotes, measured fresh, as one table.
 * It fails if any line falls short, so a number in the README can't go stale unnoticed.
 */

interface Line {
  check: string;
  right: number;
  of: number;
}

const fixture = (path: string) => readFileSync(fileURLToPath(new URL(`./fixtures/${path}`, import.meta.url)), 'utf8');

function keyedSets(): Line[] {
  const scores = SET_NAMES.map((name) => scoreSet(loadSet(name)));
  const lines = scores.map((score) => ({ check: `${score.set}: finish dates and late flags`, right: score.exact, of: score.rows }));
  lines.push({
    check: 'all three sets',
    right: scores.reduce((sum, score) => sum + score.exact, 0),
    of: scores.reduce((sum, score) => sum + score.rows, 0),
  });
  lines.push(whoBecomesLate());
  return lines;
}

/**
 * Who becomes late under each option, as `compareOffers` reports it (the function the screens
 * call), against the list the key implies. Review L2-8: this line used to come from the same rows
 * as the dates above.
 *
 * Set B's "cover" option also changes the calendar (Mina works on 6 October). It is compared as
 * the app compares a what-if (CR-3): the changed desk, measured against today's plan.
 */
function whoBecomesLate(): Line {
  let right = 0;
  let of = 0;
  for (const name of SET_NAMES) {
    const set = loadSet(name);
    const fromKey = scoreSet(set).newlyLate;
    for (const [label, option] of Object.entries(set.options)) {
      const whatIf = option.removeAbsences !== undefined;
      const desk = whatIf ? { ...deskForOption(set, option), requests: set.baseline.requests } : set.baseline;
      const placement: Placement =
        option.before === 'FIRST' ? { kind: 'top' } : { kind: 'before', request: option.before };
      const options = whatIf ? { against: set.baseline } : {};
      const [offer] = compareOffers(desk, set.rush, [{ id: label, placement }], options).offers;
      of += 1;
      if ([...offer.newlyLate].sort().join() === fromKey[label].key.join()) right += 1;
      else console.log(`${name} ${label}: compareOffers says ${offer.newlyLate.join(', ')}; the key says ${fromKey[label].key.join(', ')}`);
    }
  }
  return { check: 'who becomes late, per option, from compareOffers', right, of };
}

function referenceDesks(): Line {
  const { cases } = JSON.parse(fixture('reference-cases.json')) as {
    cases: {
      desk: TidyDesk;
      anyReviewer: Record<string, string>;
      ownerKeeps: Record<string, string>;
      ownerKeepsListed: Record<string, string>;
    }[];
  };
  // The third is the product's own rules: the owner keeps the step, work offered in listed order.
  const rules: ['anyReviewer' | 'ownerKeeps' | 'ownerKeepsListed', Partial<Policy>][] = [
    ['anyReviewer', { stickyOwner: false, reviewerOrder: 'listed' }],
    ['ownerKeeps', { stickyOwner: true, reviewerOrder: 'alphabetical' }],
    ['ownerKeepsListed', { stickyOwner: true, reviewerOrder: 'listed' }],
  ];
  let right = 0;
  let of = 0;
  for (const referenceCase of cases) {
    for (const [name, policy] of rules) {
      for (const result of schedule(toDesk({ ...referenceCase.desk, policy })).results) {
        of += 1;
        if (result.finish === referenceCase[name][result.id]) right += 1;
      }
    }
  }
  return { check: `${cases.length} random desks x 3 rule sets vs the original Python schedulers (requests)`, right, of };
}

function sampleDeskStory(): Line {
  const { file, baseline, rush } = loadDemoDesk();
  const globex = file.story.request;
  const top = { id: 'top', placement: { kind: 'top' } as const };
  const after = { id: 'after', placement: { kind: 'after', request: globex } as const };
  const compared = compareOffers(baseline, rush, [top, after]);
  const edited = compareOffers(moveAbsence(baseline, file.story.edit), rush, [top]);
  const globexIn = (plan: typeof compared.baseline) => plan.results.find((result) => result.id === globex);
  const story = [
    // 1. Globex is promised Wednesday and finishes Tuesday.
    globexIn(compared.baseline)?.finish === '2027-01-05' && globexIn(compared.baseline)?.late === false,
    // 2. The rush at the top moves Globex to Thursday, and only Globex becomes late.
    globexIn(compared.offers[0].plan)?.finish === '2027-01-07' && compared.offers[0].newlyLate.join() === globex,
    // 3. Moving Maya's day off to Friday brings Globex back to Wednesday, on time.
    globexIn(edited.offers[0].plan)?.finish === '2027-01-06' && edited.offers[0].newlyLate.length === 0,
    // 4. "After Globex" makes nobody late; the rush finishes Wednesday.
    compared.offers[1].newlyLate.length === 0 && compared.offers[1].rush?.finish === '2027-01-06',
  ];
  return { check: 'sample desk: the four dates the video shows', right: story.filter(Boolean).length, of: story.length };
}

function parserOnSetC(): Line {
  const truth = new Map(parseCsvRecords(fixture('set-c/requests.csv')).map((row) => [row.request_id, row.steps]));
  let right = 0;
  for (const ticket of parseCsvRecords(fixture('set-c/messy/queue-export.csv'))) {
    const expected = truth.get(ticket.Key);
    if (expected === undefined) continue;
    const result = parseSteps({
      summary: ticket.Summary,
      description: ticket.Description,
      comments: ticket.Comments === '' ? [] : [{ id: 'c1', author: '', created: '', body: ticket.Comments }],
      teamNames: ['Legal', 'Privacy', 'Security', 'Finance'],
      reviewerNames: ['Ana', 'Ben', 'Priya', 'Sam', 'Tara', 'Fay'],
    });
    const read = result.steps
      .map((step) => `${step.team}${step.reviewer === null ? '' : `[${step.reviewer}]`}:${step.days ?? '?'}`)
      .join('>');
    // Nothing left unread. A flag that only points the lead at a change the parser applied (its quote is
    // also that step's evidence) is a "check this" note, required whenever confidence is below 1.0.
    const evidence = new Set(result.steps.flatMap((step) => step.spans.map((span) => JSON.stringify(span))));
    const unread = result.unread.filter((entry) => !evidence.has(JSON.stringify(entry.span)));
    if (read === formatSteps(parseNotation(expected)) && unread.length === 0) right += 1;
  }
  return { check: "step parser: set C's real tickets read to the tidy truth", right, of: truth.size };
}

describe('eval', () => {
  it('prints the table, and every line is complete', () => {
    const lines = [...keyedSets(), referenceDesks(), sampleDeskStory(), parserOnSetC()];
    const width = Math.max(...lines.map((line) => line.check.length));
    const table = [
      `${'Check'.padEnd(width)}    Right / Of`,
      `${'-'.repeat(width)}  ------------`,
      ...lines.map(
        (line) =>
          `${line.check.padEnd(width)}  ${`${line.right} / ${line.of}`.padStart(12)}${line.right === line.of ? '' : '  SHORT'}`,
      ),
    ].join('\n');
    console.log(`\n${table}\n`);
    for (const line of lines) expect(`${line.check}: ${line.right}/${line.of}`).toBe(`${line.check}: ${line.of}/${line.of}`);
    expect(lines.find((line) => line.check === 'all three sets')).toMatchObject({ right: 249, of: 249 });
  });
});
