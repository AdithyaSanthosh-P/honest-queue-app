import { describe, expect, it } from 'vitest';
import { parseSteps } from '../../eval/lib/notation';
import { toDesk, toRequest, type TidyDesk, type TidyRequest } from '../../eval/lib/tidy';
import type { DeskInput, Policy, QueuedRequest } from '../../shared/scheduler';
import { DEFAULT_POLICY, insertRequest, schedule, SchedulerError } from '../../src/scheduler';

const ANY_REVIEWER: Partial<Policy> = { stickyOwner: false, reviewerOrder: 'listed' };
const OWNER_KEEPS_STEP: Partial<Policy> = { stickyOwner: true, reviewerOrder: 'listed' };

/** Monday 4 January 2027. The week runs Mon 4 to Fri 8; the next Monday is the 11th. */
const MONDAY = '2027-01-04';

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
    policy: ANY_REVIEWER,
    ...overrides,
  });
}

function finishes(input: DeskInput): Record<string, string | null> {
  return Object.fromEntries(schedule(input).results.map((result) => [result.id, result.finish]));
}

function errorCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof SchedulerError) return error.code;
    throw error;
  }
  return undefined;
}

describe('schedule: the working week', () => {
  it('a one-day step with a free reviewer finishes today', () => {
    expect(finishes(desk({ requests: [request('R1', 'Legal:1')] }))).toEqual({ R1: '2027-01-04' });
  });

  it('the next step starts the working day after the previous one finishes', () => {
    expect(finishes(desk({ requests: [request('R1', 'Legal:1>Privacy:1')] }))).toEqual({ R1: '2027-01-05' });
  });

  it('that holds even when both steps are for the same team and another reviewer is free', () => {
    expect(finishes(desk({ requests: [request('R1', 'Legal:1>Legal:1')] }))).toEqual({ R1: '2027-01-05' });
  });

  it('nobody works at the weekend', () => {
    const input = desk({ today: '2027-01-08', requests: [request('R1', 'Legal:2')] });
    expect(finishes(input)).toEqual({ R1: '2027-01-11' });
  });

  it('a plan that starts on a Saturday starts work on Monday', () => {
    const input = desk({ today: '2027-01-09', requests: [request('R1', 'Legal:1')] });
    expect(finishes(input)).toEqual({ R1: '2027-01-11' });
  });

  it('nobody works on a holiday', () => {
    const input = desk({ holidays: ['2027-01-05'], requests: [request('R1', 'Legal:2')] });
    expect(finishes(input)).toEqual({ R1: '2027-01-06' });
  });

  it('a desk can work other days of the week', () => {
    // Sunday to Thursday: a three-day step that starts Thursday 7 Jan skips Friday and Saturday.
    const input = desk({
      today: '2027-01-07',
      requests: [request('R1', 'Privacy:3')],
      policy: { ...ANY_REVIEWER, workingWeekdays: [7, 1, 2, 3, 4] },
    });
    expect(finishes(input)).toEqual({ R1: '2027-01-11' });
  });
});

