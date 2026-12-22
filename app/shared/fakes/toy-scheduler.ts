/**
 * A small day-by-day planner for the stand-in services. NOT the product's
 * scheduler: that is `src/scheduler` (lane L2), which is the one tested
 * against the 249 keyed dates. This one exists so that screens and tools can
 * be built against plans that react to edits, before the real engine has
 * slots, waits and offers. It follows the same contract (`Scheduler`), and a
 * test checks it gives the sample desk the same dates as the real engine.
 */
import { addDays, weekdayOf, type IsoDate } from '../dates';
import {
  DEFAULT_POLICY,
  type Blocker,
  type CompareOptions,
  type Comparison,
  type DateStatus,
  type DayState,
  type DeskInput,
  type Divergence,
  type ExplainedStep,
  type Explanation,
  type FairestPlace,
  type Impact,
  type MissingInput,
  type Offer,
  type OfferResult,
  type PlaceScore,
  type Placement,
  type Plan,
  type Policy,
  type QueuedRequest,
  type RequestId,
  type RequestResult,
  type Reviewer,
  type ReviewerId,
  type Scheduler,
  type Slot,
  type Step,
  type TeamId,
  type Wait,
} from '../scheduler';

const HORIZON_DAYS = 365;

interface StepState {
  input: Step;
  remaining: number;
  /** Why this step can't be planned, if it can't. */
  gap: MissingInput['what'] | null;
  owner: ReviewerId | null;
  eligible: ReviewerId[];
  start: IsoDate | null;
  finish: IsoDate | null;
  workedBy: ReviewerId[];
}

interface Work {
  request: QueuedRequest;
  position: number;
  steps: StepState[];
  /** Index of the step in progress; `steps.length` when all are done. */
  current: number;
  /** The day the previous step finished; the next one starts on a later day. */
  lastFinish: IsoDate | null;
  finish: IsoDate | null;
  missing: MissingInput[];
  hadWork: boolean;
}

function resolvePolicy(policy: Partial<Policy> | undefined): Policy {
  return { ...DEFAULT_POLICY, ...policy };
}

function workingDayCheck(input: DeskInput): (date: IsoDate) => boolean {
  const policy = resolvePolicy(input.policy);
  const holidays = new Set(input.holidays);
  return (date) => policy.workingWeekdays.includes(weekdayOf(date)) && !holidays.has(date);
}

