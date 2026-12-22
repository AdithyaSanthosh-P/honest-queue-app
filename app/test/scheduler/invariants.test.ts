import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { checkPlan } from '../../eval/lib/check-plan';
import { loadDemoDesk, moveAbsence } from '../../eval/lib/demo-desk';
import { loadSet, SET_NAMES } from '../../eval/lib/load';
import { deskForOption } from '../../eval/lib/run';
import { toDesk, type TidyDesk } from '../../eval/lib/tidy';
import type { DeskInput, Policy } from '../../shared/scheduler';
import { insertRequest, schedule } from '../../src/scheduler';

/**
 * Every plan, whatever the desk, must hold together day by day (see `checkPlan`):
 * each working day a request is open is either a day of work or a wait with a true reason.
 */
function problemsIn(desks: readonly [string, DeskInput][]): string[] {
  return desks.flatMap(([label, desk]) => checkPlan(desk, schedule(desk)).map((problem) => `${label}: ${problem}`));
}

describe('every plan holds together day by day', () => {
  it.each(SET_NAMES)('%s: the baseline and every option', (name) => {
    const set = loadSet(name);
    const desks: [string, DeskInput][] = [
      ['baseline', set.baseline],
      ...Object.entries(set.options).map(([label, option]): [string, DeskInput] => [label, deskForOption(set, option)]),
    ];
    expect(problemsIn(desks)).toEqual([]);
  });

  it('the sample desk, with the rush at every place in the queue, before and after the calendar edit', () => {
    const { file, baseline, rush } = loadDemoDesk();
    const desks: [string, DeskInput][] = [['baseline', baseline]];
    for (const [label, desk] of [['listed calendar', baseline], ['day off moved', moveAbsence(baseline, file.story.edit)]] as const) {
      for (let index = 0; index <= desk.requests.length; index += 1) {
        desks.push([`${label}, rush at place ${index + 1}`, { ...desk, requests: insertRequest(desk.requests, rush, { index }) }]);
      }
    }
    expect(problemsIn(desks)).toEqual([]);
  });

  it('150 random desks under four sets of rules', () => {
    const { cases } = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../eval/fixtures/reference-cases.json', import.meta.url)), 'utf8'),
    ) as { cases: { desk: TidyDesk }[] };
    const rules: Partial<Policy>[] = [
      { stickyOwner: false, reviewerOrder: 'listed' },
      { stickyOwner: false, reviewerOrder: 'alphabetical' },
      { stickyOwner: true, reviewerOrder: 'listed' },
      { stickyOwner: true, reviewerOrder: 'alphabetical' },
    ];
    const desks = cases.flatMap(({ desk }, index) =>
      rules.map((policy): [string, DeskInput] => [
        `desk ${index} ${JSON.stringify(policy)}`,
        toDesk({ ...desk, policy }),
      ]),
    );
    expect(desks).toHaveLength(600);
    expect(problemsIn(desks)).toEqual([]);
  });

  it('the checker itself notices a plan that has been tampered with', () => {
    const { baseline } = loadDemoDesk();
    const plan = schedule(baseline);
    const noWaits = { ...plan, waits: [] };
    const wrongReviewer = { ...plan, slots: plan.slots.map((slot, i) => (i === 0 ? { ...slot, reviewer: 'Fay' } : slot)) };
    expect(checkPlan(baseline, plan)).toEqual([]);
    expect(checkPlan(baseline, noWaits).length).toBeGreaterThan(0);
    expect(checkPlan(baseline, wrongReviewer).length).toBeGreaterThan(0);
  });
});

describe('the checker catches a wait blamed on the wrong person (review L2-8)', () => {
  it('a step waiting for its owner must name that owner, not someone else', () => {
    // Ana starts a two-day Legal step on Monday and is away Tuesday: Tuesday is an owner wait.
    // Ben is away Tuesday too, so blaming Ben is caught only by checking who the owner is.
    const desk = toDesk({
      today: '2027-01-04',
      reviewers: [
        { id: 'Ana', team: 'Legal' },
        { id: 'Ben', team: 'Legal' },
      ],
      absences: [
        { reviewer: 'Ana', date: '2027-01-05' },
        { reviewer: 'Ben', date: '2027-01-05' },
      ],
      holidays: [],
      requests: [{ id: 'R1', steps: [{ team: 'Legal', days: 2 }] }],
      policy: { stickyOwner: true },
    });
    const plan = schedule(desk);
    expect(plan.waits.map((wait) => [wait.date, wait.detail.limitedTo])).toEqual([['2027-01-05', 'owner']]);
    expect(checkPlan(desk, plan)).toEqual([]);
    const blamesBen = {
      ...plan,
      waits: plan.waits.map((wait) => ({
        ...wait,
        detail: { ...wait.detail, blockers: [{ reviewer: 'Ben', why: 'away' as const }] },
      })),
    };
    expect(checkPlan(desk, blamesBen).length).toBeGreaterThan(0);
  });
});