describe('schedule: who gets the work', () => {
  it('a reviewer works on one step a day, so the queue order decides who waits', () => {
    const input = desk({
      reviewers: [{ id: 'Ana', team: 'Legal' }],
      requests: [request('R1', 'Legal:1'), request('R2', 'Legal:1')],
    });
    expect(finishes(input)).toEqual({ R1: '2027-01-04', R2: '2027-01-05' });
  });

  it('two reviewers on a team take two requests on the same day', () => {
    const input = desk({ requests: [request('R1', 'Legal:1'), request('R2', 'Legal:1')] });
    expect(finishes(input)).toEqual({ R1: '2027-01-04', R2: '2027-01-04' });
  });

  it('a step can never have two reviewers on the same day', () => {
    expect(finishes(desk({ requests: [request('R1', 'Legal:2')] }))).toEqual({ R1: '2027-01-05' });
  });

  it('an absent reviewer is not free', () => {
    const input = desk({
      absences: [{ reviewer: 'Maya', date: '2027-01-04' }],
      requests: [request('R1', 'Privacy:1')],
    });
    expect(finishes(input)).toEqual({ R1: '2027-01-05' });
  });

  it('a named step waits for that reviewer even when a teammate is free', () => {
    const input = desk({
      absences: [{ reviewer: 'Ana', date: '2027-01-04' }],
      requests: [request('R1', 'Legal[Ana]:1')],
    });
    expect(finishes(input)).toEqual({ R1: '2027-01-05' });
  });

  it('a request that can not be served today does not block the ones below it', () => {
    const input = desk({
      absences: [{ reviewer: 'Ana', date: '2027-01-04' }],
      requests: [request('R1', 'Legal[Ana]:1'), request('R2', 'Legal:1')],
    });
    expect(finishes(input)).toEqual({ R1: '2027-01-05', R2: '2027-01-04' });
  });

  it('listed order offers work to the first reviewer listed; alphabetical order goes by name', () => {
    // Zed is listed first and away on Tuesday. If Zed takes R1 on Monday, R1 waits for Zed on Tuesday.
    const input = desk({
      reviewers: [
        { id: 'Zed', team: 'Legal' },
        { id: 'Amy', team: 'Legal' },
      ],
      absences: [{ reviewer: 'Zed', date: '2027-01-05' }],
      requests: [request('R1', 'Legal:2')],
      policy: OWNER_KEEPS_STEP,
    });
    expect(finishes(input)).toEqual({ R1: '2027-01-06' });
    expect(finishes({ ...input, policy: { stickyOwner: true, reviewerOrder: 'alphabetical' } })).toEqual({
      R1: '2027-01-05',
    });
  });

  it('alphabetical order uses the name, not the id, and the id only to break a tie', () => {
    const input: DeskInput = {
      ...desk({ requests: [request('R1', 'Legal:1')] }),
      reviewers: [
        { id: 'r-1', team: 'Legal', name: 'Sam' },
        { id: 'r-3', team: 'Legal', name: 'Alex' },
        { id: 'r-2', team: 'Legal', name: 'Alex' },
      ],
      policy: { stickyOwner: true, reviewerOrder: 'alphabetical' },
    };
    const plan = schedule(input);
    expect(plan.results[0].steps[0].eligible).toEqual(['r-2', 'r-3', 'r-1']);
    expect(plan.slots[0].reviewer).toBe('r-2');
  });
});

describe('schedule: the reviewer who starts a step keeps it', () => {
  const twoDayStep = desk({
    absences: [{ reviewer: 'Ana', date: '2027-01-05' }],
    requests: [request('R1', 'Legal:2')],
  });

  it('the step waits while its owner is away, though a teammate is free', () => {
    expect(finishes({ ...twoDayStep, policy: OWNER_KEEPS_STEP })).toEqual({ R1: '2027-01-06' });
  });

  it('without that rule the teammate carries on the next day', () => {
    expect(finishes({ ...twoDayStep, policy: ANY_REVIEWER })).toEqual({ R1: '2027-01-05' });
  });

  it('a reviewer holding a step takes no other work, and is not free the day it ends', () => {
    const input = desk({
      reviewers: [{ id: 'Ana', team: 'Legal' }],
      requests: [request('R1', 'Legal:2'), request('R2', 'Legal:1')],
      policy: OWNER_KEEPS_STEP,
    });
    // Ana: R1 on Mon and Tue. R2 can only start on Wed.
    expect(finishes(input)).toEqual({ R1: '2027-01-05', R2: '2027-01-06' });
  });

  it('a step is only handed to a reviewer who is in that day', () => {
    const input = desk({
      absences: [{ reviewer: 'Ana', date: '2027-01-04' }],
      requests: [request('R1', 'Legal:2')],
      policy: OWNER_KEEPS_STEP,
    });
    // Ben takes it on Monday and keeps it.
    expect(finishes(input)).toEqual({ R1: '2027-01-05' });
  });

  it('is the default when no policy is given', () => {
    expect(DEFAULT_POLICY).toEqual({ ...OWNER_KEEPS_STEP, workingWeekdays: [1, 2, 3, 4, 5] });
    const withoutPolicy: DeskInput = { ...twoDayStep };
    delete withoutPolicy.policy;
    expect(schedule(withoutPolicy).policy).toEqual(DEFAULT_POLICY);
    expect(finishes(withoutPolicy)).toEqual({ R1: '2027-01-06' });
  });

  it('a policy that sets one rule keeps the defaults for the others', () => {
    expect(schedule({ ...twoDayStep, policy: { stickyOwner: false } }).policy).toEqual({
      stickyOwner: false,
      reviewerOrder: 'listed',
      workingWeekdays: [1, 2, 3, 4, 5],
    });
  });
});

