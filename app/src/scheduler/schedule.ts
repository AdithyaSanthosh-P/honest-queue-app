import { fromDayNumber } from '../../shared/dates';
import type { DateStatus, DeskInput, MissingInput, Plan, RequestResult } from '../../shared/scheduler';
import { isLate, prepare, simulate } from './engine';
import { findUncertain } from './uncertainty';

/**
 * Plans the desk day by day from `input.today` (the rules are in `engine.ts`).
 *
 * A request with a missing input is planned up to that step and gets no date. Every other
 * request whose date could change once the gap is filled is marked `uncertain`, with the
 * requests that could change it; the rest are `firm`.
 *
 * Same inputs, same answer: nothing here reads the clock.
 */
export function schedule(input: DeskInput): Plan {
  const prepared = prepare(input);
  const { slots, waits } = simulate(prepared);
  const uncertain = findUncertain(prepared);

  const results = prepared.states.map((state): RequestResult => {
    const { request } = state;
    const missing: MissingInput[] =
      state.steps.length === 0
        ? [{ request: request.id, step: null, what: 'steps' }]
        : state.steps.flatMap((plan) => plan.missing.map((what) => ({ request: request.id, step: plan.index, what })));
    const because = uncertain.get(state.position) ?? [];

    let status: DateStatus;
    if (missing.length > 0) status = 'none';
    else if (!state.hasWork) status = 'done';
    else if (state.pastHorizon) status = 'past-horizon';
    else status = because.length > 0 ? 'uncertain' : 'firm';

    const dated = status === 'firm' || status === 'uncertain';
    const finish = dated ? fromDayNumber(state.finish as number) : null;
    return {
      id: request.id,
      position: state.position,
      status,
      finish,
      promisedDate: request.promisedDate,
      late: status === 'none' || status === 'done' ? null : isLate(state, prepared.lastDay),
      missing,
      uncertainBecause: status === 'uncertain' ? because : [],
      steps: state.steps.map((plan) => ({
        team: plan.step.team,
        days: plan.step.days,
        eligible: [...plan.eligible],
        limitedTo: plan.limitedTo,
        start: plan.start === null ? null : fromDayNumber(plan.start),
        finish: plan.finish === null ? null : fromDayNumber(plan.finish),
        workedBy: [...plan.workedBy],
      })),
    };
  });

  return { today: input.today, lastDay: fromDayNumber(prepared.lastDay), policy: prepared.policy, results, slots, waits };
}