function offerOrder(input: DeskInput, policy: Policy): Reviewer[] {
  if (policy.reviewerOrder === 'listed') return input.reviewers;
  return [...input.reviewers].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

function startWork(request: QueuedRequest, position: number, reviewers: Reviewer[], policy: Policy): Work {
  const missing: MissingInput[] = [];
  if (request.steps.length === 0) missing.push({ request: request.id, step: null, what: 'steps' });
  const steps = request.steps.map((step, index): StepState => {
    const team = reviewers.filter((reviewer) => reviewer.team === step.team).map((reviewer) => reviewer.id);
    const eligible = step.reviewer === null ? team : team.filter((reviewerId) => reviewerId === step.reviewer);
    let gap: StepState['gap'] = null;
    if (step.days !== 0) {
      const gaps: MissingInput['what'][] = [];
      if (step.team === null) gaps.push('team');
      if (step.days === null) gaps.push('size');
      if (step.team !== null && eligible.length === 0) gaps.push('reviewer');
      for (const what of gaps) missing.push({ request: request.id, step: index, what });
      gap = gaps[0] ?? null;
    }
    return {
      input: step,
      remaining: step.days ?? 0,
      gap,
      owner: policy.stickyOwner ? step.owner : null,
      eligible,
      start: null,
      finish: null,
      workedBy: [],
    };
  });
  const firstOpen = steps.findIndex((step) => step.input.days !== 0);
  return {
    request,
    position,
    steps,
    current: firstOpen === -1 ? steps.length : firstOpen,
    lastFinish: null,
    finish: null,
    missing,
    hadWork: firstOpen !== -1,
  };
}

const isActive = (work: Work): boolean =>
  work.finish === null && work.current < work.steps.length && work.steps[work.current].gap === null;

/** Which complete requests could have their date changed by an incomplete one. */
function findUncertain(works: Work[], sticky: boolean): Map<RequestId, RequestId[]> {
  const ALL = '*';
  const teamsOf = (work: Work): TeamId[] =>
    work.steps.filter((step) => step.input.days !== 0 && step.input.team !== null).map((step) => step.input.team as TeamId);
  // team -> the incomplete requests that could take its reviewers, with the highest place that taint starts from
  const taint = new Map<string, { sources: Set<RequestId>; from: number }>();
  const addTaint = (team: string, sources: Iterable<RequestId>, from: number) => {
    const entry = taint.get(team) ?? { sources: new Set<RequestId>(), from };
    for (const source of sources) entry.sources.add(source);
    entry.from = Math.min(entry.from, from);
    taint.set(team, entry);
  };
  for (const work of works) {
    if (work.missing.length === 0) continue;
    const unknownTeam = work.steps.length === 0 || work.steps.some((step) => step.input.days !== 0 && step.input.team === null);
    for (const team of unknownTeam ? [ALL] : teamsOf(work)) addTaint(team, [work.request.id], work.position);
  }
  const uncertain = new Map<RequestId, RequestId[]>();
  let changed = taint.size > 0;
  while (changed) {
    changed = false;
    for (const work of works) {
      if (work.missing.length > 0 || work.current >= work.steps.length) continue;
      const causes = new Set<RequestId>(uncertain.get(work.request.id));
      const before = causes.size;
      for (const team of [ALL, ...teamsOf(work)]) {
        const entry = taint.get(team);
        // Without sticky owners a request can only be delayed by one ahead of it.
        if (entry && (sticky || entry.from < work.position)) for (const source of entry.sources) causes.add(source);
      }
      if (causes.size === before) continue;
      uncertain.set(work.request.id, [...causes]);
      for (const team of teamsOf(work)) addTaint(team, causes, work.position);
      changed = true;
    }
  }
  return uncertain;
}

export function schedule(input: DeskInput): Plan {
  const policy = resolvePolicy(input.policy);
  const reviewers = offerOrder(input, policy);
  const isWorking = workingDayCheck(input);
  const away = new Set(input.absences.map((absence) => `${absence.reviewer}|${absence.date}`));
  const works = input.requests.map((request, position) => startWork(request, position, reviewers, policy));
  const uncertain = findUncertain(works, policy.stickyOwner);
  const slots: Slot[] = [];
  const waits: Wait[] = [];
  const lastDay = input.lastDay ?? addDays(input.today, HORIZON_DAYS);

  for (let date = input.today; date <= lastDay && works.some(isActive); date = addDays(date, 1)) {
    if (!isWorking(date)) continue;
    const busy = new Map<ReviewerId, { request: RequestId; step: number }>();
    const daySlots: { position: number; slot: Slot }[] = [];
    const dayWaits: { position: number; wait: Wait }[] = [];
    const ready = works.filter((work) => isActive(work) && (work.lastFinish === null || work.lastFinish < date));

    const doWork = (work: Work, reviewer: ReviewerId) => {
      const step = work.steps[work.current];
      busy.set(reviewer, { request: work.request.id, step: work.current });
      daySlots.push({ position: work.position, slot: { date, reviewer, request: work.request.id, step: work.current } });
      step.remaining -= 1;
      step.start ??= date;
      if (!step.workedBy.includes(reviewer)) step.workedBy.push(reviewer);
      if (step.remaining > 0) {
        if (policy.stickyOwner) step.owner = reviewer;
        return;
      }
      step.finish = date;
      step.owner = null;
      work.lastFinish = date;
      do work.current += 1;
      while (work.current < work.steps.length && work.steps[work.current].input.days === 0);
      if (work.current >= work.steps.length) work.finish = date;
    };

    const doWait = (work: Work, candidates: ReviewerId[], limitedTo: Wait['detail']['limitedTo']) => {
      const step = work.steps[work.current];
      const blockers = candidates.map((reviewer): Blocker => {
        const task = busy.get(reviewer);
        return away.has(`${reviewer}|${date}`) || !task ? { reviewer, why: 'away' } : { reviewer, why: 'busy', ...task };
      });
      const awayCount = blockers.filter((blocker) => blocker.why === 'away').length;
      dayWaits.push({
        position: work.position,
        wait: {
          date,
          request: work.request.id,
          step: work.current,
          reason: awayCount === blockers.length ? 'away' : awayCount === 0 ? 'busy' : 'away-and-busy',
          detail: { team: step.input.team as TeamId, limitedTo, blockers },
        },
      });
    };

    // Owners first: a started step stays with whoever started it, whatever its place in the queue.
    const owned = new Set<Work>();
    for (const work of ready) {
      const owner = work.steps[work.current].owner;
      if (owner === null) continue;
      owned.add(work);
      // An owner holding two started steps works on one a day, as in the real engine (Codex's review of F, 5).
      if (away.has(`${owner}|${date}`) || busy.has(owner)) doWait(work, [owner], 'owner');
      else doWork(work, owner);
    }
    // Then down the queue: each ready step gets the first free reviewer who can do it.
    for (const work of ready) {
      if (owned.has(work)) continue;
      const step = work.steps[work.current];
      const free = step.eligible.find((reviewer) => !busy.has(reviewer) && !away.has(`${reviewer}|${date}`));
      if (free !== undefined) doWork(work, free);
      else doWait(work, step.eligible, step.input.reviewer === null ? 'team' : 'named');
    }

    daySlots.sort((a, b) => a.position - b.position).forEach((entry) => slots.push(entry.slot));
    dayWaits.sort((a, b) => a.position - b.position).forEach((entry) => waits.push(entry.wait));
  }

  const results = works.map((work): RequestResult => {
    // Still unfinished on the last day: no date, but if it was promised by then it is late (CR-2).
    const pastHorizon = isActive(work);
    const causes = uncertain.get(work.request.id) ?? [];
    let status: DateStatus = 'firm';
    if (work.missing.length > 0) status = 'none';
    else if (pastHorizon) status = 'past-horizon';
    else if (!work.hadWork) status = 'done';
    else if (causes.length > 0) status = 'uncertain';
    const finish = status === 'firm' || status === 'uncertain' ? work.finish : null;
    const promisedDate = work.request.promisedDate;
    return {
      id: work.request.id,
      position: work.position,
      status,
      finish,
      promisedDate,
      late:
        status === 'past-horizon'
          ? promisedDate !== null && promisedDate <= lastDay
            ? true
            : null
          : finish === null || promisedDate === null
            ? null
            : finish > promisedDate,
      missing: work.missing,
      uncertainBecause: status === 'uncertain' ? causes : [],
      steps: work.steps.map((step) => ({
        team: step.input.team,
        days: step.input.days,
        eligible: step.eligible,
        limitedTo: step.input.reviewer !== null ? 'named' : step.input.owner !== null && policy.stickyOwner ? 'owner' : 'team',
        start: step.start,
        finish: step.finish,
        workedBy: step.workedBy,
      })),
    };
  });

  return { today: input.today, lastDay, policy, results, slots, waits };
}

// ---------------------------------------------------------------- offers

function insertAt(queue: QueuedRequest[], rush: QueuedRequest, position: number): QueuedRequest[] {
  return [...queue.slice(0, position), rush, ...queue.slice(position)];
}

function dayStates(plan: Plan, request: RequestId): Map<IsoDate, DayState> {
  const states = new Map<IsoDate, DayState>();
  for (const slot of plan.slots) if (slot.request === request) states.set(slot.date, { kind: 'work', slot });
  for (const wait of plan.waits) if (wait.request === request) states.set(wait.date, { kind: 'wait', wait });
  return states;
}

function firstDivergence(baseline: Plan, plan: Plan, request: RequestId): Divergence | null {
  const before = dayStates(baseline, request);
  const after = dayStates(plan, request);
  const idle: DayState = { kind: 'idle' };
  for (const date of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const was = before.get(date) ?? idle;
    const is = after.get(date) ?? idle;
    if (JSON.stringify(was) !== JSON.stringify(is)) return { date, before: was, after: is };
  }
  return null;
}

function workingDaysBetween(from: IsoDate, to: IsoDate, isWorking: (date: IsoDate) => boolean): number {
  const [start, end, sign] = from <= to ? [from, to, 1] : [to, from, -1];
  let count = 0;
  for (let date = addDays(start, 1); date <= end; date = addDays(date, 1)) if (isWorking(date)) count += 1;
  return count * sign;
}

function impactsOf(baseline: Plan, plan: Plan, isWorking: (date: IsoDate) => boolean): Impact[] {
  const after = new Map(plan.results.map((result) => [result.id, result]));
  const impacts: Impact[] = [];
  for (const was of baseline.results) {
    const is = after.get(was.id);
    if (!is || (was.finish === is.finish && was.status === is.status)) continue;
    impacts.push({
      request: was.id,
      finishBefore: was.finish,
      finishAfter: is.finish,
      promisedDate: was.promisedDate,
      lateBefore: was.late,
      lateAfter: is.late,
      newlyLate: is.late === true && was.late !== true,
      workingDaysLater: was.finish && is.finish ? workingDaysBetween(was.finish, is.finish, isWorking) : 0,
      statusBefore: was.status,
      statusAfter: is.status,
      firstDivergence: firstDivergence(baseline, plan, was.id),
    });
  }
  return impacts;
}

function caveatsOf(baseline: Plan, plan: Plan): OfferResult['caveats'] {
  const uncertain = new Set<RequestId>();
  const noDate = new Set<RequestId>();
  for (const result of [...baseline.results, ...plan.results]) {
    if (result.status === 'uncertain') uncertain.add(result.id);
    if (result.status === 'none' || result.status === 'past-horizon') noDate.add(result.id);
  }
  return { uncertain: [...uncertain], noDate: [...noDate] };
}

function measure(baseline: Plan, plan: Plan, isWorking: (date: IsoDate) => boolean) {
  const impacts = impactsOf(baseline, plan, isWorking);
  return {
    impacts,
    newlyLate: impacts.filter((impact) => impact.newlyLate).map((impact) => impact.request),
    slipped: impacts
      // Later, but still on time or with no promise: an already-late request that gets later is not "slipped".
      .filter((impact) => impact.lateAfter !== true && impact.finishBefore !== null && impact.finishAfter !== null && impact.finishAfter > impact.finishBefore)
      .map((impact) => impact.request),
    caveats: caveatsOf(baseline, plan),
  };
}

/**
 * The requests in `before` whose finish date changes when the desk becomes
 * `after`: used where the queue changes without a rush request (place at
 * the bottom, reorder; review L1-2).
 */
export function impactsBetween(before: DeskInput, after: DeskInput): { impacts: Impact[]; newlyLate: RequestId[] } {
  const { impacts, newlyLate } = measure(schedule(before), schedule(after), workingDayCheck(after));
  // A move is a finish date that changes; a date only becoming "uncertain" is not one.
  return { impacts: impacts.filter((impact) => impact.finishBefore !== impact.finishAfter), newlyLate };
}

export function firstPlaceWithNoNewMissedPromises(
  input: DeskInput,
  rush: QueuedRequest,
  options: CompareOptions = {},
): number | null {
  const baseline = schedule(options.against ?? input);
  const isWorking = workingDayCheck(input);
  for (let position = 0; position <= input.requests.length; position += 1) {
    const plan = schedule({ ...input, requests: insertAt(input.requests, rush, position) });
    if (!impactsOf(baseline, plan, isWorking).some((impact) => impact.newlyLate)) return position;
  }
  return null;
}

/**
 * The fairest place, the plain way: plans the desk with the rush at every place and keeps the one
 * with the fewest missed promises (the rush's own included), then the fewest working days late in
 * all, then the higher place.
 */
export function fairestPlace(input: DeskInput, rush: QueuedRequest): FairestPlace {
  const isWorking = workingDayCheck(input);
  const daysLate = (promised: IsoDate, end: IsoDate): number => {
    let count = 0;
    for (let date = addDays(promised, 1); date <= end; date = addDays(date, 1)) if (isWorking(date)) count += 1;
    return count;
  };
  const scores: PlaceScore[] = [];
  let best: (Omit<FairestPlace, 'scores' | 'checked' | 'total' | 'dependsOn'> & { dependsOn: Set<RequestId> }) | null = null;
  const total = input.requests.length + 1;
  const lateBefore = new Map(schedule(input).results.map((result) => [result.id, result.late]));
  /** Lower is fairer: sure misses, existing requests newly late, possible misses, days late, then the higher place. */
  const key = (score: PlaceScore) => [score.missedPromises, score.newlyLate, score.possibleMisses, score.overdueDays];
  for (let position = 0; position < total; position += 1) {
    const plan = schedule({ ...input, requests: insertAt(input.requests, rush, position) });
    let missedPromises = 0;
    let possibleMisses = 0;
    let overdueDays = 0;
    let overdueAtLeast = false;
    let rushDaysLate: number | null = null;
    const newlyLate = plan.results.filter((result) => result.id !== rush.id && result.late === true && lateBefore.get(result.id) !== true).length;
    const missed: RequestId[] = [];
    const uncertain: RequestId[] = [];
    const unknown: RequestId[] = [];
    const dependsOn = new Set<RequestId>();
    for (const result of plan.results) {
      if (result.promisedDate === null) continue;
      if (result.late === null) {
        if (result.status !== 'done') unknown.push(result.id);
        if (result.status === 'none') dependsOn.add(result.id);
        continue;
      }
      if (result.status === 'uncertain') {
        uncertain.push(result.id);
        for (const id of result.uncertainBecause) dependsOn.add(id);
        if (result.late) possibleMisses += 1;
        continue;
      }
      if (!result.late) continue;
      missedPromises += 1;
      missed.push(result.id);
      if (result.status === 'past-horizon') overdueAtLeast = true;
      const days = daysLate(result.promisedDate, result.status === 'past-horizon' ? plan.lastDay : (result.finish as IsoDate));
      overdueDays += days;
      if (result.id === rush.id) rushDaysLate = days;
    }
    const score: PlaceScore = { position, missedPromises, newlyLate, possibleMisses, overdueDays };
    scores.push(score);
    // Places are tried top to bottom, so on a full tie the higher place stays.
    const ahead = best === null ? null : key(best);
    const mine = key(score);
    const first = ahead === null ? -1 : mine.findIndex((value, at) => value !== ahead[at]);
    const fairer = ahead === null || (first !== -1 && mine[first] < ahead[first]);
    if (fairer) best = { ...score, missed, uncertain, unknown, dependsOn, overdueAtLeast, rushPromised: rush.promisedDate !== null, rushDaysLate };
  }
  const winner = best as NonNullable<typeof best>;
  const order = [...input.requests, rush].map((request) => request.id);
  return { ...winner, dependsOn: order.filter((id) => winner.dependsOn.has(id)), checked: total, total, scores };
}

function positionFor(placement: Placement, queue: QueuedRequest[], firstSafe: number | null, fairest: () => number): number | null {
  const indexOf = (request: RequestId) => queue.findIndex((queued) => queued.id === request);
  switch (placement.kind) {
    case 'top':
      return 0;
    case 'bottom':
      return queue.length;
    case 'position':
      return Math.max(0, Math.min(queue.length, Math.trunc(placement.index)));
    case 'before':
      return indexOf(placement.request) === -1 ? null : indexOf(placement.request);
    case 'after':
      return indexOf(placement.request) === -1 ? null : indexOf(placement.request) + 1;
    case 'no-new-missed-promises':
      return placement.at === undefined ? firstSafe : Math.max(0, Math.min(queue.length, Math.trunc(placement.at)));
    case 'fairest':
      return placement.at === undefined ? fairest() : Math.max(0, Math.min(queue.length, Math.trunc(placement.at)));
    case 'defer':
      return null;
  }
}

export function compareOffers(
  input: DeskInput,
  rush: QueuedRequest,
  offers: Offer[],
  options: CompareOptions = {},
): Comparison {
  const baseline = schedule(options.against ?? input);
  const isWorking = workingDayCheck(input);
  const firstSafe = firstPlaceWithNoNewMissedPromises(input, rush, options);
  // Not placed: the desk is `input` as it stands, what-if edits included, so
  // the edits' own effect on other requests is measured too (review L1-1).
  const unplaced = schedule(input);
  let fairest: FairestPlace | null = null;
  const fairestOnce = (): FairestPlace => (fairest ??= fairestPlace(input, rush));
  const results = offers.map((offer): OfferResult => {
    const position = positionFor(offer.placement, input.requests, firstSafe, () => fairestOnce().position);
    if (position === null) {
      return {
        offerId: offer.id,
        placement: offer.placement,
        outcome: offer.placement.kind === 'defer' ? 'deferred' : 'not-possible',
        position: null,
        rush: null,
        ...measure(baseline, unplaced, isWorking),
        plan: unplaced,
      };
    }
    const plan = schedule({ ...input, requests: insertAt(input.requests, rush, position) });
    return {
      offerId: offer.id,
      placement: offer.placement,
      outcome: 'placed',
      position,
      rush: plan.results[position],
      ...measure(baseline, plan, isWorking),
      plan,
      ...(offer.placement.kind === 'fairest' && offer.placement.at === undefined ? { fairest: fairestOnce() } : {}),
    };
  });
  return { baseline, offers: results, firstPlaceWithNoNewMissedPromises: firstSafe };
}

// ---------------------------------------------------------------- roll forward and explain

export function rollForward(input: DeskInput, today: IsoDate): DeskInput {
  if (today <= input.today) return input;
  const sticky = resolvePolicy(input.policy).stickyOwner;
  const done = new Map<string, { days: number; last: ReviewerId }>();
  for (const slot of schedule(input).slots) {
    if (slot.date >= today) continue;
    const key = `${slot.request}|${slot.step}`;
    done.set(key, { days: (done.get(key)?.days ?? 0) + 1, last: slot.reviewer });
  }
  const requests = input.requests.map((request) => ({
    ...request,
    steps: request.steps.map((step, index): Step => {
      const worked = done.get(`${request.id}|${index}`);
      if (!worked || step.days === null) return step;
      const days = step.days - worked.days;
      return { ...step, days, owner: sticky && days > 0 ? worked.last : null };
    }),
  }));
  return { ...input, today, requests };
}

export function explain(plan: Plan, request: RequestId): Explanation | null {
  const result = plan.results.find((candidate) => candidate.id === request);
  if (!result) return null;
  const states = [...dayStates(plan, request).entries()].sort(([a], [b]) => (a < b ? -1 : 1));
  const stepOf = (state: DayState) => (state.kind === 'work' ? state.slot.step : state.kind === 'wait' ? state.wait.step : -1);
  const steps = result.steps.map(
    (step, index): ExplainedStep => ({
      ...step,
      timeline: states.filter(([, state]) => stepOf(state) === index).map(([date, state]) => ({ date, state })),
    }),
  );
  return { ...result, steps };
}

export const toyScheduler: Scheduler = { schedule, compareOffers, firstPlaceWithNoNewMissedPromises, rollForward, explain };