describe('schedule: late or not', () => {
  const outcome = (input: DeskInput) =>
    schedule(input).results.map(({ id, finish, late, status }) => ({ id, finish, late, status }));

  it('finishing on the promised day is on time; the day after is late', () => {
    const input = desk({
      requests: [request('R1', 'Legal:1>Privacy:1', '2027-01-05'), request('R2', 'Legal:1>Privacy:1', '2027-01-05')],
    });
    expect(outcome(input)).toEqual([
      { id: 'R1', finish: '2027-01-05', late: false, status: 'firm' },
      { id: 'R2', finish: '2027-01-06', late: true, status: 'firm' },
    ]);
  });

  it('a request with no promised date is never called late', () => {
    const [result] = schedule(desk({ requests: [request('R1', 'Legal:1')] })).results;
    expect(result.promisedDate).toBeNull();
    expect(result.late).toBeNull();
  });

  it('an empty queue gives an empty plan', () => {
    expect(schedule(desk({}))).toMatchObject({ today: MONDAY, results: [], slots: [], waits: [] });
  });

  it('each result carries its place in the queue', () => {
    const input = desk({ requests: [request('R1', 'Legal:1'), request('R2', 'Legal:1')] });
    expect(schedule(input).results.map((result) => result.position)).toEqual([0, 1]);
  });
});

