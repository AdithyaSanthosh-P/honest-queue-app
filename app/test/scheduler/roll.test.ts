import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadDemoDesk } from '../../eval/lib/demo-desk';
import { loadSet, SET_NAMES } from '../../eval/lib/load';
import { parseSteps } from '../../eval/lib/notation';
import { deskForOption } from '../../eval/lib/run';
import { toDesk, toStep, type TidyDesk, type TidyRequest } from '../../eval/lib/tidy';
import { addDays } from '../../shared/dates';
import type { DeskInput, Plan, Policy, QueuedRequest, Step } from '../../shared/scheduler';
import { insertRequest, rollForward, schedule, SchedulerError } from '../../src/scheduler';

const ANY_REVIEWER: Partial<Policy> = { stickyOwner: false, reviewerOrder: 'listed' };
const OWNER_KEEPS_STEP: Partial<Policy> = { stickyOwner: true, reviewerOrder: 'listed' };

/** Room for the two checks that plan thousands of desks; they take a second or two on a laptop. */
const LONG_CHECK_MS = 60_000;

const MONDAY = '2027-01-04';
const TUESDAY = '2027-01-05';
const WEDNESDAY = '2027-01-06';
const THURSDAY = '2027-01-07';

function request(id: string, steps: string, deadline?: string): TidyRequest {
  return deadline === undefined ? { id, steps: parseSteps(steps) } : { id, deadline, steps: parseSteps(steps) };
}

function desk(overrides: Partial<TidyDesk>): DeskInput {
  return toDesk({
    today: MONDAY,
    reviewers: [
      { id: 'Ana', team: 'Legal' },
      { id: 'Ben', team: 'Legal' },
      { id: 'Maya', team: 'Privacy' },
      { id: 'Sam', team: 'Security' },
    ],
    absences: [],
    holidays: [],
    requests: [],
    policy: OWNER_KEEPS_STEP,
    ...overrides,
  });
}

const randomDesks = (
  JSON.parse(
    readFileSync(fileURLToPath(new URL('../../eval/fixtures/reference-cases.json', import.meta.url)), 'utf8'),
  ) as { cases: { desk: TidyDesk }[] }
).cases.map((entry) => entry.desk);

const statusOf = (plan: Plan, id: string) => plan.results.find((result) => result.id === id)?.status;
const finishOf = (plan: Plan, id: string) => plan.results.find((result) => result.id === id)?.finish;

// ------------------------------------------------------------------ roll forward

/**
 * Rolls the desk forward one day at a time to the end of its plan. After each step the
 * rolled desk must plan exactly the rest of the original plan. Returns how many days were checked.
 */
/** Deep equality, checked as text first: thousands of these run, and the full comparison is only needed to show a difference. */
function expectSame(actual: unknown, expected: unknown, label: string): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) expect(actual, label).toEqual(expected);
}

function checkRollingDayByDay(input: DeskInput, compareOneGoEvery = 1): number {
  const whole = schedule(input);
  const lastFinish = whole.results.reduce((last, result) => (result.finish !== null && result.finish > last ? result.finish : last), input.today);
  let rolled = input;
  let days = 0;
  for (let today = addDays(input.today, 1); today <= addDays(lastFinish, 1); today = addDays(today, 1)) {
    rolled = rollForward(rolled, today);
    if (days % compareOneGoEvery === 0) {
      expectSame(rolled, rollForward(input, today), `rolled in one go to ${today}`);
    }
    const rest = schedule(rolled);
    expectSame(rest.slots, whole.slots.filter((slot) => slot.date >= today), `work from ${today}`);
    expectSame(rest.waits, whole.waits.filter((wait) => wait.date >= today), `waits from ${today}`);
    // A request finished before `today` is done; every other keeps its date and late flag.
    const expected = whole.results.map((original) =>
      original.finish !== null && original.finish < today
        ? [original.id, 'done', null, null]
        : [original.id, original.status, original.finish, original.late],
    );
    expectSame(rest.results.map((result) => [result.id, result.status, result.finish, result.late]), expected, `dates on ${today}`);
    days += 1;
  }
  return days;
}

