import type { IsoDate } from '../../shared/dates';
import type { DeskInput, QueuedRequest } from '../../shared/scheduler';
import { parseDay } from './days';
import { prepare, simulate } from './engine';

/**
 * Moves the plan's start to `today`, assuming the work before then happened as planned.
 *
 * Days done are taken off each step (a step finished on the way has 0 days left and no
 * owner), and a step that is part-done keeps the reviewer who started it when the desk's
 * rules say an owner keeps their step. Scheduling the result gives the same dates as
 * scheduling `input`, for every request that still has work on `today`.
 *
 * `today` is always given by the caller: the real date, or a sample desk's frozen date.
 * Nothing here reads the clock. A `today` on or before `input.today` changes nothing. The result
 * is always a new desk that shares nothing with `input`.
 */
export function rollForward(input: DeskInput, today: IsoDate): DeskInput {
  const target = parseDay(today, 'today');
  const prepared = prepare(input);
  // Always a fresh desk, never one that shares parts with `input` (review note L2-11).
  if (target <= prepared.today) return structuredClone(input);

  simulate(prepared, target);
  const sticky = prepared.policy.stickyOwner;

  const requests = prepared.states.map((state): QueuedRequest => ({
    ...state.request,
    steps: state.request.steps.map((step, index) => {
      const plan = state.steps[index];
      if (plan.finish !== null) return { ...step, days: 0, owner: null };
      if (state.active && index === state.current) {
        return { ...step, days: state.daysLeft, owner: sticky ? state.owner : step.owner };
      }
      return { ...step };
    }),
  }));

  return structuredClone({ ...input, today, requests });
}
