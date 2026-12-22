import { addDays, type Weekday } from '../../shared/dates';
import type { DeskInput, Policy } from '../../shared/scheduler';
import type { TidyDesk, TidyRequest, TidyStep } from './tidy';

/**
 * Made-up desks for property tests. Seeded, so the same seed always makes the same desks
 * and a failing case can be found again from its number.
 */

/** A small, fast generator of numbers in [0, 1) from a seed (mulberry32). */
export function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** An unbiased shuffle (Fisher-Yates). `sort(() => random() - 0.5)` is not one (review L2-8). */
export function shuffled<T>(list: readonly T[], random: () => number): T[] {
  const copy = [...list];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other], copy[index]];
  }
  return copy;
}

const TEAMS = ['Legal', 'Privacy', 'Security', 'Finance'];
const NAMES = ['Ana', 'Ben', 'Cy', 'Dee', 'Eli', 'Fay', 'Gus', 'Hana', 'Ivo', 'Jo', 'Kit', 'Lea'];

export interface RandomDeskOptions {
  policy?: Partial<Policy>;
  /** Most requests on the desk. */
  maxRequests?: number;
}

export function randomDesk(seed: number, options: RandomDeskOptions = {}): TidyDesk {
  const random = seeded(seed);
  const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)];

  // Any day in March 2027, weekends included on purpose.
  const today = addDays('2027-03-01', between(0, 20));
  const teams = shuffled(TEAMS, random).slice(0, between(2, 4));
  const names = shuffled(NAMES, random);
  const reviewers: { id: string; team: string }[] = [];
  for (const team of teams) {
    for (let count = between(1, 3); count > 0; count -= 1) reviewers.push({ id: names.pop() as string, team });
  }
  const listed = shuffled(reviewers, random);

  const absences = new Map<string, { reviewer: string; date: string }>();
  for (const reviewer of listed) {
    for (let count = between(0, 4); count > 0; count -= 1) {
      const date = addDays(today, between(0, 20));
      absences.set(`${date}|${reviewer.id}`, { reviewer: reviewer.id, date });
    }
  }
  const holidays = [...new Set(Array.from({ length: between(0, 2) }, () => addDays(today, between(0, 15))))].sort();

  const requests: TidyRequest[] = [];
  const count = between(2, options.maxRequests ?? 12);
  for (let index = 0; index < count; index += 1) {
    const steps: TidyStep[] = [];
    for (let stepCount = between(1, 3); stepCount > 0; stepCount -= 1) {
      const team = pick(teams);
      const step: TidyStep = { team, days: between(1, 3) };
      if (random() < 0.25) step.reviewer = pick(listed.filter((reviewer) => reviewer.team === team)).id;
      steps.push(step);
    }
    requests.push({ id: `Q${String(index + 1).padStart(2, '0')}`, deadline: addDays(today, between(0, 20)), steps });
  }

  return {
    today,
    reviewers: listed,
    absences: [...absences.values()].sort((a, b) => (a.date + a.reviewer < b.date + b.reviewer ? -1 : 1)),
    holidays,
    requests,
    policy: options.policy,
  };
}

/** Working weeks other than Monday to Friday, for `widenDesk`. */
const WEEKS: Weekday[][] = [
  [1, 2, 3, 4, 5],
  [7, 1, 2, 3, 4],
  [1, 2, 3, 4, 5, 6],
  [1, 2, 3, 4],
];

export interface WidenOptions {
  /** Share of steps with no size. */
  unsized?: number;
  /** Share of steps with no team. */
  noTeam?: number;
  /** Share of requests whose first step was already started by one of the people who may do it. */
  started?: number;
  /** Give the desk a working week drawn from `WEEKS`. */
  otherWeeks?: boolean;
}

/**
 * Makes a desk harder in the ways real desks are (review L2-8): steps with no size or no team,
 * steps already under way with an owner, and working weeks other than Monday to Friday.
 */
export function widenDesk(desk: DeskInput, seed: number, options: WidenOptions): DeskInput {
  const random = seeded(seed * 31 + 7);
  const teamOf = new Map(desk.reviewers.map((reviewer) => [reviewer.id, reviewer.team]));
  const requests = desk.requests.map((request) => ({
    ...request,
    steps: request.steps.map((step, index) => {
      const roll = random();
      if (roll < (options.unsized ?? 0)) return { ...step, days: null };
      if (roll < (options.unsized ?? 0) + (options.noTeam ?? 0)) return { ...step, team: null, reviewer: null };
      if (index === 0 && random() < (options.started ?? 0)) {
        const people = desk.reviewers.filter((reviewer) => teamOf.get(reviewer.id) === step.team);
        const owner = step.reviewer ?? people[Math.floor(random() * people.length)]?.id ?? null;
        return { ...step, owner };
      }
      return step;
    }),
  }));
  const policy = options.otherWeeks === true ? { ...desk.policy, workingWeekdays: WEEKS[Math.floor(random() * WEEKS.length)] } : desk.policy;
  return { ...desk, requests, policy };
}
