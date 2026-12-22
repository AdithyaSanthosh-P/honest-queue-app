import type { RequestId, ReviewerId } from '../../shared/scheduler';
import type { Prepared } from '../../src/scheduler/engine';

/**
 * Which dates could change once a missing input is filled in.
 *
 * A request with a gap (no size, no team, nobody to do a step, or no steps at all) stops
 * at the gap. Nobody knows when its remaining steps will run or for how long, so they
 * are "open". An open step can change another step when all of these hold:
 *
 *  - they can compete for a reviewer (someone may do both);
 *  - the open step's request may be served first: it is ahead in the queue, or, when
 *    a reviewer keeps a step they start, anywhere in the queue;
 *  - the other step is not already finished, in this plan, before the open step could begin.
 *
 * A step that can be changed is open in turn, from the same day, and so is every later
 * step of its request. The search runs until nothing more opens. A request with any open
 * step has an uncertain date; a request with none is firm, whatever the gap turns out to be.
 */

/** `null` stands for "anyone": the step's team is not known. */
type People = ReadonlySet<ReviewerId> | null;

interface Node {
  position: number;
  stepIndex: number;
  people: People;
  /** Last day of work in this plan; `null` when the step is not planned at all. */
  finish: number | null;
  /** The first day this step's plan could differ. `Infinity` while nothing can change it. */
  openFrom: number;
  /** The incomplete requests that can change it. */
  because: Set<RequestId>;
}

function share(a: People, b: People): boolean {
  if (a === null) return b === null || b.size > 0;
  if (b === null) return a.size > 0;
  for (const person of a) if (b.has(person)) return true;
  return false;
}

/**
 * For each request (by place in the queue) with a date that could change: the incomplete
 * requests that could change it. Call after `simulate` has run to the end.
 */
export function findUncertainReference(prepared: Prepared): Map<number, RequestId[]> {
  const { states, policy, today } = prepared;
  const nodes: Node[] = [];
  const byRequest = new Map<number, Node[]>();
  const queue: Node[] = [];

  for (const state of states) {
    const own: Node[] = [];
    const incomplete = state.gap !== null || state.steps.length === 0;
    if (state.steps.length === 0) {
      // Nothing is known about this request: it may need anyone, from today.
      own.push({ position: state.position, stepIndex: 0, people: null, finish: null, openFrom: today, because: new Set([state.request.id]) });
    }
    // The gap step can start the day after the work before it ends.
    let gapOpensOn = today;
    for (const plan of state.steps) {
      if (plan.step.days === 0) continue;
      const beyondGap = state.gap !== null && plan.index >= state.gap;
      if (!beyondGap && plan.finish !== null) gapOpensOn = plan.finish + 1;
      own.push({
        position: state.position,
        stepIndex: plan.index,
        people: plan.step.team === null ? null : new Set(plan.eligible),
        finish: beyondGap ? null : plan.finish,
        openFrom: beyondGap ? gapOpensOn : Infinity,
        because: new Set(beyondGap ? [state.request.id] : []),
      });
    }
    if (incomplete) for (const node of own) if (node.openFrom !== Infinity) queue.push(node);
    byRequest.set(state.position, own);
    nodes.push(...own);
  }

  const open = (node: Node, from: number, because: ReadonlySet<RequestId>): void => {
    let changed = false;
    if (from < node.openFrom) {
      node.openFrom = from;
      changed = true;
    }
    for (const id of because) {
      if (!node.because.has(id)) {
        node.because.add(id);
        changed = true;
      }
    }
    if (changed) queue.push(node);
  };

  while (queue.length > 0) {
    const source = queue.pop() as Node;
    // Every later step of the same request shifts with it.
    for (const later of byRequest.get(source.position) ?? []) {
      if (later.stepIndex > source.stepIndex) open(later, source.openFrom, source.because);
    }
    for (const other of nodes) {
      if (other.position === source.position) continue;
      if (!policy.stickyOwner && source.position > other.position) continue;
      if (other.finish !== null && other.finish < source.openFrom) continue;
      if (!share(source.people, other.people)) continue;
      open(other, source.openFrom, source.because);
    }
  }

  const uncertain = new Map<number, RequestId[]>();
  for (const state of states) {
    if (state.gap !== null || state.steps.length === 0) continue;
    const because = new Set<RequestId>();
    for (const node of byRequest.get(state.position) ?? []) {
      if (node.openFrom !== Infinity) for (const id of node.because) because.add(id);
    }
    if (because.size > 0) {
      // In queue order, so the answer is the same every time.
      uncertain.set(
        state.position,
        states.filter((candidate) => because.has(candidate.request.id)).map((candidate) => candidate.request.id),
      );
    }
  }
  return uncertain;
}
