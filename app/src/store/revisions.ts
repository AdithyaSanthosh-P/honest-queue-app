/**
 * The desk's revisions (plan T-201, T-005): the append-only source of truth for order and
 * decisions. Every change to a desk is one insert of revision N + 1; the current revision is
 * always the highest one, never a stored copy.
 *
 * Accept order of work (T-005, rule 2): permission, validation, then `byRetryId` before any
 * freshness check, and again after a duplicate key. Same hash: replay. Different hash:
 * `INVALID_INPUT`. A revision collision with no retry row: `STALE`.
 */
import type { Row } from '../../shared/schema';
import { keyName } from './schema';
import type { Tables } from './tables';

export type RevisionRow = Row<'desk_revisions'>;

/** The unique key on (`desk_id`, `retry_id`); a duplicate on it means "this accept was already sent". */
export const RETRY_KEY = keyName('uq', 'desk_revisions', ['desk_id', 'retry_id']);

export type AppendResult =
  /** The decision is made: everything after this is catch-up. */
  | { kind: 'saved' }
  /** Someone else wrote revision N first: the desk moved on. */
  | { kind: 'revision-taken' }
  /** This retry ID is already used on this desk: here is that row. */
  | { kind: 'retry-taken'; existing: RevisionRow | null };

export interface Revisions {
  /** The highest revision of a desk, or `null` when it has none. */
  latest(deskId: string): Promise<RevisionRow | null>;
  /** Revisions after `revision`, oldest first, at most `limit`. */
  after(deskId: string, revision: number, limit: number): Promise<RevisionRow[]>;
  byRetryId(deskId: string, retryId: string): Promise<RevisionRow | null>;
  /** The one insert. */
  append(row: RevisionRow): Promise<AppendResult>;
}

export function revisions(tables: Pick<Tables, 'desk_revisions'>): Revisions {
  const table = tables.desk_revisions;
  const byRetryId = async (deskId: string, retryId: string) => (await table.find({ desk_id: deskId, retry_id: retryId }, { limit: 1 }))[0] ?? null;
  return {
    async latest(deskId) {
      return (await table.find({ desk_id: deskId }, { orderBy: [['revision', 'desc']], limit: 1 }))[0] ?? null;
    },
    async after(deskId, revision, limit) {
      return table.find({ desk_id: deskId }, { orderBy: [['revision', 'asc']], above: { column: 'revision', value: revision }, limit });
    },
    byRetryId,
    async append(row) {
      const result = await table.insert(row);
      if (result.ok) return { kind: 'saved' };
      if (result.duplicate === RETRY_KEY) return { kind: 'retry-taken', existing: row.retry_id === null ? null : await byRetryId(row.desk_id, row.retry_id) };
      // A collision on the revision can hide a retry that also collides: look it up again (rule 2).
      if (row.retry_id !== null) {
        const existing = await byRetryId(row.desk_id, row.retry_id);
        if (existing !== null) return { kind: 'retry-taken', existing };
      }
      return { kind: 'revision-taken' };
    },
  };
}