describe('schedule: same inputs, same answer', () => {
  const input = desk({
    absences: [{ reviewer: 'Maya', date: '2027-01-06' }],
    holidays: ['2027-01-07'],
    requests: [
      request('R1', 'Legal:2>Privacy:1', '2027-01-06'),
      request('R2', 'Legal[Ana]:1>Privacy:2', '2027-01-08'),
      request('R3', 'Privacy:1>Legal:3', '2027-01-12'),
    ],
  });

  it('gives the same plan every time', () => {
    expect(schedule(input)).toEqual(schedule(input));
  });

  it('leaves its input untouched', () => {
    const before = JSON.stringify(input);
    schedule(input);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('schedule: inputs it refuses', () => {
  const oneStep = (step: Partial<QueuedRequest['steps'][number]>): DeskInput => ({
    ...desk({}),
    requests: [
      { id: 'R1', promisedDate: null, steps: [{ team: 'Legal', days: 1, reviewer: null, owner: null, ...step }] },
    ],
  });

  it.each([
    ['BAD_DATE', desk({ today: '04/01/2027' })],
    ['BAD_DATE', desk({ today: '2027-02-30' })],
    ['BAD_DATE', desk({ lastDay: 'soon' })],
    ['BAD_DATE', desk({ holidays: ['next Monday'] })],
    ['BAD_DATE', desk({ absences: [{ reviewer: 'Ana', date: '2027-13-01' }] })],
    ['BAD_DATE', desk({ requests: [request('R1', 'Legal:1', 'Friday')] })],
    ['DUPLICATE_REVIEWER', desk({ reviewers: [{ id: 'Ana', team: 'Legal' }, { id: 'Ana', team: 'Privacy' }] })],
    ['UNKNOWN_REVIEWER', desk({ absences: [{ reviewer: 'Nobody', date: MONDAY }] })],
    ['DUPLICATE_REQUEST', desk({ requests: [request('R1', 'Legal:1'), request('R1', 'Legal:1')] })],
    ['BAD_STEP', oneStep({ days: -1 })],
    ['BAD_STEP', oneStep({ days: 1.5 })],
    ['BAD_STEP', oneStep({ team: 'Finance' })],
    ['UNKNOWN_REVIEWER', oneStep({ reviewer: 'Zoe' })],
    ['UNKNOWN_REVIEWER', oneStep({ owner: 'Zoe' })],
    ['BAD_STEP', oneStep({ reviewer: 'Maya' })],
    ['BAD_STEP', oneStep({ owner: 'Maya' })],
  ])('%s', (code, input) => {
    expect(errorCode(() => schedule(input))).toBe(code);
  });

  it('a request still unfinished on the last day is past the horizon; everyone else keeps their date (CR-2, review L2-6)', () => {
    const input = desk({
      lastDay: '2027-01-05',
      requests: [request('R1', 'Legal:1', '2027-01-04'), request('R2', 'Privacy:3', '2027-01-05'), request('R3', 'Privacy:2', '2027-01-20')],
    });
    const plan = schedule(input);
    expect(plan.lastDay).toBe('2027-01-05');
    expect(plan.results.map(({ id, status, finish, late }) => ({ id, status, finish, late }))).toEqual([
      { id: 'R1', status: 'firm', finish: '2027-01-04', late: false },
      // Promised on or before the last day, and still not done on it: it can only be late.
      { id: 'R2', status: 'past-horizon', finish: null, late: true },
      // Promised after the last day: whether it will be late can't be told.
      { id: 'R3', status: 'past-horizon', finish: null, late: null },
    ]);
    // The plan stops at the last day.
    expect(plan.slots.every((slot) => slot.date <= '2027-01-05')).toBe(true);
  });

  it('one over-long request no longer stops the whole desk (review L2-6)', () => {
    const plan = schedule(desk({ requests: [request('HUGE', 'Legal:400'), request('R2', 'Legal:1'), request('R3', 'Privacy:1')] }));
    expect(plan.results.map(({ id, status, finish }) => [id, status, finish])).toEqual([
      ['HUGE', 'past-horizon', null],
      ['R2', 'firm', '2027-01-04'],
      ['R3', 'firm', '2027-01-04'],
    ]);
    expect(plan.lastDay).toBe('2028-01-04');
  });

  it('a plan that finishes exactly on the last day is fine', () => {
    const input = desk({ lastDay: '2027-01-06', requests: [request('R2', 'Privacy:3')] });
    expect(finishes(input)).toEqual({ R2: '2027-01-06' });
  });
});

describe('insertRequest', () => {
  const queue = [request('R1', 'Legal:1'), request('R2', 'Legal:1'), request('R3', 'Legal:1')].map(toRequest);
  const rush = toRequest(request('RUSH', 'Legal:1'));
  const ids = (list: QueuedRequest[]) => list.map((item) => item.id);

  it('puts the request first, last, just ahead of another, or at a numbered place', () => {
    expect(ids(insertRequest(queue, rush, { at: 'first' }))).toEqual(['RUSH', 'R1', 'R2', 'R3']);
    expect(ids(insertRequest(queue, rush, { at: 'last' }))).toEqual(['R1', 'R2', 'R3', 'RUSH']);
    expect(ids(insertRequest(queue, rush, { before: 'R3' }))).toEqual(['R1', 'R2', 'RUSH', 'R3']);
    expect(ids(insertRequest(queue, rush, { index: 1 }))).toEqual(['R1', 'RUSH', 'R2', 'R3']);
    expect(ids(insertRequest(queue, rush, { index: 99 }))).toEqual(['R1', 'R2', 'R3', 'RUSH']);
  });

  it('returns a new queue and leaves the old one alone', () => {
    insertRequest(queue, rush, { at: 'first' });
    expect(ids(queue)).toEqual(['R1', 'R2', 'R3']);
  });

  it('refuses a request that is already queued, or a place that does not exist', () => {
    expect(errorCode(() => insertRequest(queue, queue[0], { at: 'last' }))).toBe('DUPLICATE_REQUEST');
    expect(errorCode(() => insertRequest(queue, rush, { before: 'R9' }))).toBe('UNKNOWN_REQUEST');
  });
});

describe('a policy from storage is checked, field by field (review L2-5)', () => {
  const base = desk({ requests: [request('R1', 'Legal:2')] });

  it('a field left undefined takes its default', () => {
    const policy = { stickyOwner: undefined, reviewerOrder: undefined, workingWeekdays: undefined } as unknown as Partial<Policy>;
    expect(schedule({ ...base, policy }).policy).toEqual(DEFAULT_POLICY);
    expect(schedule({ ...base, policy: null as unknown as Partial<Policy> }).policy).toEqual(DEFAULT_POLICY);
  });

  it.each<[string, unknown]>([
    ['a working week that is null', { workingWeekdays: null }],
    ['an empty working week', { workingWeekdays: [] }],
    ['a day of the week outside 1 to 7', { workingWeekdays: [0, 1, 2] }],
    ['a day of the week that is not whole', { workingWeekdays: [1.5] }],
    ['the same day twice', { workingWeekdays: [1, 1, 2] }],
    ['an unknown reviewer order', { reviewerOrder: 'random' }],
    ['an owner rule that is not true or false', { stickyOwner: 'yes' }],
  ])('%s is refused with BAD_INPUT', (_name, policy) => {
    expect(errorCode(() => schedule({ ...base, policy: policy as Partial<Policy> }))).toBe('BAD_INPUT');
  });
});

describe('a queue position must be a finite number (review L2-4)', () => {
  const queue = [request('R1', 'Legal:1'), request('R2', 'Legal:1')].map(toRequest);
  const rush = toRequest(request('RUSH', 'Legal:1'));

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('insertRequest refuses %s', (index) => {
    expect(errorCode(() => insertRequest(queue, rush, { index }))).toBe('BAD_INPUT');
  });
});
