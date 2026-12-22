import type { IsoDate } from '../../shared/dates';
import type {
  CompareOptions,
  Comparison,
  DayState,
  DeskInput,
  Divergence,
  FairestPlace,
  Impact,
  Offer,
  OfferResult,
  PlaceScore,
  Placement,
  Plan,
  QueuedRequest,
  RequestId,
  RequestResult,
} from '../../shared/scheduler';
import { parseDay, workingDayCheck } from './days';
import { isLate, prepare as prepareDesk, resolvePolicy, simulate, type Prepared, type RequestState } from './engine';
import { findUncertain } from './uncertainty';
import { SchedulerError } from './errors';
import { insertRequest } from './queue';
import { schedule } from './schedule';

/** What each request is doing on each day of a plan: a day of work or a wait. */
type Diary = Map<RequestId, Map<IsoDate, DayState>>;

function diaryOf(plan: Plan): Diary {
  const diary: Diary = new Map();
  const page = (request: RequestId): Map<IsoDate, DayState> => {
    let days = diary.get(request);
    if (days === undefined) {
      days = new Map();
      diary.set(request, days);
    }
    return days;
  };
  for (const slot of plan.slots) page(slot.request).set(slot.date, { kind: 'work', slot });
  for (const wait of plan.waits) page(wait.request).set(wait.date, { kind: 'wait', wait });
  return diary;
}

const IDLE: DayState = { kind: 'idle' };

/** Two days are the same when the request does the same thing: the same step with the same reviewer, or waits on the same step. */
function sameDay(a: DayState, b: DayState): boolean {
  if (a.kind === 'work' && b.kind === 'work') return a.slot.step === b.slot.step && a.slot.reviewer === b.slot.reviewer;
  if (a.kind === 'wait' && b.kind === 'wait') return a.wait.step === b.wait.step;
  return a.kind === b.kind;
}

function firstDivergence(
  before: Map<IsoDate, DayState> | undefined,
  after: Map<IsoDate, DayState> | undefined,
): Divergence | null {
  const dates = [...new Set([...(before?.keys() ?? []), ...(after?.keys() ?? [])])].sort();
  for (const date of dates) {
    const was = before?.get(date) ?? IDLE;
    const is = after?.get(date) ?? IDLE;
    if (!sameDay(was, is)) return { date, before: was, after: is };
  }
  return null;
}

/** What one plan does to the requests, measured against the baseline. */
interface Measured {
  impacts: Impact[];
  newlyLate: RequestId[];
  slipped: RequestId[];
  caveats: OfferResult['caveats'];
}

/** Everything about one comparison that every offer is measured against. */
interface Ground {
  input: DeskInput;
  rush: QueuedRequest;
  /** The plan of `options.against`, or of `input` when none is given (CR-3). */
  baseline: Plan;
  /** No `against` was given: the baseline is the plan of `input` itself. */
  againstIsInput: boolean;
  baselineResults: Map<RequestId, RequestResult>;
  baselineDiary: Diary;
  /** Working days from `from` to `to`: positive when `to` is later, negative when earlier. */
  workingDaysBetween: (from: IsoDate, to: IsoDate) => number;
  /** The plan with the rush at each place tried so far, measured. */
  plans: Map<number, Assessed>;
  /** The plan of `input` without the rush, measured: what a deferred offer leaves. */
  unplaced: (Measured & { plan: Plan }) | null;
  /** Places already known to make (true) or not make (false) a request newly miss its promise. */
  missesNew: Map<number, boolean>;
  /** The fairest place, worked out once. */
  fairest: FairestPlace | null;
  /** How long the fairest-place scan may run (`CompareOptions.scanBudgetMs`). */
  scanBudgetMs: number;
  /** The caller's clock, in milliseconds; without one the scans have no time limit (the scheduler never reads the time itself). */
  clock: (() => number) | null;
  /** When both scans must stop, on `clock`: one budget for the fairest and the harmless-place scans. */
  deadline: number | null;
  /** Set when the harmless-place scan stopped at `deadline` before finding a place. */
  firstPlaceSearched: { checked: number; total: number } | null;
}

