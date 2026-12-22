import type { RequestId, ReviewerId } from '../../shared/scheduler';
import type { Prepared } from './engine';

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
 * step of its request. A request with any open step has an uncertain date, naming the
 * incomplete requests that reach it; a request with none is firm, whatever the gap turns out to be.
 *
 * Worked out in two passes over a graph of steps, found through an index of who may do
 * which step (review L2-1: comparing every step with every other one each time a mark spread
 * took 20 seconds on a 200-request desk with 10% of steps unsized):
 *  1. the first day each step could change: gaps are taken in order of the day they open, and
 *     each step is settled the first time it is reached, since a later gap can only bring a later day;
 *  2. which incomplete requests reach each step: one bit per incomplete request, spread along
 *     the links that pass the test in (1) until nothing changes.
 */

interface Node {
  index: number;
  position: number;
  stepIndex: number;
  /** Who may do the step; `null` when its team isn't known, so it could need anyone. */
  people: ReadonlySet<ReviewerId> | null;
  /** Last day of work in this plan; `null` when the step is not planned at all. */
  finish: number | null;
  /** The first day this step's plan could differ. `Infinity` while nothing can change it. */
  openFrom: number;
  /** For an open step past a gap: the bit of its own request. */
  gapBit: number | null;
}

/**
 * For each request (by place in the queue) with a date that could change: the incomplete
 * requests that could change it, in queue order. Call after `simulate` has run to the end.
 */
