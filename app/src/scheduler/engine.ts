import { fromDayNumber } from '../../shared/dates';
import {
  DEFAULT_POLICY,
  type Blocker,
  type DeskInput,
  type MissingInput,
  type Policy,
  type QueuedRequest,
  type RequestId,
  type Reviewer,
  type ReviewerId,
  type Slot,
  type Step,
  type TeamId,
  type Wait,
  type WaitDetail,
  type WaitReason,
} from '../../shared/scheduler';
import { parseDay, workingDayCheck } from './days';
import { SchedulerError } from './errors';

/**
 * The day loop every scheduler function is built on. `prepare` checks the inputs and
 * lays out each request's steps; `simulate` plays the desk forward one working day at a time.
 */

/** How far past `today` a plan may run when `lastDay` is not given. */
export const DEFAULT_HORIZON_DAYS = 365;

/**
 * The desk's rules, with defaults for any field left out. A policy can come from storage, so
 * each field is checked: a field set to `undefined` takes its default, and a value the engine
 * can't use is refused with `BAD_INPUT` rather than half-working (review L2-5).
 */
export function resolvePolicy(policy: Partial<Policy> | null | undefined): Policy {
  const given: Partial<Policy> = policy ?? {};
  const refuse = (field: keyof Policy, why: string): never => {
    throw new SchedulerError('BAD_INPUT', `The desk's rules: ${why}.`, { field, value: given[field] });
  };
  const stickyOwner = given.stickyOwner ?? DEFAULT_POLICY.stickyOwner;
  if (typeof stickyOwner !== 'boolean') refuse('stickyOwner', 'whether the owner keeps a step must be true or false');
  const reviewerOrder = given.reviewerOrder ?? DEFAULT_POLICY.reviewerOrder;
  if (reviewerOrder !== 'listed' && reviewerOrder !== 'alphabetical') {
    refuse('reviewerOrder', 'reviewers are offered work in "listed" or "alphabetical" order');
  }
  const workingWeekdays = given.workingWeekdays === undefined ? DEFAULT_POLICY.workingWeekdays : given.workingWeekdays;
  if (
    !Array.isArray(workingWeekdays) ||
    workingWeekdays.length === 0 ||
    workingWeekdays.some((day) => !Number.isInteger(day) || day < 1 || day > 7) ||
    new Set(workingWeekdays).size !== workingWeekdays.length
  ) {
    refuse('workingWeekdays', 'the working week must list at least one day, each a whole number from 1 (Monday) to 7, once');
  }
  return { stickyOwner, reviewerOrder, workingWeekdays: [...workingWeekdays] };
}

export type LimitedTo = WaitDetail['limitedTo'];

/** One step of one request, with what the plan works out about it. */
export interface StepPlan {
  readonly step: Step;
  readonly index: number;
  /** Who may do it, in the order they are offered work. */
  readonly eligible: ReviewerId[];
  readonly limitedTo: LimitedTo;
  /** What stops this step from being planned. Empty when nothing does, or when it is already finished. */
  readonly missing: MissingInput['what'][];
  /** First and last day of work, as day numbers. */
  start: number | null;
  finish: number | null;
  workedBy: ReviewerId[];
}

export interface RequestState {
  readonly request: QueuedRequest;
  readonly position: number;
  readonly steps: StepPlan[];
  /** Index of the first step that can't be planned, or `null` when every step can. */
  readonly gap: number | null;
  /** `false` when every step has 0 days left. */
  readonly hasWork: boolean;
  /** `true` while the request has a step the plan can still work on. */
  active: boolean;
  /** Index of the step being worked on. */
  current: number;
  /** Working days still needed on that step. */
  daysLeft: number;
  /** With sticky owners: the reviewer holding the current step. */
  owner: ReviewerId | null;
  /** First day the current step may be worked on (the day after the previous step finished). */
  readyFrom: number;
  finish: number | null;
  /** Still had work on the plan's last day (CR-2). */
  pastHorizon: boolean;
}

export interface Prepared {
  policy: Policy;
  today: number;
  lastDay: number;
  isWorkingDay: (day: number) => boolean;
  isAway: (reviewer: ReviewerId, day: number) => boolean;
  states: RequestState[];
}

