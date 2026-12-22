/**
 * Which desk a request is on now (Astra's third review, 3.5).
 *
 * A request can have more than one desk row: one resolved on desk A (kept there as done), then moved
 * to desk B's space and reopened, is read onto desk B while desk A keeps its done row, because a
 * desk's later reads only ask after its open requests. Every lookup of "the request's desk" (access,
 * the request panel, customer dates and picks, compare, messages, Suggest steps, the tools) asks here,
 * so that sequence gives the one desk that holds it open, never "no desk" or a refusal. The promise
 * ledger (dashboard/ledger.ts) is the one reader that walks every row itself, because it records on
 * each desk; it applies the same rule: once a desk holds the request open, a done row elsewhere is
 * left as that desk's history.
 *
 *  - Rows on desks that Remove sample data detached never count.
 *  - Exactly one open (not done) row: that desk.
 *  - More than one open row (two desks whose filters both read it): ambiguous, so `null`; nobody
 *    can tell which desk a call means.
 *  - No open row: the one row there is (a request resolved on its desk still has its decisions and
 *    messages there), or `null` when there are none or several.
 */
import type { Row } from '../../../shared/schema';
import type { Tables } from '../../store/tables';

/**
 * A sample desk that Remove detached keeps its history rows (append-only tables) but belongs to no
 * space. Every lookup by space or request key must skip it (found on the demo site, 13 Dec: an old
 * detached desk hid the live one from the tools).
 */
export const DETACHED_PREFIX = 'removed-';
export const isDetachedDesk = (desk: { project_id: string }): boolean => desk.project_id.startsWith(DETACHED_PREFIX);

export type MembershipTables = Pick<Tables, 'requests' | 'desks'>;

/** The most desk rows one request is looked up in. */
const MAX_ROWS = 20;

/** The request's row on the one desk that holds it now, or `null` (none, or more than one). */
export async function memberRow(tables: MembershipTables, by: { issueId: string } | { issueKey: string }): Promise<{ row: Row<'requests'>; desk: Row<'desks'> } | null> {
  const rows = await tables.requests.find('issueId' in by ? { issue_id: by.issueId } : { issue_key: by.issueKey }, { limit: MAX_ROWS });
  const live: Array<{ row: Row<'requests'>; desk: Row<'desks'> }> = [];
  for (const row of rows) {
    const desk = (await tables.desks.find({ desk_id: row.desk_id }, { limit: 1 }))[0];
    if (desk !== undefined && !isDetachedDesk(desk)) live.push({ row, desk });
  }
  // By key, two different issues can't both count: a key names one issue.
  const open = live.filter((entry) => entry.row.state !== 'done');
  if (open.length === 1) return open[0];
  if (open.length > 1) return null;
  return live.length === 1 ? live[0] : null;
}

/** The desk the request is on now, or `null`. */
export async function deskOfIssue(tables: MembershipTables, issueId: string): Promise<string | null> {
  return (await memberRow(tables, { issueId }))?.row.desk_id ?? null;
}

/** The desk that holds the request open now, or `null` (only a done row, none, or ambiguous). */
export async function activeDeskOfIssue(tables: MembershipTables, issueId: string): Promise<string | null> {
  const found = await memberRow(tables, { issueId });
  return found === null || found.row.state === 'done' ? null : found.row.desk_id;
}