describe('rollForward: rolling day by day, then scheduling, equals scheduling once from the start', () => {
  it.each(SET_NAMES)('%s: the baseline and every option', (name) => {
    const set = loadSet(name);
    checkRollingDayByDay(set.baseline);
    for (const option of Object.values(set.options)) checkRollingDayByDay(deskForOption(set, option));
  });

  it('the sample desk, without the rush and with it at the top', () => {
    const { baseline, rush } = loadDemoDesk();
    checkRollingDayByDay(baseline);
    checkRollingDayByDay({ ...baseline, requests: insertRequest(baseline.requests, rush, { at: 'first' }) });
  });

  it('150 random desks under both sets of rules', () => {
    let days = 0;
    for (const tidy of randomDesks) {
      // Rolling in one go is compared on every fourth day here; the sets and the sample desk compare every day.
      for (const policy of [ANY_REVIEWER, OWNER_KEEPS_STEP]) days += checkRollingDayByDay(toDesk({ ...tidy, policy }), 4);
    }
    console.log(`rolled forward day by day: ${days} days across ${randomDesks.length * 2} plans, every one equal to the original plan`);
    expect(days).toBeGreaterThan(3000);
  }, LONG_CHECK_MS);

  it('a desk with an incomplete request rolls the same way', () => {
    const input: DeskInput = {
      ...desk({ requests: [request('R1', 'Legal:2>Privacy:1'), request('R2', 'Legal:3')] }),
    };
    input.requests.push({
      id: 'GAP',
      promisedDate: null,
      steps: [toStep({ team: 'Legal', days: 2 }), { team: 'Security', days: null, reviewer: null, owner: null }],
    });
    expect(checkRollingDayByDay(input)).toBeGreaterThanOrEqual(3);
  });
});

describe('rollForward: what it records', () => {
  const input = desk({
    requests: [request('R1', 'Legal:3>Privacy:1', '2027-01-08'), request('R2', 'Legal:1>Security:2', '2027-01-08')],
  });

  it('takes the days done off each step and keeps a part-done step with its owner', () => {
    const wednesday = rollForward(input, WEDNESDAY);
    expect(wednesday.today).toBe(WEDNESDAY);
    expect(wednesday.requests).toEqual([
      {
        id: 'R1',
        promisedDate: '2027-01-08',
        steps: [
          { team: 'Legal', days: 1, reviewer: null, owner: 'Ana' },
          { team: 'Privacy', days: 1, reviewer: null, owner: null },
        ],
      },
      {
        id: 'R2',
        promisedDate: '2027-01-08',
        steps: [
          { team: 'Legal', days: 0, reviewer: null, owner: null },
          { team: 'Security', days: 1, reviewer: null, owner: 'Sam' },
        ],
      },
    ]);
  });

  it('a request that is finished has 0 days left on every step, and plans as done', () => {
    const friday = rollForward(input, '2027-01-08');
    expect(friday.requests.flatMap((r) => r.steps.map((step) => step.days))).toEqual([0, 0, 0, 0]);
    expect(schedule(friday).results.map((result) => result.status)).toEqual(['done', 'done']);
  });

  it('when any reviewer may carry on, no owner is recorded', () => {
    const wednesday = rollForward({ ...input, policy: ANY_REVIEWER }, WEDNESDAY);
    expect(wednesday.requests.flatMap((r) => r.steps.map((step) => step.owner))).toEqual([null, null, null, null]);
    expect(wednesday.requests[0].steps[0].days).toBe(1);
  });

  it('a step that has not started yet keeps its size and has no owner', () => {
    const tuesday = rollForward(input, TUESDAY);
    expect(tuesday.requests[0].steps[1]).toEqual({ team: 'Privacy', days: 1, reviewer: null, owner: null });
  });

  it('rolling over a weekend or to a day off takes nothing extra off', () => {
    const friday = desk({ today: '2027-01-08', requests: [request('R1', 'Legal:3')] });
    expect(rollForward(friday, '2027-01-09').requests[0].steps[0].days).toBe(2);
    expect(rollForward(friday, '2027-01-11').requests[0].steps[0].days).toBe(2);
    expect(rollForward(friday, '2027-01-12').requests[0].steps[0].days).toBe(1);
  });

  it('keeps everything else about the desk, and leaves its input untouched', () => {
    const before = JSON.stringify(input);
    const rolled = rollForward(input, WEDNESDAY);
    expect(JSON.stringify(input)).toBe(before);
    expect({ ...rolled, today: input.today, requests: input.requests }).toEqual(input);
  });

  it('refuses a date that is not a date', () => {
    expect(() => rollForward(input, 'tomorrow')).toThrow(SchedulerError);
  });
});

