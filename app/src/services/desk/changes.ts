/**
 * What one desk revision changed (plan T-204, T-005 rule 3): every revision can be replayed from
 * its own row. The change is stored in the revision's `edits_json` as a one-item list holding a
 * `DeskChange`; the revision's `order_json` always holds the whole queue after it.
 *
 *  - `edit`: the lead's edits, with the IDs made for each before saving.
 *  - `reorder`: a new order (the order itself is in `order_json`).
 *  - `place`: one new request given its place at the bottom.
 *  - `sync`: what a read of Jira found, with the values: requests that left, came back (without a
 *    place), arrived, or changed their title or promised date. Requests Jira now places in another
 *    space (`moved`) are taken off the desk entirely rather than kept as done, so a request has one
 *    desk row: the desk of the space it is in. Revisions from before `moved` have none.
 *  - `accept`: a decision on a rush request (T-205): the what-if edits saved with it, and its place
 *    (`null` for "not now"). The decision itself is in the revision's `decision_json`.
 *  - `created`: the desk's first revision.
 */
import type { IsoDate } from '../../../shared/dates';
import type { DeskEdit } from '../../../shared/desk';
import type { ProposalSource, StepDraft, TextSpan } from '../../../shared/intake';
import type { RequestId } from '../../../shared/scheduler';
import { applyAdvance, applyEdits, type DeskState, type PlanAdvance } from './model';

export interface ArrivedRequest {
  id: RequestId;
  key: string;
  title: string;
  promisedDate: IsoDate | null;
}

export interface ChangedRequest {
  id: RequestId;
  title: string;
  promisedDate: IsoDate | null;
}

/**
 * A change made on a later day than the desk's anchor carries `advance`: the plan moved to that day
 * first, saved in the same revision (final review, 4 #4). Revisions without it are as before.
 */
export type DeskChange = (
  | { kind: 'created' }
  | { kind: 'edit'; edits: DeskEdit[]; createdIds: (string | null)[] }
  | { kind: 'reorder' }
  | { kind: 'place'; requestId: RequestId }
  | { kind: 'sync'; left: RequestId[]; reopened: RequestId[]; arrived: ArrivedRequest[]; changed: ChangedRequest[]; moved?: RequestId[] }
  | { kind: 'accept'; edits: DeskEdit[]; createdIds: (string | null)[]; requestId: RequestId; position: number | null }
  /** A lead confirmed a proposal (T-207): the request's steps, with where each came from. */
  | { kind: 'confirm'; proposalId: string; requestId: RequestId; steps: StepDraft[]; source: ProposalSource; citations: TextSpan[][] }
) & { advance?: PlanAdvance };

export type RevisionKind = 'created' | 'edit' | 'reorder' | 'place' | 'sync' | 'accept' | 'confirm';

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** The change kept in a revision row's `edits_json`, or `null` for a row this desk service didn't write. */
export function changeOf(editsJson: unknown): DeskChange | null {
  if (!Array.isArray(editsJson) || editsJson.length !== 1) return null;
  const change = editsJson[0] as { kind?: unknown } | null;
  if (change === null || typeof change !== 'object') return null;
  return ['created', 'edit', 'reorder', 'place', 'sync', 'accept', 'confirm'].includes(String(change.kind)) ? (change as DeskChange) : null;
}

/** The queue after a change, from the queue before it. */
export function orderAfter(state: DeskState, change: DeskChange, reorder?: RequestId[]): RequestId[] {
  switch (change.kind) {
    case 'reorder':
      return [...(reorder ?? state.order)];
    case 'place':
      return [...state.order, change.requestId];
    case 'sync':
      // A reopened request comes back without a place, like a new one: nobody's date moves until a
      // lead places it (review, 6; the same rule as "place at the bottom").
      return state.order.filter((id) => !change.left.includes(id) && !(change.moved ?? []).includes(id));
    case 'accept': {
      if (change.position === null) return [...state.order];
      const order = state.order.filter((id) => id !== change.requestId);
      order.splice(Math.max(0, Math.min(order.length, change.position)), 0, change.requestId);
      return order;
    }
    default:
      return [...state.order];
  }
}

/**
 * The desk after one revision: the change applied to `state`, at `revision`, with the order the
 * revision recorded. Pure; throws only for an edit that can't apply (which a saved revision never is).
 */
export function applyChange(state: DeskState, change: DeskChange, revision: number, order: RequestId[]): DeskState {
  let next = change.advance ? applyAdvance(state, change.advance) : copy(state);
  switch (change.kind) {
    case 'edit':
      next = applyEdits(next, change.edits, change.createdIds, { replay: true });
      break;
    case 'place': {
      const request = next.requests.find((candidate) => candidate.id === change.requestId);
      if (request) request.state = 'open';
      break;
    }
    case 'confirm': {
      next = applyEdits(next, [{ kind: 'set-steps', request: change.requestId, steps: change.steps }], [null], { replay: true });
      const request = next.requests.find((candidate) => candidate.id === change.requestId);
      request?.steps.forEach((step, index) => {
        step.source = change.source;
        step.citations = change.citations[index] ?? [];
      });
      break;
    }
    case 'accept': {
      next = applyEdits(next, change.edits, change.createdIds, { replay: true });
      const request = next.requests.find((candidate) => candidate.id === change.requestId);
      if (request && change.position !== null) request.state = 'open';
      break;
    }
    case 'sync': {
      const moved = change.moved ?? [];
      next.requests = next.requests.filter((request) => !moved.includes(request.id));
      for (const request of next.requests) {
        if (change.left.includes(request.id)) request.state = 'done';
        if (change.reopened.includes(request.id)) request.state = 'unplaced';
        const changed = change.changed.find((candidate) => candidate.id === request.id);
        if (changed) {
          request.title = changed.title;
          if (request.promiseSource !== 'manual' || changed.promisedDate !== request.promisedDate) {
            request.promisedDate = changed.promisedDate;
            request.promiseSource = changed.promisedDate === null ? null : 'jira-due-date';
          }
        }
      }
      for (const arrived of change.arrived) {
        if (next.requests.some((candidate) => candidate.id === arrived.id)) continue;
        next.requests.push({
          id: arrived.id,
          key: arrived.key,
          title: arrived.title,
          state: 'unplaced',
          promisedDate: arrived.promisedDate,
          promiseSource: arrived.promisedDate === null ? null : 'jira-due-date',
          inputsConfirmed: false,
          steps: [],
        });
      }
      break;
    }
    default:
      break;
  }
  next.revision = revision;
  next.order = [...order];
  return next;
}
