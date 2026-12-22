import { describe, expect, it } from 'vitest';
import { checkPlan } from '../../eval/lib/check-plan';
import { loadSet } from '../../eval/lib/load';
import { parseSteps } from '../../eval/lib/notation';
import { toDesk, type TidyDesk, type TidyRequest } from '../../eval/lib/tidy';
import type { DeskInput, Plan, Policy, Step } from '../../shared/scheduler';
import { schedule } from '../../src/scheduler';

/** What the plan says beyond the finish date: who works on what each day, and why a request waited. */

const ANY_REVIEWER: Partial<Policy> = { stickyOwner: false, reviewerOrder: 'listed' };
const OWNER_KEEPS_STEP: Partial<Policy> = { stickyOwner: true, reviewerOrder: 'listed' };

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
    ],
    absences: [],
    holidays: [],
    requests: [],
    policy: OWNER_KEEPS_STEP,
    ...overrides,
  });
}

const step = (overrides: Partial<Step>): Step => ({ team: 'Legal', days: 1, reviewer: null, owner: null, ...overrides });
const waitsOf = (plan: Plan, id: string) => plan.waits.filter((wait) => wait.request === id);
const slotsOf = (plan: Plan, id: string) => plan.slots.filter((slot) => slot.request === id);
const resultOf = (plan: Plan, id: string) => {
  const result = plan.results.find((candidate) => candidate.id === id);
  if (result === undefined) throw new Error(`no result for ${id}`);
  return result;
};

describe('the Globex example (validation note 1, section 1)', () => {
  // One Legal reviewer; one Privacy reviewer, away Wednesday. The rush takes Monday's only Legal day.
  const input = desk({
    reviewers: [
      { id: 'Legal reviewer', team: 'Legal' },
      { id: 'Privacy reviewer', team: 'Privacy' },
    ],
    absences: [{ reviewer: 'Privacy reviewer', date: WEDNESDAY }],
    requests: [
      request('Rush', 'Legal:1', MONDAY),
      request('Globex', 'Legal:1>Privacy:1', WEDNESDAY),
      request('HR', 'Legal:1', TUESDAY),
    ],
  });
  const plan = schedule(input);

  it('Globex finishes Thursday, a day after its promised Wednesday', () => {
    expect(resultOf(plan, 'Globex')).toMatchObject({ finish: THURSDAY, late: true, status: 'firm' });
  });

  it('and the plan says why: the Privacy reviewer is away on Wednesday', () => {
    expect(waitsOf(plan, 'Globex')).toEqual([
      {
        date: MONDAY,
        request: 'Globex',
        step: 0,
        reason: 'busy',
        detail: {
          team: 'Legal',
          limitedTo: 'team',
          blockers: [{ reviewer: 'Legal reviewer', why: 'busy', request: 'Rush', step: 0 }],
        },
      },
      {
        date: WEDNESDAY,
        request: 'Globex',
        step: 1,
        reason: 'away',
        detail: { team: 'Privacy', limitedTo: 'team', blockers: [{ reviewer: 'Privacy reviewer', why: 'away' }] },
      },
    ]);
  });

  it('without the rush, Globex finishes Tuesday and never waits', () => {
    const before = schedule({ ...input, requests: input.requests.slice(1) });
    expect(resultOf(before, 'Globex')).toMatchObject({ finish: TUESDAY, late: false });
    expect(waitsOf(before, 'Globex')).toEqual([]);
  });

  it('take away the Wednesday absence and Globex is on time', () => {
    expect(resultOf(schedule({ ...input, absences: [] }), 'Globex')).toMatchObject({ finish: WEDNESDAY, late: false });
  });

  it("the same answer in set A: Globex (R02) finishes Thursday because Priya is away Wednesday", () => {
    const setA = schedule(loadSet('set-a').baseline);
    expect(resultOf(setA, 'R02').finish).toBe(THURSDAY);
    expect(waitsOf(setA, 'R02').map((wait) => [wait.date, wait.reason, wait.detail.blockers])).toEqual([
      [TUESDAY, 'busy', [{ reviewer: 'Priya', why: 'busy', request: 'R01', step: 1 }]],
      [WEDNESDAY, 'away', [{ reviewer: 'Priya', why: 'away' }]],
    ]);
  });
});

