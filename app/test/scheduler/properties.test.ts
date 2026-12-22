import { describe, expect, it } from 'vitest';
import { checkPlan } from '../../eval/lib/check-plan';
import { randomDesk, widenDesk } from '../../eval/lib/random-desk';
import { toDesk, toRequest } from '../../eval/lib/tidy';
import { fromDayNumber, toDayNumber, weekdayOf } from '../../shared/dates';
import type { DeskInput, Plan, Policy, QueuedRequest, RequestId } from '../../shared/scheduler';
import { compareOffers, insertRequest, schedule } from '../../src/scheduler';

/**
 * Properties the scheduler keeps on any desk, checked on seeded random desks (plan T-106,
 * worded as CR-1 agreed). Each failure message carries the seed, so a failing desk can be
 * rebuilt with `randomDesk(seed, ...)`.
 */

const SEEDS = Array.from({ length: 400 }, (_, index) => 1000 + index);
const ANY_REVIEWER: Partial<Policy> = { stickyOwner: false, reviewerOrder: 'listed' };
const OWNER_KEEPS_STEP: Partial<Policy> = { stickyOwner: true, reviewerOrder: 'listed' };
const RULES: [string, Partial<Policy>][] = [
  ['any reviewer may carry on', ANY_REVIEWER],
  ['the owner keeps the step', OWNER_KEEPS_STEP],
];
/** These checks plan thousands of desks; give them room on a slow machine. */
const LONG_CHECK_MS = 60_000;

const desks = (policy: Partial<Policy>): [number, DeskInput][] =>
  SEEDS.map((seed) => [seed, toDesk(randomDesk(seed, { policy }))]);

/** What one request does each day of a plan, as text, so two plans can be compared request by request. */
function diaryOf(plan: Plan, request: RequestId): string {
  const days = [
    ...plan.slots.filter((slot) => slot.request === request).map((slot) => `${slot.date} work ${slot.step} ${slot.reviewer}`),
    ...plan.waits.filter((wait) => wait.request === request).map((wait) => `${wait.date} wait ${wait.step} ${JSON.stringify(wait.detail)}`),
  ];
  return days.sort().join('\n');
}

/** A request added behind everything else, needing the busiest team for two days. */
function newcomer(desk: DeskInput): QueuedRequest {
  return toRequest({ id: 'NEW', steps: [{ team: desk.reviewers[0].team, days: 2 }] });
}

describe('same input, same output', () => {
  it.each(RULES)('%s: schedule and compare give the same answer twice, and leave the desk untouched', (_label, policy) => {
    for (const [seed, desk] of desks(policy).slice(0, 100)) {
      const before = JSON.stringify(desk);
      expect(schedule(desk), `seed ${seed}`).toEqual(schedule(desk));
      const offers = [{ id: 'top', placement: { kind: 'top' } as const }, { id: 'harmless', placement: { kind: 'no-new-missed-promises' } as const }];
      expect(compareOffers(desk, newcomer(desk), offers), `seed ${seed}`).toEqual(compareOffers(desk, newcomer(desk), offers));
      expect(JSON.stringify(desk), `seed ${seed}`).toBe(before);
    }
  });
});