function byNameThenId(a: Reviewer, b: Reviewer): number {
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

/** Checks the inputs and lays out each request's steps. Throws only for malformed inputs. */
export function prepare(input: DeskInput): Prepared {
  const policy = resolvePolicy(input.policy);
  const today = parseDay(input.today, 'today');
  const lastDay =
    input.lastDay === undefined ? today + DEFAULT_HORIZON_DAYS : parseDay(input.lastDay, 'lastDay');
  const holidays = new Set(input.holidays.map((date) => parseDay(date, 'holiday')));

  const teams = new Set<TeamId>(input.teams.map((team) => team.id));
  const teamOf = new Map<ReviewerId, TeamId>();
  for (const reviewer of input.reviewers) {
    if (teamOf.has(reviewer.id)) {
      throw new SchedulerError('DUPLICATE_REVIEWER', `Reviewer ${reviewer.name} is listed twice.`, {
        reviewer: reviewer.id,
      });
    }
    teamOf.set(reviewer.id, reviewer.team);
  }
  const offerOrder =
    policy.reviewerOrder === 'alphabetical' ? [...input.reviewers].sort(byNameThenId) : input.reviewers;
  const members = new Map<TeamId, ReviewerId[]>();
  for (const reviewer of offerOrder) {
    const list = members.get(reviewer.team);
    if (list) list.push(reviewer.id);
    else members.set(reviewer.team, [reviewer.id]);
  }

  /** Each reviewer's days away, as day numbers. A lookup here runs for every reviewer on every working day. */
  const away = new Map<ReviewerId, Set<number>>();
  for (const absence of input.absences) {
    if (!teamOf.has(absence.reviewer)) {
      throw new SchedulerError(
        'UNKNOWN_REVIEWER',
        `The calendar has an absence for "${absence.reviewer}", who is not in the list of reviewers.`,
        { reviewer: absence.reviewer },
      );
    }
    const days = away.get(absence.reviewer) ?? new Set<number>();
    days.add(parseDay(absence.date, 'absence'));
    away.set(absence.reviewer, days);
  }

  const checkPerson = (
    reviewer: ReviewerId | null,
    role: 'named reviewer' | 'owner',
    step: Step,
    where: { requestId: RequestId; stepIndex: number },
  ): void => {
    if (reviewer === null) return;
    const team = teamOf.get(reviewer);
    if (team === undefined) {
      throw new SchedulerError(
        'UNKNOWN_REVIEWER',
        `Request ${where.requestId}: the ${role} "${reviewer}" is not in the list of reviewers.`,
        { ...where, reviewer },
      );
    }
    if (step.team !== null && team !== step.team) {
      throw new SchedulerError(
        'BAD_STEP',
        `Request ${where.requestId}: the ${role} "${reviewer}" is not on the team that does this step.`,
        { ...where, reviewer, team: step.team },
      );
    }
  };

  const seen = new Set<RequestId>();
  const states = input.requests.map((request, position): RequestState => {
    if (seen.has(request.id)) {
      throw new SchedulerError('DUPLICATE_REQUEST', `Request ${request.id} is in the queue twice.`, {
        requestId: request.id,
      });
    }
    seen.add(request.id);
    if (request.promisedDate !== null) parseDay(request.promisedDate, `promised date of ${request.id}`);

    const steps = request.steps.map((step, index): StepPlan => {
      const where = { requestId: request.id, stepIndex: index };
      if (step.days !== null && (!Number.isInteger(step.days) || step.days < 0)) {
        throw new SchedulerError(
          'BAD_STEP',
          `Request ${request.id}: a step's days must be a whole number, 0 or more.`,
          { ...where, days: step.days },
        );
      }
      if (step.team !== null && !teams.has(step.team)) {
        throw new SchedulerError('BAD_STEP', `Request ${request.id}: a step is for a team the desk doesn't have.`, {
          ...where,
          team: step.team,
        });
      }
      checkPerson(step.reviewer, 'named reviewer', step, where);
      checkPerson(step.owner, 'owner', step, where);

      let eligible: ReviewerId[];
      let limitedTo: LimitedTo;
      if (policy.stickyOwner && step.owner !== null) {
        eligible = [step.owner];
        limitedTo = 'owner';
      } else if (step.reviewer !== null) {
        eligible = [step.reviewer];
        limitedTo = 'named';
      } else {
        eligible = step.team === null ? [] : [...(members.get(step.team) ?? [])];
        limitedTo = 'team';
      }

      const missing: MissingInput['what'][] = [];
      if (step.days !== 0) {
        if (step.team === null) missing.push('team');
        if (step.days === null) missing.push('size');
        if (step.team !== null && eligible.length === 0) missing.push('reviewer');
      }
      return { step, index, eligible, limitedTo, missing, start: null, finish: null, workedBy: [] };
    });

    const firstWork = steps.findIndex((plan) => plan.step.days !== 0);
    const gapStep = steps.find((plan) => plan.missing.length > 0);
    const gap = gapStep === undefined ? null : gapStep.index;
    const active = firstWork !== -1 && firstWork !== gap;
    const first = active ? steps[firstWork].step : null;
    return {
      request,
      position,
      steps,
      gap,
      hasWork: firstWork !== -1,
      active,
      current: active ? firstWork : -1,
      daysLeft: first === null ? 0 : (first.days as number),
      owner: first !== null && policy.stickyOwner ? first.owner : null,
      readyFrom: today,
      finish: null,
      pastHorizon: false,
    };
  });

  return {
    policy,
    today,
    lastDay,
    isWorkingDay: workingDayCheck(policy.workingWeekdays, holidays),
    isAway: (reviewer, day) => away.get(reviewer)?.has(day) === true,
    states,
  };
}

/**
 * Late or not, as `RequestResult.late` defines it: after its promised date; for a request past
 * the horizon, `true` when the promise falls on or before the last day (it can only finish
 * later), else unknown. `null` when there is no promise or no date to compare.
 */
export function isLate(state: RequestState, lastDay: number): boolean | null {
  const promised = state.request.promisedDate;
  if (promised === null) return null;
  const promisedDay = parseDay(promised, `promised date of ${state.request.id}`);
  if (state.pastHorizon) return promisedDay <= lastDay ? true : null;
  return state.finish === null ? null : state.finish > promisedDay;
}

function waitReason(blockers: readonly Blocker[]): WaitReason {
  const anyAway = blockers.some((blocker) => blocker.why === 'away');
  const anyBusy = blockers.some((blocker) => blocker.why === 'busy');
  if (anyAway && anyBusy) return 'away-and-busy';
  return anyAway ? 'away' : 'busy';
}

/**
 * Plays the desk forward from `today`, updating `prepared.states` as it goes.
 *
 * Each working day:
 *  1. With sticky owners, every step already started stays with its reviewer. The reviewer
 *     gives it the day if they are in; if they are away the step waits for them.
 *  2. The queue is walked once from the top. A request whose next step is ready gets the
 *     first reviewer who may do it, is in, and has no work yet today. A step that names a
 *     reviewer only takes that reviewer.
 *
 * A step that finishes today frees its reviewer tomorrow, and the request's next step can
 * start tomorrow at the earliest. Every working day a ready request gets no work is recorded
 * as a wait, with each reviewer who could have done it and why they didn't.
 *
 * Stops when no request has work the plan can do, or just before `stopBefore` when given.
 *
 * `quiet` plays the same days but keeps no record of them (no slots, no waits): for scans that
 * only read each request's finish, such as trying every place for a rush request. The states end
 * exactly as without it.
 *
 * `giveUp`, asked at the start of each day, stops the play early when it answers true: for a scan
 * that can tell part-way that a place is already worse than one it has.
 */
export function simulate(
  prepared: Prepared,
  stopBefore?: number,
  quiet = false,
  giveUp?: (day: number) => boolean,
): { slots: Slot[]; waits: Wait[] } {
  const { policy, today, lastDay, isWorkingDay, isAway, states } = prepared;
  const slots: Slot[] = [];
  const waits: Wait[] = [];
  let active = states.filter((state) => state.active).length;

  for (let day = today; active > 0; day += 1) {
    if (stopBefore !== undefined && day >= stopBefore) break;
    // A scan that already knows this play can't win stops here; the states are then part-way.
    if (giveUp !== undefined && giveUp(day)) break;
    if (day > lastDay) {
      // Past the plan's last day. Whatever still has work is "past the horizon"; everyone else
      // keeps the date they have (CR-2, review L2-6: one over-long request used to stop the desk).
      for (const state of states) if (state.active) state.pastHorizon = true;
      break;
    }
    if (!isWorkingDay(day)) continue;

    const date = fromDayNumber(day);
    /** What each reviewer who has work today is working on. */
    const busyWith = new Map<ReviewerId, { request: RequestId; step: number }>();
    const daySlots: { position: number; slot: Slot }[] = [];
    const dayWaits: { position: number; wait: Wait }[] = [];

    const work = (state: RequestState, reviewer: ReviewerId): void => {
      const plan = state.steps[state.current];
      busyWith.set(reviewer, { request: state.request.id, step: plan.index });
      if (!quiet) {
        daySlots.push({
          position: state.position,
          slot: { date, reviewer, request: state.request.id, step: plan.index },
        });
      }
      if (plan.start === null) plan.start = day;
      if (!plan.workedBy.includes(reviewer)) plan.workedBy.push(reviewer);

      state.daysLeft -= 1;
      if (state.daysLeft > 0) {
        if (policy.stickyOwner) state.owner = reviewer;
        return;
      }
      plan.finish = day;
      state.owner = null;
      const next = state.steps.find((later) => later.index > plan.index && later.step.days !== 0);
      if (next === undefined) {
        state.finish = day;
        state.active = false;
        active -= 1;
      } else if (next.index === state.gap) {
        // The next step can't be planned: the request stops here with no date.
        state.active = false;
        active -= 1;
      } else {
        state.current = next.index;
        state.daysLeft = next.step.days as number;
        state.owner = policy.stickyOwner ? next.step.owner : null;
        state.readyFrom = day + 1;
      }
    };

    const wait = (state: RequestState, limitedTo: LimitedTo, candidates: readonly ReviewerId[]): void => {
      if (quiet) return;
      const plan = state.steps[state.current];
      const blockers = candidates.map((reviewer): Blocker => {
        const job = busyWith.get(reviewer);
        return isAway(reviewer, day) || job === undefined
          ? { reviewer, why: 'away' }
          : { reviewer, why: 'busy', request: job.request, step: job.step };
      });
      dayWaits.push({
        position: state.position,
        wait: {
          date,
          request: state.request.id,
          step: plan.index,
          reason: waitReason(blockers),
          detail: { team: plan.step.team as TeamId, limitedTo, blockers },
        },
      });
    };

    // 1. Steps already started stay with their owner (only ever set with sticky owners).
    const held = states.filter((state) => state.active && state.owner !== null && state.readyFrom <= day);
    for (const state of held) {
      const owner = state.owner as ReviewerId;
      if (isAway(owner, day) || busyWith.has(owner)) wait(state, 'owner', [owner]);
      else work(state, owner);
    }

    // 2. One pass down the queue for requests ready to start (or, without sticky owners, continue) a step.
    // Within a day a reviewer who is out or already busy stays so, and every step open to a whole team
    // offers that team's reviewers in the same order: so the team's first free reviewer can only move
    // down the list, and each search resumes where the team's last one stopped (Codex's review of F,
    // MUST 2: on a team of 128 the search from the top made planning cost grow with the square of the queue).
    const resumeAt = new Map<TeamId, number>();
    for (const state of states) {
      if (!state.active || state.owner !== null || state.readyFrom > day) continue;
      const plan = state.steps[state.current];
      let reviewer: ReviewerId | undefined;
      if (plan.limitedTo === 'team') {
        const team = plan.step.team as TeamId;
        let index = resumeAt.get(team) ?? 0;
        while (index < plan.eligible.length && (isAway(plan.eligible[index], day) || busyWith.has(plan.eligible[index]))) index += 1;
        resumeAt.set(team, index);
        reviewer = plan.eligible[index];
      } else {
        reviewer = plan.eligible.find((candidate) => !isAway(candidate, day) && !busyWith.has(candidate));
      }
      if (reviewer === undefined) wait(state, plan.limitedTo, plan.eligible);
      else work(state, reviewer);
    }

    daySlots.sort((a, b) => a.position - b.position);
    dayWaits.sort((a, b) => a.position - b.position);
    for (const entry of daySlots) slots.push(entry.slot);
    for (const entry of dayWaits) waits.push(entry.wait);
  }

  return { slots, waits };
}