describe('slots: who works on what each day', () => {
  const input = desk({
    requests: [request('R1', 'Legal:2>Privacy:1'), request('R2', 'Legal:1')],
  });
  const plan = schedule(input);

  it('lists every day of work by date, then by place in the queue', () => {
    expect(plan.slots).toEqual([
      { date: MONDAY, reviewer: 'Ana', request: 'R1', step: 0 },
      { date: MONDAY, reviewer: 'Ben', request: 'R2', step: 0 },
      { date: TUESDAY, reviewer: 'Ana', request: 'R1', step: 0 },
      { date: WEDNESDAY, reviewer: 'Maya', request: 'R1', step: 1 },
    ]);
    expect(plan.waits).toEqual([]);
  });

  it('each step says who may do it, when it starts and ends, and who did it', () => {
    expect(resultOf(plan, 'R1').steps).toEqual([
      { team: 'Legal', days: 2, eligible: ['Ana', 'Ben'], limitedTo: 'team', start: MONDAY, finish: TUESDAY, workedBy: ['Ana'] },
      { team: 'Privacy', days: 1, eligible: ['Maya'], limitedTo: 'team', start: WEDNESDAY, finish: WEDNESDAY, workedBy: ['Maya'] },
    ]);
  });

  it('when any reviewer may carry on, a step can pass from one to another', () => {
    const handover = schedule(
      desk({
        absences: [{ reviewer: 'Ana', date: TUESDAY }],
        requests: [request('R1', 'Legal:2')],
        policy: ANY_REVIEWER,
      }),
    );
    expect(slotsOf(handover, 'R1').map((slot) => slot.reviewer)).toEqual(['Ana', 'Ben']);
    expect(resultOf(handover, 'R1').steps[0].workedBy).toEqual(['Ana', 'Ben']);
  });

  it('a named step lists only that reviewer', () => {
    const named = schedule(desk({ requests: [request('R1', 'Legal[Ben]:1')] }));
    expect(resultOf(named, 'R1').steps[0]).toMatchObject({ eligible: ['Ben'], limitedTo: 'named', workedBy: ['Ben'] });
  });
});

describe('waits: why a request got no work on a working day', () => {
  it('away: the only people who could do it are out', () => {
    const plan = schedule(desk({ absences: [{ reviewer: 'Maya', date: MONDAY }], requests: [request('R1', 'Privacy:1')] }));
    expect(waitsOf(plan, 'R1')).toEqual([
      {
        date: MONDAY,
        request: 'R1',
        step: 0,
        reason: 'away',
        detail: { team: 'Privacy', limitedTo: 'team', blockers: [{ reviewer: 'Maya', why: 'away' }] },
      },
    ]);
  });

  it('busy: they are all on requests higher in the queue', () => {
    const plan = schedule(
      desk({ requests: [request('R1', 'Legal:1'), request('R2', 'Legal:1'), request('R3', 'Legal:1')] }),
    );
    expect(waitsOf(plan, 'R3')).toEqual([
      {
        date: MONDAY,
        request: 'R3',
        step: 0,
        reason: 'busy',
        detail: {
          team: 'Legal',
          limitedTo: 'team',
          blockers: [
            { reviewer: 'Ana', why: 'busy', request: 'R1', step: 0 },
            { reviewer: 'Ben', why: 'busy', request: 'R2', step: 0 },
          ],
        },
      },
    ]);
  });

  it('away and busy: one is out and the other is on something else', () => {
    const plan = schedule(
      desk({
        absences: [{ reviewer: 'Ana', date: MONDAY }],
        requests: [request('R1', 'Legal:1'), request('R2', 'Legal:1')],
      }),
    );
    const [wait] = waitsOf(plan, 'R2');
    expect(wait.reason).toBe('away-and-busy');
    expect(wait.detail.blockers).toEqual([
      { reviewer: 'Ana', why: 'away' },
      { reviewer: 'Ben', why: 'busy', request: 'R1', step: 0 },
    ]);
  });

  it('named: a teammate is free, but the step names someone who is out', () => {
    const plan = schedule(
      desk({ absences: [{ reviewer: 'Ana', date: MONDAY }], requests: [request('R1', 'Legal[Ana]:1')] }),
    );
    expect(waitsOf(plan, 'R1')[0]).toMatchObject({
      reason: 'away',
      detail: { limitedTo: 'named', blockers: [{ reviewer: 'Ana', why: 'away' }] },
    });
  });

  it('owner: the reviewer who started the step is out, and the step waits for them', () => {
    const plan = schedule(
      desk({ absences: [{ reviewer: 'Ana', date: TUESDAY }], requests: [request('R1', 'Legal:2')] }),
    );
    expect(waitsOf(plan, 'R1')).toEqual([
      {
        date: TUESDAY,
        request: 'R1',
        step: 0,
        reason: 'away',
        detail: { team: 'Legal', limitedTo: 'owner', blockers: [{ reviewer: 'Ana', why: 'away' }] },
      },
    ]);
    expect(resultOf(plan, 'R1').finish).toBe(WEDNESDAY);
  });

  it('a reviewer can be busy with a request lower in the queue when they keep a step they started', () => {
    const plan = schedule(
      desk({
        reviewers: [
          { id: 'Ana', team: 'Legal' },
          { id: 'Maya', team: 'Privacy' },
        ],
        requests: [request('X', 'Privacy:1>Legal:1'), request('B', 'Legal:2')],
      }),
    );
    expect(waitsOf(plan, 'X')).toEqual([
      {
        date: TUESDAY,
        request: 'X',
        step: 1,
        reason: 'busy',
        detail: { team: 'Legal', limitedTo: 'team', blockers: [{ reviewer: 'Ana', why: 'busy', request: 'B', step: 0 }] },
      },
    ]);
  });

  it('weekends and holidays are not waits', () => {
    const plan = schedule(desk({ today: '2027-01-08', holidays: ['2027-01-11'], requests: [request('R1', 'Legal:2')] }));
    expect(resultOf(plan, 'R1').finish).toBe('2027-01-12');
    expect(plan.waits).toEqual([]);
  });
});