describe('no request finishes before the working day its total days allow', () => {
  it.each(RULES)('%s', (_label, policy) => {
    let checked = 0;
    for (const [seed, desk] of desks(policy)) {
      const holidays = new Set(desk.holidays);
      const plan = schedule(desk);
      for (const result of plan.results) {
        const request = desk.requests[result.position];
        const total = request.steps.reduce((sum, step) => sum + (step.days ?? 0), 0);
        // The working day on which `total` days of work could at the very earliest be done.
        let earliest = toDayNumber(desk.today) - 1;
        for (let found = 0; found < total; ) {
          earliest += 1;
          const date = fromDayNumber(earliest);
          if (weekdayOf(date) <= 5 && !holidays.has(date)) found += 1;
        }
        expect(result.finish !== null && result.finish >= fromDayNumber(earliest), `seed ${seed} ${result.id}`).toBe(true);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(2000);
  });
});

describe('nobody works while away, on a holiday or on two steps in one day, and every idle day has a reason', () => {
  it.each(RULES)('%s', (_label, policy) => {
    const problems = desks(policy).flatMap(([seed, desk]) => checkPlan(desk, schedule(desk)).map((p) => `seed ${seed}: ${p}`));
    expect(problems).toEqual([]);
  });
});

describe('under the rule that any reviewer may carry on (sets A and C)', () => {
  it('adding a request at the bottom changes no one else, not even by a day of work', () => {
    for (const [seed, desk] of desks(ANY_REVIEWER)) {
      const before = schedule(desk);
      const after = schedule({ ...desk, requests: insertRequest(desk.requests, newcomer(desk), { at: 'last' }) });
      for (const request of desk.requests) {
        expect(diaryOf(after, request.id), `seed ${seed} ${request.id}`).toBe(diaryOf(before, request.id));
      }
    }
  }, LONG_CHECK_MS);

  it('a rush taken at any place never changes the requests above it', () => {
    let places = 0;
    for (const [seed, desk] of desks(ANY_REVIEWER).slice(0, 200)) {
      const before = schedule(desk);
      for (let index = 0; index <= desk.requests.length; index += 1) {
        const after = schedule({ ...desk, requests: insertRequest(desk.requests, newcomer(desk), { index }) });
        for (const request of desk.requests.slice(0, index)) {
          expect(diaryOf(after, request.id), `seed ${seed}, rush at ${index}, ${request.id}`).toBe(diaryOf(before, request.id));
        }
        places += 1;
      }
    }
    expect(places).toBeGreaterThan(1000);
  }, LONG_CHECK_MS);

  it('moving a request up the queue never makes it finish later', () => {
    let moves = 0;
    for (const [seed, desk] of desks(ANY_REVIEWER).slice(0, 200)) {
      const before = schedule(desk);
      desk.requests.forEach((request, from) => {
        for (let to = 0; to < from; to += 1) {
          const rest = desk.requests.filter((other) => other.id !== request.id);
          const moved = schedule({ ...desk, requests: insertRequest(rest, request, { index: to }) });
          const was = before.results[from].finish as string;
          const is = moved.results[to].finish as string;
          expect(is <= was, `seed ${seed}: ${request.id} from place ${from} to ${to}: ${was} -> ${is}`).toBe(true);
          moves += 1;
        }
      });
    }
    expect(moves).toBeGreaterThan(1000);
  }, LONG_CHECK_MS);
});

describe('the checks CR-1 dropped really are false (so the plan does not promise them)', () => {
  /** How many random desks break the claim. */
  function count(policy: Partial<Policy>, breaks: (desk: DeskInput) => boolean): number {
    return desks(policy).filter(([, desk]) => breaks(desk)).length;
  }

  it('when the owner keeps the step, a request added at the bottom can delay one above it', () => {
    const broken = count(OWNER_KEEPS_STEP, (desk) => {
      const before = schedule(desk);
      const after = schedule({ ...desk, requests: insertRequest(desk.requests, newcomer(desk), { at: 'last' }) });
      return desk.requests.some((_request, index) => after.results[index].finish !== before.results[index].finish);
    });
    console.log(`owner keeps the step: a request added at the bottom moved someone above it on ${broken} of ${SEEDS.length} desks`);
    expect(broken).toBeGreaterThan(0);
  }, LONG_CHECK_MS);

  it.each(RULES)('%s: cancelling one absence can make someone finish later', (label, policy) => {
    const broken = count(policy, (desk) => {
      const before = schedule(desk);
      return desk.absences.some((_absence, index) => {
        const after = schedule({ ...desk, absences: desk.absences.filter((_, other) => other !== index) });
        return after.results.some((result, position) => (result.finish as string) > (before.results[position].finish as string));
      });
    });
    console.log(`${label}: cancelling an absence delayed someone on ${broken} of ${SEEDS.length} desks`);
    expect(broken).toBeGreaterThan(0);
  }, LONG_CHECK_MS);
});

describe('the same properties on harder desks: gaps, steps already started, other working weeks (review L2-8)', () => {
  const widened = (policy: Partial<Policy>): [number, DeskInput][] =>
    SEEDS.map((seed) => [
      seed,
      widenDesk(toDesk(randomDesk(seed, { policy })), seed, { unsized: 0.1, noTeam: 0.05, started: 0.3, otherWeeks: true }),
    ]);

  it.each(RULES)('%s: the same answer twice, and every day of every plan holds together', (_label, policy) => {
    let gaps = 0;
    let started = 0;
    const weeks = new Set<string>();
    const problems: string[] = [];
    for (const [seed, desk] of widened(policy)) {
      const plan = schedule(desk);
      expect(schedule(desk), `seed ${seed}`).toEqual(plan);
      problems.push(...checkPlan(desk, plan).map((problem) => `seed ${seed}: ${problem}`));
      gaps += plan.results.filter((result) => result.status === 'none').length;
      started += desk.requests.filter((request) => request.steps.some((step) => step.owner !== null)).length;
      weeks.add(JSON.stringify(plan.policy.workingWeekdays));
    }
    expect(problems).toEqual([]);
    // The desks really are harder: some requests have gaps, some steps are under way, weeks vary.
    expect(gaps).toBeGreaterThan(100);
    expect(started).toBeGreaterThan(100);
    expect(weeks.size).toBe(4);
  }, LONG_CHECK_MS);

  it.each(RULES)('%s: no dated request finishes before the working day its total days allow, in its own working week', (_label, policy) => {
    let checked = 0;
    for (const [seed, desk] of widened(policy)) {
      const plan = schedule(desk);
      const holidays = new Set(desk.holidays);
      for (const result of plan.results) {
        if (result.finish === null) continue;
        const total = desk.requests[result.position].steps.reduce((sum, step) => sum + (step.days ?? 0), 0);
        let earliest = toDayNumber(desk.today) - 1;
        for (let found = 0; found < total; ) {
          earliest += 1;
          const date = fromDayNumber(earliest);
          if (plan.policy.workingWeekdays.includes(weekdayOf(date)) && !holidays.has(date)) found += 1;
        }
        expect(result.finish >= fromDayNumber(earliest), `seed ${seed} ${result.id}`).toBe(true);
        checked += 1;
      }
    }
    expect(checked).toBeGreaterThan(1500);
  }, LONG_CHECK_MS);
});