interface Assessed extends Measured {
  plan: Plan;
  rush: RequestResult;
}

function prepare(input: DeskInput, rush: QueuedRequest, options: CompareOptions): Ground {
  if (input.requests.some((request) => request.id === rush.id)) {
    throw new SchedulerError('DUPLICATE_REQUEST', `Request ${rush.id} is already in the queue.`, {
      requestId: rush.id,
    });
  }
  const against = options.against ?? input;
  if (against !== input) {
    // Only inputs may differ between today's desk and the what-if desk, never which requests are on it.
    const ids = (desk: DeskInput) => desk.requests.map((request) => request.id).sort().join('\n');
    if (ids(against) !== ids(input)) {
      throw new SchedulerError('BAD_INPUT', 'The desk to compare against must hold the same requests.', {
        input: input.requests.length,
        against: against.requests.length,
      });
    }
  }
  const baseline = schedule(against);
  // Working days as the desk being planned counts them.
  const holidays = new Set(input.holidays.map((date) => parseDay(date, 'holiday')));
  const isWorkingDay = workingDayCheck(resolvePolicy(input.policy).workingWeekdays, holidays);
  const workingDaysBetween = (from: IsoDate, to: IsoDate): number => {
    const a = parseDay(from, 'date');
    const b = parseDay(to, 'date');
    let count = 0;
    for (let day = Math.min(a, b) + 1; day <= Math.max(a, b); day += 1) {
      if (isWorkingDay(day)) count += 1;
    }
    return b >= a ? count : -count;
  };
  return {
    input,
    rush,
    baseline,
    againstIsInput: against === input,
    baselineResults: new Map(baseline.results.map((result) => [result.id, result])),
    baselineDiary: diaryOf(baseline),
    workingDaysBetween,
    plans: new Map(),
    unplaced: null,
    missesNew: new Map(),
    fairest: null,
    scanBudgetMs: options.scanBudgetMs ?? FAIREST_SCAN_BUDGET_MS,
    clock: options.clock ?? null,
    deadline: options.clock === undefined ? null : options.clock() + (options.scanBudgetMs ?? FAIREST_SCAN_BUDGET_MS),
    firstPlaceSearched: null,
  };
}

/**
 * Measures a plan against the baseline: every existing request whose date or status changes,
 * who newly misses a promise, whose date slips while still on time (L2-7), and which dates the
 * claim can't cover because they are uncertain or missing in either plan.
 */
function measure(ground: Ground, plan: Plan): Measured {
  const diary = diaryOf(plan);
  const impacts: Impact[] = [];
  for (const after of plan.results) {
    if (after.id === ground.rush.id) continue;
    const before = ground.baselineResults.get(after.id) as RequestResult;
    if (before.finish === after.finish && before.status === after.status) continue;
    impacts.push({
      request: after.id,
      finishBefore: before.finish,
      finishAfter: after.finish,
      promisedDate: before.promisedDate,
      lateBefore: before.late,
      lateAfter: after.late,
      newlyLate: after.late === true && before.late !== true,
      workingDaysLater:
        before.finish === null || after.finish === null ? 0 : ground.workingDaysBetween(before.finish, after.finish),
      statusBefore: before.status,
      statusAfter: after.status,
      firstDivergence: firstDivergence(ground.baselineDiary.get(after.id), diary.get(after.id)),
    });
  }

  const uncertain = new Set<RequestId>();
  const noDate = new Set<RequestId>();
  for (const result of [...ground.baseline.results, ...plan.results]) {
    if (result.status === 'uncertain') uncertain.add(result.id);
    if (result.status === 'none' || result.status === 'past-horizon') noDate.add(result.id);
  }

  return {
    impacts,
    newlyLate: impacts.filter((impact) => impact.newlyLate).map((impact) => impact.request),
    // Later, but still within the promise (or with none): the dates that slip (review L2-7).
    slipped: impacts
      .filter((impact) => impact.workingDaysLater > 0 && !impact.newlyLate && impact.lateAfter !== true)
      .map((impact) => impact.request),
    caveats: { uncertain: [...uncertain], noDate: [...noDate] },
  };
}