describe('work already done', () => {
  it('a step with 0 days left is skipped', () => {
    const input: DeskInput = {
      ...desk({}),
      requests: [{ id: 'R1', promisedDate: null, steps: [step({ days: 0 }), step({ team: 'Privacy' })] }],
    };
    const plan = schedule(input);
    expect(plan.slots).toEqual([{ date: MONDAY, reviewer: 'Maya', request: 'R1', step: 1 }]);
    expect(resultOf(plan, 'R1').steps[0]).toMatchObject({ days: 0, start: null, finish: null, workedBy: [] });
  });

  it('a request with nothing left to do is done: no date, no work, not late', () => {
    const input: DeskInput = {
      ...desk({}),
      requests: [{ id: 'R1', promisedDate: '2027-01-01', steps: [step({ days: 0 })] }],
    };
    const plan = schedule(input);
    expect(resultOf(plan, 'R1')).toMatchObject({ status: 'done', finish: null, late: null, missing: [] });
    expect(plan.slots).toEqual([]);
  });

  it('a part-done step stays with the reviewer who started it, and waits for them', () => {
    const input: DeskInput = {
      ...desk({ absences: [{ reviewer: 'Ben', date: MONDAY }] }),
      requests: [{ id: 'R1', promisedDate: null, steps: [step({ days: 1, owner: 'Ben' })] }],
    };
    const plan = schedule(input);
    expect(resultOf(plan, 'R1')).toMatchObject({ finish: TUESDAY });
    expect(resultOf(plan, 'R1').steps[0]).toMatchObject({ eligible: ['Ben'], limitedTo: 'owner', workedBy: ['Ben'] });
    expect(waitsOf(plan, 'R1')[0].detail).toEqual({
      team: 'Legal',
      limitedTo: 'owner',
      blockers: [{ reviewer: 'Ben', why: 'away' }],
    });
  });

  it('an owner who holds a step takes nothing else, so a higher request waits for the teammate', () => {
    const input: DeskInput = {
      ...desk({ reviewers: [{ id: 'Ana', team: 'Legal' }] }),
      requests: [
        { id: 'R1', promisedDate: null, steps: [step({})] },
        { id: 'R2', promisedDate: null, steps: [step({ days: 1, owner: 'Ana' })] },
      ],
    };
    const plan = schedule(input);
    expect(resultOf(plan, 'R2').finish).toBe(MONDAY);
    expect(resultOf(plan, 'R1').finish).toBe(TUESDAY);
  });

  it('when any reviewer may carry on, a recorded owner is ignored', () => {
    const input: DeskInput = {
      ...desk({ absences: [{ reviewer: 'Ben', date: MONDAY }], policy: ANY_REVIEWER }),
      requests: [{ id: 'R1', promisedDate: null, steps: [step({ days: 1, owner: 'Ben' })] }],
    };
    const plan = schedule(input);
    expect(resultOf(plan, 'R1')).toMatchObject({ finish: MONDAY });
    expect(resultOf(plan, 'R1').steps[0]).toMatchObject({ limitedTo: 'team', workedBy: ['Ana'] });
  });

  it('two part-done steps recorded for the same owner: the higher one gets the day, the other waits', () => {
    const input: DeskInput = {
      ...desk({}),
      requests: [
        { id: 'R1', promisedDate: null, steps: [step({ days: 1, owner: 'Ana' })] },
        { id: 'R2', promisedDate: null, steps: [step({ days: 1, owner: 'Ana' })] },
      ],
    };
    const plan = schedule(input);
    expect(resultOf(plan, 'R1').finish).toBe(MONDAY);
    expect(resultOf(plan, 'R2').finish).toBe(TUESDAY);
    expect(waitsOf(plan, 'R2')[0].detail.blockers).toEqual([{ reviewer: 'Ana', why: 'busy', request: 'R1', step: 0 }]);
    expect(checkPlan(input, plan)).toEqual([]);
  });
});