export function findUncertain(prepared: Prepared): Map<number, RequestId[]> {
  const { states, policy, today } = prepared;
  const incomplete = states.filter((state) => state.gap !== null || state.steps.length === 0);
  if (incomplete.length === 0) return new Map();
  const bitOf = new Map(incomplete.map((state, bit) => [state.position, bit]));

  // ---- the steps
  const nodes: Node[] = [];
  const byRequest: Node[][] = states.map(() => []);
  const add = (node: Omit<Node, 'index'>): void => {
    const full = { ...node, index: nodes.length };
    nodes.push(full);
    byRequest[node.position].push(full);
  };
  for (const state of states) {
    const bit = bitOf.get(state.position) ?? null;
    if (state.steps.length === 0) {
      // Nothing is known about this request: it may need anyone, from today.
      add({ position: state.position, stepIndex: 0, people: null, finish: null, openFrom: today, gapBit: bit });
    }
    // The gap step can start the day after the work before it ends.
    let gapOpensOn = today;
    for (const plan of state.steps) {
      if (plan.step.days === 0) continue;
      const beyondGap = state.gap !== null && plan.index >= state.gap;
      if (!beyondGap && plan.finish !== null) gapOpensOn = plan.finish + 1;
      add({
        position: state.position,
        stepIndex: plan.index,
        people: plan.step.team === null ? null : new Set(plan.eligible),
        finish: beyondGap ? null : plan.finish,
        openFrom: beyondGap ? gapOpensOn : Infinity,
        gapBit: beyondGap ? bit : null,
      });
    }
  }

  // ---- who could compete with whom, through the reviewers they share.
  // Steps the same people may do form one group; for each group, the groups that share a
  // reviewer with it are found once. Walking a step's competitors reviewer by reviewer instead
  // reached each of them once per shared reviewer: 128 times over on a team of 128 (Codex re-check, item 11).
  const anyone: Node[] = [];
  const hasPeople: Node[] = [];
  const groups: Node[][] = [];
  const groupPeople: ReviewerId[][] = [];
  const groupOf = new Int32Array(nodes.length).fill(-1);
  const groupByPeople = new Map<string, number>();
  const groupsByReviewer = new Map<ReviewerId, number[]>();
  for (const node of nodes) {
    if (node.people === null) {
      anyone.push(node);
      continue;
    }
    if (node.people.size === 0) continue;
    hasPeople.push(node);
    const people = [...node.people].sort();
    const key = people.join('\u0000');
    let group = groupByPeople.get(key);
    if (group === undefined) {
      group = groups.length;
      groupByPeople.set(key, group);
      groups.push([]);
      groupPeople.push(people);
      for (const reviewer of people) {
        const list = groupsByReviewer.get(reviewer);
        if (list === undefined) groupsByReviewer.set(reviewer, [group]);
        else list.push(group);
      }
    }
    groups[group].push(node);
    groupOf[node.index] = group;
  }
  /** For each group, the groups sharing at least one reviewer with it (itself included), each once. */
  const linked: Array<number[] | undefined> = [];
  const seenGroup = new Int32Array(groups.length).fill(-1);
  const linkedGroups = (group: number): number[] => {
    const known = linked[group];
    if (known !== undefined) return known;
    const found: number[] = [];
    for (const reviewer of groupPeople[group]) {
      for (const other of groupsByReviewer.get(reviewer) ?? []) {
        if (seenGroup[other] === group) continue;
        seenGroup[other] = group;
        found.push(other);
      }
    }
    linked[group] = found;
    return found;
  };

  /** Calls `visit` for each step an open step `from` can change (a later step of its own request may come twice). */
  const forEachReached = (from: Node, visit: (node: Node) => void): void => {
    // Every later step of the same request shifts with it.
    for (const later of byRequest[from.position]) if (later.stepIndex > from.stepIndex) visit(later);
    const reach = (other: Node): void => {
      if (other.position === from.position) return;
      if (!policy.stickyOwner && from.position > other.position) return;
      if (other.finish !== null && other.finish < from.openFrom) return;
      visit(other);
    };
    if (from.people === null) {
      for (const other of anyone) reach(other);
      for (const other of hasPeople) reach(other);
      return;
    }
    if (from.people.size === 0) return;
    for (const group of linkedGroups(groupOf[from.index])) for (const other of groups[group]) reach(other);
    for (const other of anyone) reach(other);
  };

  // ---- pass 1: the first day each step could change
  const settled = new Uint8Array(nodes.length);
  const starts = nodes
    .filter((node) => node.openFrom !== Infinity)
    .sort((a, b) => a.openFrom - b.openFrom || a.index - b.index);
  for (const start of starts) {
    if (settled[start.index] === 1) continue;
    settled[start.index] = 1;
    const queue = [start];
    for (let head = 0; head < queue.length; head += 1) {
      const from = queue[head];
      forEachReached(from, (node) => {
        if (settled[node.index] === 1) return;
        settled[node.index] = 1;
        node.openFrom = from.openFrom;
        queue.push(node);
      });
    }
  }

  // ---- pass 2: which incomplete requests reach each step
  const words = Math.ceil(incomplete.length / 32);
  const bits = new Uint32Array(nodes.length * words);
  const queued = new Uint8Array(nodes.length);
  const work: Node[] = [];
  for (const node of nodes) {
    if (node.gapBit === null) continue;
    bits[node.index * words + (node.gapBit >>> 5)] |= 1 << (node.gapBit & 31);
    queued[node.index] = 1;
    work.push(node);
  }
  for (let head = 0; head < work.length; head += 1) {
    const from = work[head];
    queued[from.index] = 0;
    forEachReached(from, (node) => {
      let changed = false;
      for (let word = 0; word < words; word += 1) {
        const before = bits[node.index * words + word];
        // `>>> 0`: `|` gives a signed number, the array holds unsigned ones; without it bit 31 never compares equal.
        const after = (before | bits[from.index * words + word]) >>> 0;
        if (after !== before) {
          bits[node.index * words + word] = after;
          changed = true;
        }
      }
      if (changed && queued[node.index] === 0) {
        queued[node.index] = 1;
        work.push(node);
      }
    });
  }

  // ---- the answer, for requests that have a date
  const uncertain = new Map<number, RequestId[]>();
  for (const state of states) {
    if (state.gap !== null || state.steps.length === 0) continue;
    const reached = new Uint32Array(words);
    for (const node of byRequest[state.position]) {
      if (node.openFrom === Infinity) continue;
      for (let word = 0; word < words; word += 1) reached[word] |= bits[node.index * words + word];
    }
    const because = incomplete
      .filter((_, bit) => (reached[bit >>> 5] & (1 << (bit & 31))) !== 0)
      .map((other) => other.request.id);
    if (because.length > 0) uncertain.set(state.position, because);
  }
  return uncertain;
}