/** Plans the desk with the rush at one place (0 first). */
function planWithRush(ground: Ground, index: number): Plan {
  return schedule({ ...ground.input, requests: insertRequest(ground.input.requests, ground.rush, { index }) });
}

/** The plan and its measure with the rush at one place, worked out once per place. */
function assess(ground: Ground, index: number): Assessed {
  const known = ground.plans.get(index);
  if (known !== undefined) return known;
  const plan = planWithRush(ground, index);
  const assessed: Assessed = {
    plan,
    rush: plan.results.find((result) => result.id === ground.rush.id) as RequestResult,
    ...measure(ground, plan),
  };
  ground.plans.set(index, assessed);
  return assessed;
}

/**
 * What an offer that places nothing leaves: `input` as it stands, what-if edits included, so
 * the edits' own effect on other requests shows (CR-3). Without `against` this is the baseline.
 */
function unplaced(ground: Ground): Measured & { plan: Plan } {
  if (ground.unplaced === null) {
    const plan = ground.againstIsInput ? ground.baseline : schedule(ground.input);
    ground.unplaced = { plan, ...measure(ground, plan) };
  }
  return ground.unplaced;
}

/**
 * The highest place where no request with a promise newly misses it. Tries each place from the
 * top. Each try compares late flags only; the full impacts are worked out for the place found,
 * and the plans of places that fail are not kept, so a long scan on a big desk stays small. A
 * place where a request runs past the horizon is just another place to judge (review L2-6).
 */
function findFirstPlace(ground: Ground): number | null {
  const total = ground.input.requests.length + 1;
  for (let index = 0; index < total; index += 1) {
    const known = ground.plans.get(index);
    if (known !== undefined) {
      if (known.newlyLate.length === 0) return index;
      continue;
    }
    const cached = ground.missesNew.get(index);
    // Past the shared time budget (review of F, last round, 2): stop, and say how far it got.
    if (cached === undefined && index > 0 && ground.clock !== null && ground.deadline !== null && ground.clock() > ground.deadline) {
      ground.firstPlaceSearched = { checked: index, total };
      return null;
    }
    if (!(cached ?? missesNewPromise(ground, index))) {
      assess(ground, index);
      return index;
    }
  }
  return null;
}

/**
 * Whether the rush at this place makes a request miss a promise it was keeping. Plans day by day
 * only: late flags don't depend on which dates are uncertain, so the scan skips that work
 * (review L2-1). "Late" is the same rule `schedule` uses, including for a request past the horizon.
 */
function missesNewPromise(ground: Ground, index: number): boolean {
  const prepared = playWithRush(ground, index);
  const misses = prepared.states.some((state) => newlyMisses(ground, state, prepared.lastDay));
  ground.missesNew.set(index, misses);
  return misses;
}

/** The desk with the rush at one place, played day by day only (no uncertainty marking, no plan). */
function playWithRush(ground: Ground, index: number): Prepared {
  const prepared = prepareDesk({ ...ground.input, requests: insertRequest(ground.input.requests, ground.rush, { index }) });
  simulate(prepared, undefined, true);
  return prepared;
}

/** Late or not, exactly as `schedule` sets `RequestResult.late`: unknown without a date or with nothing to do. */
function lateAsPlanned(state: RequestState, lastDay: number): boolean | null {
  if (state.steps.length === 0 || state.gap !== null || !state.hasWork) return null;
  return isLate(state, lastDay);
}

/** An existing request that misses a promise it was keeping in the baseline. */
function newlyMisses(ground: Ground, state: RequestState, lastDay: number): boolean {
  const { id } = state.request;
  if (id === ground.rush.id) return false;
  return lateAsPlanned(state, lastDay) === true && ground.baselineResults.get(id)?.late !== true;
}

