import type { ExplainedDay, ExplainedStep, Explanation, Plan, RequestId } from '../../shared/scheduler';

/**
 * Opens up one request's date: its steps in order, who may do each one, and for every
 * working day from the start of the plan until the request finishes, either the reviewer
 * who worked on it or the reason it waited.
 *
 * Everything comes from the plan itself, so the explanation can never disagree with the
 * dates. Returns `null` when the request isn't in the plan.
 */
export function explain(plan: Plan, request: RequestId): Explanation | null {
  const result = plan.results.find((candidate) => candidate.id === request);
  if (result === undefined) return null;

  const timelines: ExplainedDay[][] = result.steps.map(() => []);
  for (const slot of plan.slots) {
    if (slot.request === request) timelines[slot.step]?.push({ date: slot.date, state: { kind: 'work', slot } });
  }
  for (const wait of plan.waits) {
    if (wait.request === request) timelines[wait.step]?.push({ date: wait.date, state: { kind: 'wait', wait } });
  }

  const steps = result.steps.map(
    (step, index): ExplainedStep => ({
      ...step,
      timeline: timelines[index].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0)),
    }),
  );
  return { ...result, steps };
}
