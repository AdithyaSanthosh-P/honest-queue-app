import { fromDayNumber, toDayNumber, weekdayOf } from '../../shared/dates';
import type { DeskInput, Plan, Slot, Wait } from '../../shared/scheduler';
import { resolvePolicy } from '../../src/scheduler';

/**
 * Checks a plan against the rules every plan must keep, whatever the desk:
 * nobody works while away, on a day off or on two things at once; steps are done in
 * order by people who may do them; and every working day a request is open is
 * accounted for by a day of work or a wait that says who was away or busy.
 *
 * Returns one line per broken rule. An empty list means the plan holds together.
 */
export function checkPlan(input: DeskInput, plan: Plan): string[] {
  const problems: string[] = [];
  const policy = resolvePolicy(input.policy);
  const holidays = new Set(input.holidays);
  const away = new Set(input.absences.map((absence) => `${absence.date}|${absence.reviewer}`));
  const teamOf = new Map(input.reviewers.map((reviewer) => [reviewer.id, reviewer.team]));
  const position = new Map(input.requests.map((request, index) => [request.id, index]));
  const isWorkingDay = (date: string) => policy.workingWeekdays.includes(weekdayOf(date)) && !holidays.has(date);

  // The lists are in order: by date, then by place in the queue.
  const inOrder = (list: readonly (Slot | Wait)[], name: string) => {
    for (let i = 1; i < list.length; i += 1) {
      const a = list[i - 1];
      const b = list[i];
      const aPlace = position.get(a.request) ?? -1;
      const bPlace = position.get(b.request) ?? -1;
      if (a.date > b.date || (a.date === b.date && aPlace >= bPlace)) {
        problems.push(`${name} out of order at ${b.date} ${b.request}`);
      }
    }
  };
  inOrder(plan.slots, 'slots');
  inOrder(plan.waits, 'waits');

  const slotAt = new Map<string, Slot>(); // date|reviewer
  for (const slot of plan.slots) {
    const key = `${slot.date}|${slot.reviewer}`;
    if (slotAt.has(key)) problems.push(`${slot.reviewer} works on two things on ${slot.date}`);
    slotAt.set(key, slot);
    if (!isWorkingDay(slot.date)) problems.push(`${slot.reviewer} works on ${slot.date}, a day the desk is closed`);
    if (away.has(key)) problems.push(`${slot.reviewer} works on ${slot.date} while away`);
    if (slot.date < plan.today) problems.push(`work on ${slot.date}, before the plan starts`);
  }

  for (const request of input.requests) {
    const result = plan.results.find((candidate) => candidate.id === request.id);
    if (result === undefined) {
      problems.push(`${request.id} has no result`);
      continue;
    }
    const slots = plan.slots.filter((slot) => slot.request === request.id);
    const waits = plan.waits.filter((wait) => wait.request === request.id);

    // One thing a day: a day of work or a wait, never both, never two.
    const days = new Map<string, 'work' | 'wait'>();
    for (const [kind, list] of [['work', slots], ['wait', waits]] as const) {
      for (const entry of list) {
        if (days.has(entry.date)) problems.push(`${request.id} has two entries on ${entry.date}`);
        days.set(entry.date, kind);
      }
    }

    // Steps in order, by people who may do them, for exactly the days they need.
    let previousFinish: string | null = null;
    request.steps.forEach((step, index) => {
      const stepSlots = slots.filter((slot) => slot.step === index);
      const stepResult = result.steps[index];
      if (step.days === 0 && stepSlots.length > 0) problems.push(`${request.id} step ${index} is finished but gets work`);
      if (stepSlots.length === 0) {
        if (stepResult.start !== null || stepResult.finish !== null) {
          problems.push(`${request.id} step ${index} has dates but no work`);
        }
        return;
      }
      if (step.days === null || step.team === null) {
        problems.push(`${request.id} step ${index} gets work though an input is missing`);
        return;
      }
      if (stepSlots.length > step.days) problems.push(`${request.id} step ${index} gets more days than it needs`);
      if (result.finish !== null && stepSlots.length !== step.days) {
        problems.push(`${request.id} step ${index} gets ${stepSlots.length} days, needs ${step.days}`);
      }
      const first = stepSlots[0].date;
      const last = stepSlots[stepSlots.length - 1].date;
      if (stepResult.start !== first || (stepSlots.length === step.days && stepResult.finish !== last)) {
        problems.push(`${request.id} step ${index}: start or finish does not match its days of work`);
      }
      if (previousFinish !== null && first <= previousFinish) {
        problems.push(`${request.id} step ${index} starts on ${first}, not after the step before it`);
      }
      previousFinish = last;
      const workers = [...new Set(stepSlots.map((slot) => slot.reviewer))];
      if (JSON.stringify(workers) !== JSON.stringify(stepResult.workedBy)) {
        problems.push(`${request.id} step ${index}: workedBy does not match its days of work`);
      }
      if (policy.stickyOwner && workers.length > 1) {
        problems.push(`${request.id} step ${index} changes hands though its owner keeps it`);
      }
      for (const slot of stepSlots) {
        if (teamOf.get(slot.reviewer) !== step.team) problems.push(`${slot.reviewer} is not on ${step.team}`);
        if (!stepResult.eligible.includes(slot.reviewer)) {
          problems.push(`${request.id} step ${index}: ${slot.reviewer} is not among those who may do it`);
        }
        if (step.reviewer !== null && slot.reviewer !== step.reviewer && !(policy.stickyOwner && step.owner !== null)) {
          problems.push(`${request.id} step ${index} names ${step.reviewer} but ${slot.reviewer} works on it`);
        }
      }
    });

    // Every working day from the start of the plan to the request's finish is accounted for.
    if (result.finish !== null) {
      const lastSlot = slots.length === 0 ? null : slots[slots.length - 1].date;
      if (lastSlot !== result.finish) problems.push(`${request.id} finishes ${result.finish} but last works ${lastSlot}`);
      for (let day = toDayNumber(plan.today); day <= toDayNumber(result.finish); day += 1) {
        const date = fromDayNumber(day);
        if (isWorkingDay(date) && !days.has(date)) problems.push(`${request.id}: nothing says why it sat idle on ${date}`);
        if (!isWorkingDay(date) && days.has(date)) problems.push(`${request.id} has an entry on ${date}, a closed day`);
      }
      for (const date of days.keys()) {
        if (date > result.finish) problems.push(`${request.id} has an entry on ${date}, after it finished`);
      }
      const late = result.promisedDate === null ? null : result.finish > result.promisedDate;
      if (result.late !== late) problems.push(`${request.id}: late flag is wrong`);
    } else if (result.late !== null) {
      problems.push(`${request.id} has no date but a late flag`);
    }

    // Every wait names real reasons: each person who could have done it was away or busy that day.
    for (const wait of waits) {
      const stepResult = result.steps[wait.step];
      const { blockers } = wait.detail;
      if (blockers.length === 0) problems.push(`${request.id} waits on ${wait.date} with no reason`);
      // A step waiting for its owner names exactly that owner: whoever last worked on the step
      // before this day, or the owner recorded on the step when the plan began (review L2-8: this
      // used to compare the blockers with themselves).
      const owner =
        slots.filter((slot) => slot.step === wait.step && slot.date < wait.date).at(-1)?.reviewer ??
        request.steps[wait.step].owner;
      const expected = wait.detail.limitedTo === 'owner' ? (owner === null ? [] : [owner]) : stepResult.eligible;
      if (JSON.stringify(blockers.map((b) => b.reviewer)) !== JSON.stringify(expected)) {
        problems.push(`${request.id} wait on ${wait.date} does not list everyone who could have done it`);
      }
      for (const blocker of blockers) {
        const key = `${wait.date}|${blocker.reviewer}`;
        if (blocker.why === 'away') {
          if (!away.has(key)) problems.push(`${request.id} wait on ${wait.date}: ${blocker.reviewer} was not away`);
        } else {
          const slot = slotAt.get(key);
          if (slot === undefined || slot.request !== blocker.request || slot.step !== blocker.step) {
            problems.push(`${request.id} wait on ${wait.date}: ${blocker.reviewer} was not busy with that`);
          }
        }
      }
      const kinds = new Set(blockers.map((blocker) => blocker.why));
      const reason = kinds.size === 2 ? 'away-and-busy' : kinds.has('away') ? 'away' : 'busy';
      if (wait.reason !== reason) problems.push(`${request.id} wait on ${wait.date}: reason does not match its blockers`);
    }
  }
  return problems;
}