/**
 * Lower is fairer: fewer sure misses; then fewer existing requests newly late, so the rush's own miss
 * counts less than breaking a promise already made (coord, wave 2: "keep promises already made"); then
 * fewer misses that depend on a step with no size yet; then fewer working days late in all on the sure
 * misses; then the higher place.
 */
function fairer(a: PlaceScore, b: PlaceScore): number {
  return (
    a.missedPromises - b.missedPromises ||
    a.newlyLate - b.newlyLate ||
    a.possibleMisses - b.possibleMisses ||
    a.overdueDays - b.overdueDays ||
    a.position - b.position
  );
}

/** How long the fairest-place scan may run before it keeps the best place found so far. */
export const FAIREST_SCAN_BUDGET_MS = 6000;

/** What the scan keeps about the place that leads so far. */
interface Leader {
  score: PlaceScore;
  missed: RequestId[];
  uncertain: RequestId[];
  unknown: RequestId[];
  because: Set<RequestId>;
  overdueAtLeast: boolean;
  rushDaysLate: number | null;
}

/**
 * Tries every place for the rush, top to bottom, and keeps the fairest (see `fairer`). Each place is
 * played day by day only; the full plan and its impacts are worked out for the winner alone. Ranked
 * on `input`, what-if edits included: it answers "where does the rush do least harm on this desk",
 * while the winner's impacts are measured against the baseline like every other offer's.
 *
 * - A date that a step with no size yet could still change is never a sure miss or a sure keep
 *   (Codex's review of F, MUST 1): on a desk with such a step, each place's uncertain dates are
 *   worked out as `schedule` works them out, and a late one counts as a possible miss.
 * - On a desk with no such step, a place stops being played as soon as more requests are already
 *   past their promise than the leader misses in all: it can't win (MUST 2).
 * - Given the caller's clock, the scan stops at its time budget and keeps the best place found so
 *   far; `checked` says how many places it scored (MUST 2). The scheduler never reads the time
 *   itself, so without a clock every place is scored and the same input always gives the same answer.
 */