describe('requests with something missing get no date, and say what is missing', () => {
  const incomplete = (steps: Step[]): DeskInput => ({
    ...desk({ requests: [request('R1', 'Legal:1>Privacy:1', WEDNESDAY)] }),
    teams: [
      { id: 'Legal', name: 'Legal' },
      { id: 'Privacy', name: 'Privacy' },
      { id: 'Finance', name: 'Finance' },
    ],
    requests: [
      { id: 'R1', promisedDate: WEDNESDAY, steps: [step({}), step({ team: 'Privacy' })] },
      { id: 'GAP', promisedDate: THURSDAY, steps },
    ],
  });

  it('no size', () => {
    const plan = schedule(incomplete([step({ days: null })]));
    expect(resultOf(plan, 'GAP')).toMatchObject({
      status: 'none',
      finish: null,
      late: null,
      missing: [{ request: 'GAP', step: 0, what: 'size' }],
    });
    expect(slotsOf(plan, 'GAP')).toEqual([]);
  });

  it('no team', () => {
    const plan = schedule(incomplete([step({ team: null })]));
    expect(resultOf(plan, 'GAP').missing).toEqual([{ request: 'GAP', step: 0, what: 'team' }]);
    expect(resultOf(plan, 'GAP').steps[0]).toMatchObject({ team: null, eligible: [] });
  });

  it('a team with nobody on it', () => {
    const plan = schedule(incomplete([step({ team: 'Finance' })]));
    expect(resultOf(plan, 'GAP').missing).toEqual([{ request: 'GAP', step: 0, what: 'reviewer' }]);
  });

  it('no steps at all', () => {
    const plan = schedule(incomplete([]));
    expect(resultOf(plan, 'GAP')).toMatchObject({ status: 'none', missing: [{ request: 'GAP', step: null, what: 'steps' }] });
  });

  it('every gap is listed, not just the first', () => {
    const plan = schedule(incomplete([step({ days: null }), step({ team: null, days: null })]));
    expect(resultOf(plan, 'GAP').missing).toEqual([
      { request: 'GAP', step: 0, what: 'size' },
      { request: 'GAP', step: 1, what: 'team' },
      { request: 'GAP', step: 1, what: 'size' },
    ]);
  });

  it('the steps before the gap are planned and take reviewers, then the request stops', () => {
    const plan = schedule(incomplete([step({}), step({ team: 'Privacy', days: null }), step({})]));
    expect(slotsOf(plan, 'GAP')).toEqual([{ date: MONDAY, reviewer: 'Ben', request: 'GAP', step: 0 }]);
    expect(resultOf(plan, 'GAP')).toMatchObject({ status: 'none', finish: null });
    expect(resultOf(plan, 'GAP').steps.map((s) => [s.start, s.finish])).toEqual([
      [MONDAY, MONDAY],
      [null, null],
      [null, null],
    ]);
    expect(waitsOf(plan, 'GAP')).toEqual([]);
  });

  it('a finished step with a blank is not a gap', () => {
    const plan = schedule(incomplete([step({ team: null, days: 0 }), step({})]));
    expect(resultOf(plan, 'GAP')).toMatchObject({ status: 'firm', finish: MONDAY, missing: [] });
  });

  it('while a request is incomplete, the other dates are marked uncertain and say because of which request', () => {
    const plan = schedule(incomplete([step({ days: null })]));
    expect(resultOf(plan, 'R1')).toMatchObject({ status: 'uncertain', finish: TUESDAY, late: false, uncertainBecause: ['GAP'] });
  });

  it('a desk where everything is complete has only firm dates', () => {
    const plan = schedule(incomplete([step({})]));
    expect(plan.results.map((result) => [result.status, result.uncertainBecause])).toEqual([
      ['firm', []],
      ['firm', []],
    ]);
  });
});