describe('the clock is always given, never read', () => {
  it('rolling to the same day, or to an earlier one, changes nothing, and hands back a copy (review note L2-11)', () => {
    const input = desk({ requests: [request('R1', 'Legal:2')] });
    for (const day of [MONDAY, '2027-01-01']) {
      const rolled = rollForward(input, day);
      expect(rolled).toEqual(input);
      expect(rolled).not.toBe(input);
      // Changing the copy leaves the desk it came from alone.
      rolled.requests[0].steps[0].days = 9;
      rolled.absences.push({ reviewer: 'Ana', date: MONDAY });
      expect(input.requests[0].steps[0].days).toBe(2);
      expect(input.absences).toEqual([]);
    }
  });

  it('a frozen desk gives the same plan whenever it is asked', () => {
    const { baseline } = loadDemoDesk();
    expect(schedule(rollForward(baseline, baseline.today))).toEqual(schedule(baseline));
  });

  it('no scheduler file asks the system for the time', () => {
    const folder = fileURLToPath(new URL('../../src/scheduler/', import.meta.url));
    const files = readdirSync(folder).filter((name) => name.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(5);
    for (const name of files) {
      const source = readFileSync(`${folder}${name}`, 'utf8');
      expect(source, name).not.toMatch(/Date\.now\s*\(|new Date\(\s*\)|performance\.now|Math\.random/);
    }
  });
});

// ------------------------------------------------------------------ uncertainty

const gapStep = (team: string | null, days: number | null): Step => ({ team, days, reviewer: null, owner: null });

describe("set C's ticket with no size (DESK-440: Legal 1 day, then Security, size to be decided)", () => {
  const set = loadSet('set-c');
  const unsized: QueuedRequest = {
    id: 'DESK-440',
    promisedDate: '2027-01-29',
    steps: [gapStep('Legal', 1), gapStep('Security', null)],
  };
  const withTicket = (policy: Partial<Policy>): DeskInput => ({
    ...set.baseline,
    policy,
    requests: [...set.baseline.requests, unsized],
  });

  it('gets no date and says its Security step has no size', () => {
    const plan = schedule(withTicket(ANY_REVIEWER));
    expect(plan.results.at(-1)).toMatchObject({
      id: 'DESK-440',
      status: 'none',
      finish: null,
      late: null,
      missing: [{ request: 'DESK-440', step: 1, what: 'size' }],
    });
  });

  it("under set C's own rules it is last in the queue, so every other date is firm and matches the key", () => {
    const plan = schedule(withTicket(ANY_REVIEWER));
    const others = plan.results.slice(0, -1);
    expect(others.map((result) => result.status)).toEqual(others.map(() => 'firm'));
    for (const row of set.key.filter((keyRow) => keyRow.option === 'baseline')) {
      expect([row.requestId, finishOf(plan, row.requestId)]).toEqual([row.requestId, row.finish]);
    }
  });

  it('under the product rules, the dates it could change are marked uncertain because of it, ahead of it in the queue', () => {
    const plan = schedule(withTicket(OWNER_KEEPS_STEP));
    const uncertain = plan.results.filter((result) => result.status === 'uncertain');
    const firm = plan.results.filter((result) => result.status === 'firm');
    expect(uncertain.length).toBeGreaterThan(0);
    expect(firm.length).toBeGreaterThan(0);
    expect(uncertain.every((result) => JSON.stringify(result.uncertainBecause) === '["DESK-440"]')).toBe(true);
    expect(firm.every((result) => result.uncertainBecause.length === 0)).toBe(true);
    // Whatever size Security later gives it, a firm date does not move.
    for (const days of [1, 2, 3, 5, 10]) {
      const sized = schedule({
        ...withTicket(OWNER_KEEPS_STEP),
        requests: [...set.baseline.requests, { ...unsized, steps: [gapStep('Legal', 1), gapStep('Security', days)] }],
      });
      for (const result of firm) expect([result.id, finishOf(sized, result.id)]).toEqual([result.id, result.finish]);
    }
  });
});

describe('which dates a gap can change', () => {
  const gap = (steps: Step[]): QueuedRequest => ({ id: 'GAP', promisedDate: null, steps });

  it('any reviewer may do each day: only requests behind the gap that could compete with it', () => {
    const input: DeskInput = {
      ...desk({ policy: ANY_REVIEWER }),
      requests: [
        ...desk({ requests: [request('AHEAD', 'Security:2')] }).requests,
        gap([gapStep('Security', null)]),
        ...desk({ requests: [request('BEHIND-SAME-TEAM', 'Security:1'), request('BEHIND-OTHER-TEAM', 'Legal:1')] }).requests,
      ],
    };
    const plan = schedule(input);
    expect(plan.results.map((result) => [result.id, result.status, result.uncertainBecause])).toEqual([
      ['AHEAD', 'firm', []],
      ['GAP', 'none', []],
      ['BEHIND-SAME-TEAM', 'uncertain', ['GAP']],
      ['BEHIND-OTHER-TEAM', 'firm', []],
    ]);
  });

  it('the owner keeps the step: a request ahead of the gap can be changed too', () => {
    const input: DeskInput = {
      ...desk({}),
      requests: [
        ...desk({ requests: [request('AHEAD', 'Privacy:1>Security:1')] }).requests,
        gap([gapStep('Security', null)]),
      ],
    };
    expect(statusOf(schedule(input), 'AHEAD')).toBe('uncertain');
    expect(statusOf(schedule({ ...input, policy: ANY_REVIEWER }), 'AHEAD')).toBe('firm');
  });

  it('a request that finishes before the gap can open stays firm', () => {
    // GAP needs Legal on Monday and Tuesday before its unsized Security step, so that step can open on Wednesday at the earliest.
    const input: DeskInput = {
      ...desk({}),
      requests: [
        ...desk({ requests: [request('DONE-TUESDAY', 'Security:2'), request('STARTS-WEDNESDAY', 'Privacy:2>Security:1')] }).requests,
        gap([gapStep('Legal', 2), gapStep('Security', null)]),
      ],
    };
    const plan = schedule(input);
    expect([finishOf(plan, 'DONE-TUESDAY'), statusOf(plan, 'DONE-TUESDAY')]).toEqual([TUESDAY, 'firm']);
    expect([finishOf(plan, 'STARTS-WEDNESDAY'), statusOf(plan, 'STARTS-WEDNESDAY')]).toEqual([WEDNESDAY, 'uncertain']);
  });

  it('uncertainty passes on: a request the gap can delay can delay another in turn', () => {
    // GAP can hold Sam. That can delay CHAIN's Security step, and so its Privacy step, which LAST then waits behind.
    const input: DeskInput = {
      ...desk({ policy: ANY_REVIEWER }),
      requests: [
        gap([gapStep('Security', null)]),
        ...desk({ requests: [request('CHAIN', 'Security:1>Privacy:1'), request('LAST', 'Privacy:3'), request('APART', 'Legal:2')] }).requests,
      ],
    };
    const plan = schedule(input);
    expect(plan.results.map((result) => [result.id, result.status])).toEqual([
      ['GAP', 'none'],
      ['CHAIN', 'uncertain'],
      ['LAST', 'uncertain'],
      ['APART', 'firm'],
    ]);
  });

  it('a step that names another reviewer on the same team is out of reach', () => {
    const input: DeskInput = {
      ...desk({ policy: ANY_REVIEWER }),
      requests: [
        gap([{ team: 'Legal', days: null, reviewer: 'Ana', owner: null }]),
        ...desk({ requests: [request('BEN-ONLY', 'Legal[Ben]:2'), request('ANYONE', 'Legal:2')] }).requests,
      ],
    };
    const plan = schedule(input);
    expect(statusOf(plan, 'BEN-ONLY')).toBe('firm');
    expect(statusOf(plan, 'ANYONE')).toBe('uncertain');
  });

  it('a request with no steps, or a step with no team, could need anyone', () => {
    const others = desk({ requests: [request('R1', 'Legal:1'), request('R2', 'Security:1')] }).requests;
    for (const steps of [[], [gapStep(null, 2)]]) {
      const plan = schedule({ ...desk({}), requests: [gap(steps), ...others] });
      expect(plan.results.map((result) => result.status)).toEqual(['none', 'uncertain', 'uncertain']);
    }
  });

  it('a step for a team with nobody on it holds no reviewer, but the steps after it are open', () => {
    const input: DeskInput = {
      ...desk({}),
      teams: [...desk({}).teams, { id: 'Finance', name: 'Finance' }],
      requests: [
        gap([gapStep('Finance', 1)]),
        ...desk({ requests: [request('R1', 'Legal:1')] }).requests,
      ],
    };
    expect(statusOf(schedule(input), 'R1')).toBe('firm');
    const thenLegal = { ...input, requests: [gap([gapStep('Finance', 1), gapStep('Legal', 1)]), input.requests[1]] };
    expect(statusOf(schedule(thenLegal), 'R1')).toBe('uncertain');
  });

  it('two incomplete requests: each date names the ones that could change it, in queue order', () => {
    const input: DeskInput = {
      ...desk({}),
      requests: [
        { id: 'GAP-1', promisedDate: null, steps: [gapStep('Legal', null)] },
        ...desk({ requests: [request('LEGAL', 'Legal:1'), request('BOTH', 'Legal:1>Security:1'), request('PRIVACY', 'Privacy:1')] }).requests,
        { id: 'GAP-2', promisedDate: null, steps: [gapStep('Security', null)] },
      ],
    };
    const plan = schedule(input);
    expect(plan.results.map((result) => [result.id, result.status, result.uncertainBecause])).toEqual([
      ['GAP-1', 'none', []],
      ['LEGAL', 'uncertain', ['GAP-1']],
      ['BOTH', 'uncertain', ['GAP-1', 'GAP-2']],
      ['PRIVACY', 'firm', []],
      ['GAP-2', 'none', []],
    ]);
  });
});

describe('a firm date never moves, however the gap is filled (150 random desks, both sets of rules)', () => {
  it('missing size, missing team, and no steps at all', () => {
    let firmChecked = 0;
    let uncertainSeen = 0;
    let moved = 0;
    randomDesks.forEach((tidy, index) => {
      for (const policy of [ANY_REVIEWER, OWNER_KEEPS_STEP]) {
        const base = toDesk({ ...tidy, policy });
        const teams = base.teams.map((team) => team.id);
        // Pick one request and one of its steps, differently for each desk.
        const at = index % base.requests.length;
        const victim = base.requests[at];
        const stepAt = index % victim.steps.length;
        const withSteps = (steps: Step[]): DeskInput => ({
          ...base,
          requests: base.requests.map((r, i) => (i === at ? { ...r, steps } : r)),
        });
        const replaceStep = (step: Step) => victim.steps.map((original, i) => (i === stepAt ? step : original));

        const gaps: { open: DeskInput; fills: DeskInput[] }[] = [
          {
            open: withSteps(replaceStep({ ...victim.steps[stepAt], days: null })),
            fills: [1, 2, 3, 5, 9].map((days) => withSteps(replaceStep({ ...victim.steps[stepAt], days }))),
          },
          {
            open: withSteps(replaceStep({ team: null, days: 2, reviewer: null, owner: null })),
            fills: teams.flatMap((team) => [1, 4].map((days) => withSteps(replaceStep({ team, days, reviewer: null, owner: null })))),
          },
          {
            open: withSteps([]),
            fills: teams.flatMap((team) => [
              withSteps([gapStep(team, 1)]),
              withSteps([gapStep(team, 3), gapStep(teams[0], 2)]),
            ]),
          },
        ];

        for (const { open, fills } of gaps) {
          const plan = schedule(open);
          expect(plan.results[at].status).toBe('none');
          const firm = plan.results.filter((result) => result.status === 'firm');
          uncertainSeen += plan.results.filter((result) => result.status === 'uncertain').length;
          for (const filled of fills) {
            const after = schedule(filled);
            for (const result of firm) {
              expect([index, result.id, finishOf(after, result.id)]).toEqual([index, result.id, result.finish]);
              firmChecked += 1;
            }
            moved += plan.results.filter((r) => r.status === 'uncertain' && finishOf(after, r.id) !== r.finish).length;
          }
        }
      }
    });
    console.log(
      `${firmChecked} firm dates checked against filled-in gaps, none moved; ` +
        `${uncertainSeen} dates were marked uncertain, and uncertain dates did move ${moved} times`,
    );
    expect(firmChecked).toBeGreaterThan(5000);
    expect(uncertainSeen).toBeGreaterThan(500);
    expect(moved).toBeGreaterThan(100);
  }, LONG_CHECK_MS);
});

describe('uncertain is only about dates that exist', () => {
  it('a finished request is done, not uncertain; the incomplete one is none', () => {
    const input: DeskInput = {
      ...desk({}),
      requests: [
        { id: 'FINISHED', promisedDate: null, steps: [gapStep('Legal', 0)] },
        { id: 'GAP', promisedDate: THURSDAY, steps: [gapStep('Legal', null)] },
      ],
    };
    expect(schedule(input).results.map((result) => [result.id, result.status, result.late])).toEqual([
      ['FINISHED', 'done', null],
      ['GAP', 'none', null],
    ]);
  });
});

describe('rollForward and the plan\'s last day (review L2-6, objection accepted)', () => {
  it('keeps an explicit last day, which is a fixed calendar end; the default horizon moves with today', () => {
    const fixed = desk({ lastDay: '2027-01-29', requests: [request('R1', 'Legal:3')] });
    const rolledFixed = rollForward(fixed, WEDNESDAY);
    expect(rolledFixed.lastDay).toBe('2027-01-29');
    expect(schedule(rolledFixed).lastDay).toBe('2027-01-29');

    const open = desk({ requests: [request('R1', 'Legal:3')] });
    const rolledOpen = rollForward(open, WEDNESDAY);
    expect(rolledOpen.lastDay).toBeUndefined();
    expect(schedule(open).lastDay).toBe('2028-01-04');
    expect(schedule(rolledOpen).lastDay).toBe('2028-01-06');
  });

  it('rolling past an explicit last day leaves what is unfinished past the horizon, without an error', () => {
    const input = desk({ lastDay: '2027-01-05', requests: [request('R1', 'Legal:5', '2027-01-05')] });
    const rolled = rollForward(input, '2027-01-07');
    expect(schedule(rolled).results[0]).toMatchObject({ status: 'past-horizon', finish: null, late: true });
  });
});