function findFairest(ground: Ground): FairestPlace {
  if (ground.fairest !== null) return ground.fairest;
  const { clock, deadline } = ground;
  const total = ground.input.requests.length + 1;
  /** Some request has a step that can't be planned (no size, no team, or a team with nobody on it): dates can be uncertain. */
  let incomplete: boolean | null = null;
  const scores: PlaceScore[] = [];
  let leader: Leader | null = null;
  let overdue: ((promised: number, end: number) => number) | null = null;
  for (let index = 0; index < total; index += 1) {
    if (index > 0 && clock !== null && deadline !== null && clock() > deadline) break;
    const prepared = prepareDesk({ ...ground.input, requests: insertRequest(ground.input.requests, ground.rush, { index }) });
    // Read from the laid-out steps, so a team with nobody on it counts too (review of F, last round, 1).
    incomplete ??= prepared.states.some((state) => state.gap !== null || state.steps.length === 0);
    overdue ??= overdueCounter(prepared);
    // Only where no date can be uncertain is "already past its promise" a sure miss to stop on.
    const cutoff = !incomplete && leader !== null ? leader.score.missedPromises : null;
    const giveUp = cutoff === null ? undefined : pastPromiseCounter(prepared, cutoff);
    simulate(prepared, undefined, true, giveUp?.check);
    if (giveUp?.gaveUp() === true) {
      scores.push({ position: index, missedPromises: giveUp.count(), newlyLate: 0, possibleMisses: 0, overdueDays: 0, partial: true });
      continue;
    }
    const uncertainAt = incomplete ? findUncertain(prepared) : new Map<number, RequestId[]>();
    const because = new Set<RequestId>();
    let missedPromises = 0;
    let newlyLate = 0;
    let possibleMisses = 0;
    let overdueDays = 0;
    let overdueAtLeast = false;
    let rushDaysLate: number | null = null;
    const missed: RequestId[] = [];
    const uncertain: RequestId[] = [];
    const unknown: RequestId[] = [];
    for (const state of prepared.states) {
      if (newlyMisses(ground, state, prepared.lastDay)) newlyLate += 1;
      const promised = state.request.promisedDate;
      if (promised === null) continue;
      const late = lateAsPlanned(state, prepared.lastDay);
      if (late === null) {
        // No date yet, or unfinished on the last day with a promise beyond it; a finished request (nothing to do) is neither.
        const noDate = state.steps.length === 0 || state.gap !== null;
        if (noDate || state.hasWork) unknown.push(state.request.id);
        if (noDate) because.add(state.request.id);
        for (const cause of uncertainAt.get(state.position) ?? []) because.add(cause);
        continue;
      }
      const causes = uncertainAt.get(state.position);
      if (causes !== undefined) {
        // Past the last day or not, the causes are kept (review of F, last round, 1).
        uncertain.push(state.request.id);
        for (const cause of causes) because.add(cause);
        if (late) possibleMisses += 1;
        continue;
      }
      if (!late) continue;
      missedPromises += 1;
      missed.push(state.request.id);
      if (state.pastHorizon) overdueAtLeast = true;
      const days = overdue(parseDay(promised, `promised date of ${state.request.id}`), state.pastHorizon ? prepared.lastDay : (state.finish as number));
      overdueDays += days;
      if (state.request.id === ground.rush.id) rushDaysLate = days;
    }
    ground.missesNew.set(index, newlyLate > 0);
    const score: PlaceScore = { position: index, missedPromises, newlyLate, possibleMisses, overdueDays };
    scores.push(score);
    // Top to bottom, so on a full tie the higher place stays.
    if (leader === null || fairer(score, leader.score) < 0) leader = { score, missed, uncertain, unknown, because, overdueAtLeast, rushDaysLate };
  }
  const winner = leader as Leader;
  // The requests with no size yet that the winner's open questions come back to, in queue order.
  const order = insertRequest(ground.input.requests, ground.rush, { index: winner.score.position }).map((request) => request.id);
  ground.fairest = {
    ...winner.score,
    missed: winner.missed,
    uncertain: winner.uncertain,
    unknown: winner.unknown,
    dependsOn: order.filter((id) => winner.because.has(id)),
    overdueAtLeast: winner.overdueAtLeast,
    checked: scores.length,
    total,
    rushPromised: ground.rush.promisedDate !== null,
    rushDaysLate: winner.rushDaysLate,
    scores,
  };
  return ground.fairest;
}

/**
 * Counts, day by day as a place is played, the requests already past their promised date with work
 * still to do (so sure to miss it), and says to stop once there are more than `cutoff`. Only for a
 * desk where every step has a size and a team: there a plan's dates are certain.
 */
function pastPromiseCounter(prepared: Prepared, cutoff: number): { check: (day: number) => boolean; gaveUp: () => boolean; count: () => number } {
  const promised = prepared.states
    .filter((state) => state.request.promisedDate !== null && state.hasWork && state.gap === null && state.steps.length > 0)
    .map((state) => ({ day: parseDay(state.request.promisedDate as string, `promised date of ${state.request.id}`), state }))
    .sort((a, b) => a.day - b.day);
  let next = 0;
  let late = 0;
  let stopped = false;
  return {
    check: (day) => {
      while (next < promised.length && promised[next].day < day) {
        if (promised[next].state.active) late += 1;
        next += 1;
      }
      stopped = late > cutoff;
      return stopped;
    },
    gaveUp: () => stopped,
    count: () => late,
  };
}

/**
 * Counts working days after `promised` up to and including `end`, as the desk counts them. Every
 * place shares one desk calendar, so the counts are kept by day and each is worked out once.
 */
