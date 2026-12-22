/**
 * A request's first promise on a desk, written the moment it first has one (coord's review of D,
 * MUST 1). Every change to a promise on a desk goes through `appendRevision`: a sync that brings a
 * request in or changes its due date, and an edit in the app. Just before such a change is saved,
 * the promise the request had is written to the ledger if none is recorded yet; just after, the new
 * promise is written only if still none is. A row with no first promise (a request resolved before
 * it had one) is filled once; a first promise is never overwritten. So moving a promise later, in
 * Jira or in the app, can never turn a miss into a keep.
 *
 * No desk-service imports, so the desk store can call this without an import loop.
 */
import type { IsoDate } from '../../../shared/dates';
import type { RequestId } from '../../../shared/scheduler';
import type { Tables } from '../../store/tables';
import type { DeskChange } from '../desk/changes';

export type FirstPromiseTables = Pick<Tables, 'promise_ledger' | 'requests'>;

/** Writes `promised` as the first promise if none is recorded. Answers whether it wrote. */
export async function notePromise(tables: Pick<Tables, 'promise_ledger'>, deskId: string, issueId: RequestId, promised: IsoDate | null, now: string): Promise<boolean> {
  if (promised === null) return false;
  const key = { desk_id: deskId, issue_id: issueId };
  let known = (await tables.promise_ledger.find(key, { limit: 1 }))[0];
  if (known === undefined) {
    const inserted = await tables.promise_ledger.insert({ ...key, first_promised: promised, resolved_on: null, updated_at: now });
    if (inserted.ok) return true;
    // Another writer got there first: fall through and fill its row only if it has no promise.
    known = (await tables.promise_ledger.find(key, { limit: 1 }))[0];
    if (known === undefined) return false;
  }
  if (known.first_promised !== null) return false;
  await tables.promise_ledger.update(key, { first_promised: promised, updated_at: now });
  return true;
}

/** The promises a desk change sets: requests arriving or changing in a sync, and promise edits in the app. */
export function promisesSetBy(change: DeskChange): Array<{ request: RequestId; promisedDate: IsoDate | null }> {
  switch (change.kind) {
    case 'sync':
      return [
        ...change.arrived.map((request) => ({ request: request.id, promisedDate: request.promisedDate })),
        ...change.changed.map((request) => ({ request: request.id, promisedDate: request.promisedDate })),
      ];
    case 'edit':
    case 'accept':
      return change.edits.flatMap((edit) => (edit.kind === 'set-promised-date' ? [{ request: edit.request, promisedDate: edit.promisedDate }] : []));
    default:
      return [];
  }
}

/** Before a change is saved: the promise each touched request has now, if no first promise is recorded. */
export async function notePromisesBefore(tables: FirstPromiseTables, deskId: string, change: DeskChange, now: string): Promise<void> {
  for (const { request } of promisesSetBy(change)) {
    const current = (await tables.requests.find({ desk_id: deskId, issue_id: request }, { limit: 1 }))[0];
    if (current !== undefined) await notePromise(tables, deskId, request, current.promised_date, now);
  }
}

/** After a change is saved: the promise it set, if still no first promise is recorded. */
export async function notePromisesAfter(tables: FirstPromiseTables, deskId: string, change: DeskChange, now: string): Promise<void> {
  for (const { request, promisedDate } of promisesSetBy(change)) await notePromise(tables, deskId, request, promisedDate, now);
}