function overdueCounter(prepared: Prepared): (promised: number, end: number) => number {
  /** Working days from `start` (exclusive) up to each day: `upTo[day - start]`. */
  let start = 0;
  let upTo: number[] = [];
  const extend = (low: number, high: number): void => {
    if (upTo.length > 0 && low >= start && high < start + upTo.length) return;
    const from = upTo.length === 0 ? low : Math.min(low, start);
    const to = upTo.length === 0 ? high : Math.max(high, start + upTo.length - 1);
    const counts: number[] = [];
    let count = 0;
    for (let day = from; day <= to; day += 1) {
      if (day > from && prepared.isWorkingDay(day)) count += 1;
      counts.push(count);
    }
    start = from;
    upTo = counts;
  };
  return (promised, end) => {
    if (end <= promised) return 0;
    extend(promised, end);
    return upTo[end - start] - upTo[promised - start];
  };
}

/** A place a saved comparison found, used as it is (review of F, last round, 3). */
function keptPlace(at: number, length: number): number {
  if (!Number.isFinite(at)) throw new SchedulerError('BAD_INPUT', 'A place in the queue must be a number.', { index: at });
  return Math.min(Math.max(Math.trunc(at), 0), length);
}

/** The place in the queue (0 first) a placement means, or `null` when it places nothing. */
function placeOf(ground: Ground, placement: Placement, firstPlace: () => number | null): number | null {
  const queue = ground.input.requests;
  const indexOf = (request: RequestId): number => {
    const index = queue.findIndex((queued) => queued.id === request);
    if (index === -1) {
      throw new SchedulerError('UNKNOWN_REQUEST', `Request ${request} is not in the queue.`, { requestId: request });
    }
    return index;
  };
  switch (placement.kind) {
    case 'top':
      return 0;
    case 'bottom':
      return queue.length;
    case 'before':
      return indexOf(placement.request);
    case 'after':
      return indexOf(placement.request) + 1;
    case 'position':
      // A position from a tool or a screen may not be a number at all (review L2-4).
      if (!Number.isFinite(placement.index)) {
        throw new SchedulerError('BAD_INPUT', 'A place in the queue must be a number.', { index: placement.index });
      }
      return Math.min(Math.max(Math.trunc(placement.index), 0), queue.length);
    case 'no-new-missed-promises':
      return placement.at === undefined ? firstPlace() : keptPlace(placement.at, queue.length);
    case 'fairest':
      return placement.at === undefined ? findFairest(ground).position : keptPlace(placement.at, queue.length);
    case 'defer':
      return null;
  }
}

/**
 * Compares ways of taking a rush request. `input` is the desk without it (with any what-if
 * edits). Each offer is planned with the rush at its place and measured against the baseline,
 * the plan of `options.against` (today's saved desk) or of `input` when that is left out:
 * which requests finish on another day, which newly miss their promise, which slip but stay on
 * time, by how many working days, the first day each one's plan changes, and which dates the
 * answer can't vouch for.
 *
 * No place is assumed safe, not even the bottom: when a reviewer keeps a step they start, a
 * rush at the bottom can still take someone a request above it was about to need.
 */
export function compareOffers(
  input: DeskInput,
  rush: QueuedRequest,
  offers: Offer[],
  options: CompareOptions = {},
): Comparison {
  const ground = prepare(input, rush, options);
  // The fairest-place scan plays every place, so it also answers the harmless-place scan: run it first.
  if (offers.some((offer) => offer.placement.kind === 'fairest' && offer.placement.at === undefined)) findFairest(ground);
  // A harmless place a saved comparison found is the answer as it stands: nothing is searched again.
  const kept = offers.find((offer) => offer.placement.kind === 'no-new-missed-promises' && offer.placement.at !== undefined)?.placement;
  let firstPlace: number | null | undefined = kept?.kind === 'no-new-missed-promises' && kept.at !== undefined ? keptPlace(kept.at, input.requests.length) : undefined;
  const firstPlaceOnce = (): number | null => {
    if (firstPlace === undefined) firstPlace = findFirstPlace(ground);
    return firstPlace;
  };

  const results = offers.map((offer): OfferResult => {
    const index = placeOf(ground, offer.placement, firstPlaceOnce);
    if (index === null) {
      const left = unplaced(ground);
      const none: OfferResult = {
        offerId: offer.id,
        placement: offer.placement,
        outcome: offer.placement.kind === 'defer' ? 'deferred' : 'not-possible',
        position: null,
        rush: null,
        impacts: left.impacts,
        newlyLate: left.newlyLate,
        slipped: left.slipped,
        caveats: left.caveats,
        plan: left.plan,
      };
      if (offer.placement.kind === 'no-new-missed-promises' && ground.firstPlaceSearched !== null) none.searched = ground.firstPlaceSearched;
      return none;
    }
    const assessed = assess(ground, index);
    const placed: OfferResult = {
      offerId: offer.id,
      placement: offer.placement,
      outcome: 'placed',
      position: index,
      rush: assessed.rush,
      impacts: assessed.impacts,
      newlyLate: assessed.newlyLate,
      slipped: assessed.slipped,
      caveats: assessed.caveats,
      plan: assessed.plan,
    };
    if (offer.placement.kind === 'fairest' && offer.placement.at === undefined) placed.fairest = findFairest(ground);
    return placed;
  });

  // Offers that place nothing share one plan, and every plan is read by several callers: frozen,
  // so none of them can change what another sees (review note L2-11).
  return deepFreeze({ baseline: ground.baseline, offers: results, firstPlaceWithNoNewMissedPromises: firstPlaceOnce() });
}

/** Freezes an object and everything it holds. A few milliseconds for the comparison of a 200-request desk. */
function deepFreeze<T>(root: T): T {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || typeof value !== 'object' || Object.isFrozen(value)) continue;
    Object.freeze(value);
    for (const child of Object.values(value)) if (child !== null && typeof child === 'object') stack.push(child);
  }
  return root;
}

/**
 * The highest place (0 first) where no request with a promise newly misses it, measured as
 * `compareOffers` measures, or `null` if every place makes somebody miss one.
 */
export function firstPlaceWithNoNewMissedPromises(
  input: DeskInput,
  rush: QueuedRequest,
  options: CompareOptions = {},
): number | null {
  return findFirstPlace(prepare(input, rush, options));
}

/**
 * Every existing request whose finish date changes when the desk goes from `before` to `after`
 * without a rush request: a lead's reorder, placing a request at the bottom, an edit (review
 * L1-2). Measured exactly as offers are (same impacts, first divergence, working days later), so
 * a reorder's record reads like an accept's. A request that is only in `after` (the one being
 * placed) is not an impact of itself, and a date that only became uncertain is not a move.
 */
export function impactsBetween(before: DeskInput, after: DeskInput): { impacts: Impact[]; newlyLate: RequestId[] } {
  const known = new Set(before.requests.map((request) => request.id));
  const added = after.requests.filter((request) => !known.has(request.id));
  if (added.length > 1) {
    throw new SchedulerError('BAD_INPUT', 'Only one request may be added between the two desks.', { added: added.length });
  }
  const missing = before.requests.filter((request) => !after.requests.some((candidate) => candidate.id === request.id));
  if (missing.length > 0) {
    throw new SchedulerError('BAD_INPUT', 'Every request on the first desk must still be on the second.', { missing: missing.length });
  }
  // The measuring ground of an offer, with the added request (if any) in the rush's place, so it is skipped.
  const placeholder: QueuedRequest = added[0] ?? { id: '\u0000no-added-request', promisedDate: null, steps: [] };
  const ground = prepare(before, placeholder, {});
  const { impacts } = measure(ground, schedule(after));
  const moved = impacts.filter((impact) => impact.finishBefore !== impact.finishAfter);
  return { impacts: moved, newlyLate: moved.filter((impact) => impact.newlyLate).map((impact) => impact.request) };
}
