/**
 * Reading the desk's requests from Jira (plan T-204, used again by compare and accept in T-205):
 * the queue filter's issues, turned into one `sync` change (what left, came back, arrived or
 * changed), and saved as one revision when there is anything to save.
 *
 * Who is on the desk is shared by everyone, so it is never decided by one person's view of Jira
 * (final review, section 4 #3): the desk is read as the app, every page, and a request missing from
 * that read leaves only once Jira, asked about that one request, confirms it was resolved, deleted
 * or moved to another space, or, still open here, the desk's own filter asked about it no longer
 * matches it. Anything less certain (a search that lags, a read that fails) keeps
 * the request where it is. What each caller may see of it is decided later, per caller. Only
 * requests in the desk's own space are ever searched for or read onto it, whatever the filter says.
 */
import { err, type AppError, type Err } from '../../../shared';
import type { IsoDate } from '../../../shared/dates';
import { MAX_REQUESTS_PER_DESK } from '../../../shared/desk';
import type { Row } from '../../../shared/schema';
import type { RequestId } from '../../../shared/scheduler';
import { jqlString, MAX_RECONCILE_ISSUES, reconcilable, searchAll, type FoundIssue } from '../../jira/adapters';
import { path, toAppError, type JiraClient } from '../../jira/client';
import { SchedulerError } from '../../scheduler';
import { applyChange, orderAfter, type ArrivedRequest, type ChangedRequest, type DeskChange } from './changes';
import { advanceOf, planDay, todayIn, type DeskState } from './model';
import { appendRevision, loadDesk, type DeskTables } from './store';

/**
 * Fields asked of Jira when reading the desk's requests (T-004: the queue call lacks them). The
 * space (`project`) is asked for so every request can be checked against the desk's own space.
 */
export const SYNC_FIELDS = ['summary', 'duedate', 'project'];

/**
 * The requests of a search that are in the desk's own space (second final review, 5.1 #1). The
 * desk's search runs as the app with a filter a lead can edit, so a filter written too broadly
 * could return requests from spaces this desk has nothing to do with. Only a request Jira says is
 * in `projectId` can join the desk; one with no space in the answer is left out too.
 */
export function inDeskSpace(issues: readonly FoundIssue[], projectId: string): FoundIssue[] {
  return issues.filter((issue) => {
    const project = issue.fields.project as { id?: unknown } | null | undefined;
    const id = project !== null && typeof project === 'object' ? project.id : undefined;
    return (typeof id === 'string' || typeof id === 'number') && String(id) === projectId;
  });
}

export const TOO_LARGE_WORDS = `This desk has more than ${MAX_REQUESTS_PER_DESK} requests, so it can't be planned in one go.`;
export const NO_DESK_WORDS = "This space doesn't have a desk yet. Set one up from Get started.";

/** The most missing requests asked about one by one in a single read; the rest wait for the next read. */
export const MAX_DEPARTURE_CHECKS = 25;

/**
 * What Jira's answer changes on the desk, or `null` when nothing. Requests no longer matched have
 * left, but only those in `departed` (confirmed gone); resolved ones that match again came back
 * (at the bottom); new ones arrive without a place; a changed title or Jira due date is read again,
 * but a promised date the lead set stays.
 */
export function syncChangeOf(state: DeskState, issues: readonly FoundIssue[], departed: ReadonlySet<RequestId>, moved: ReadonlySet<RequestId> = new Set()): DeskChange | null {
  const inJira = new Map(issues.map((issue) => [issue.id, issue]));
  // Now in another space: taken off this desk, so the desk of the space it is in holds its only row.
  const movedOff = state.requests.filter((request) => !inJira.has(request.id) && moved.has(request.id)).map((request) => request.id);
  const left = state.requests.filter((request) => request.state !== 'done' && !inJira.has(request.id) && departed.has(request.id) && !moved.has(request.id)).map((request) => request.id);
  const reopened = state.requests.filter((request) => request.state === 'done' && inJira.has(request.id)).map((request) => request.id);
  const arrived: ArrivedRequest[] = [];
  const changed: ChangedRequest[] = [];
  for (const issue of issues) {
    const title = typeof issue.fields.summary === 'string' ? issue.fields.summary : issue.key;
    const due = typeof issue.fields.duedate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(issue.fields.duedate) ? (issue.fields.duedate as IsoDate) : null;
    const known = state.requests.find((request) => request.id === issue.id);
    if (known === undefined) arrived.push({ id: issue.id, key: issue.key, title, promisedDate: due });
    else if (known.title !== title || (known.promiseSource !== 'manual' && known.promisedDate !== due)) {
      changed.push({ id: issue.id, title, promisedDate: known.promiseSource === 'manual' ? known.promisedDate : due });
    }
  }
  if (left.length + reopened.length + arrived.length + changed.length + movedOff.length === 0) return null;
  return { kind: 'sync', left, reopened, arrived, changed, ...(movedOff.length === 0 ? {} : { moved: movedOff }) };
}

export type SyncError = Err<AppError<'NO_PERMISSION' | 'NOT_FOUND' | 'INVALID_INPUT' | 'FAILED' | 'TOO_LARGE' | 'NOT_CONFIGURED'>>;

/** What Jira, asked as the app about one request missing from the desk's search, says of it. */
export type MissingVerdict = 'gone' | 'moved' | 'open-here' | 'unsure';

/**
 * One request missing from the desk's search, asked of Jira as the app for that request alone:
 * `gone` when deleted (not found) or resolved; `moved` when Jira now places it in another space
 * (it is taken off this desk, not kept as done); `open-here` when it is still
 * open in this space (so only the desk's filter can say whether it left); `unsure` for anything
 * else, a failed read included: an uncertain answer never takes a request off the desk.
 *
 * Not found counts as deleted. Jira answers "not found" too for a request the app is kept out of
 * (a security level without the app's role), and from the app's side the two can't be told apart.
 * That is safe here because a request only joins a desk through the app's own search, so the app
 * could read every request on the desk when it arrived. A request later locked away from the app
 * leaves the desk, the same as one deleted.
 */
export async function missingVerdict(jira: JiraClient, projectId: string, requestId: RequestId): Promise<MissingVerdict> {
  const read = await jira.call<{ fields?: Record<string, unknown> }>('app', 'GET', path`/rest/api/3/issue/${requestId}?fields=project,resolution,status`);
  if (!read.ok) return read.error.kind === 'not-found' ? 'gone' : 'unsure';
  const fields = read.data?.fields;
  if (fields === undefined || fields === null || typeof fields !== 'object') return 'unsure';
  const project = (fields.project as { id?: unknown } | null | undefined)?.id;
  if (project !== undefined && project !== null && String(project) !== projectId) return 'moved';
  if (fields.resolution !== undefined && fields.resolution !== null) return 'gone';
  const category = (fields.status as { statusCategory?: { key?: unknown } } | null | undefined)?.statusCategory?.key;
  if (category === 'done') return 'gone';
  return project === undefined || project === null ? 'unsure' : 'open-here';
}

/**
 * Where the filter's sort order starts: the first "order by" outside a quoted phrase, or -1. A quoted
 * "order by" is part of the filter (Astra's third review, 5.1).
 */
function orderByAt(jql: string): number {
  let quote: string | null = null;
  for (let at = 0; at < jql.length; at += 1) {
    const char = jql[at];
    if (quote !== null) {
      if (char === '\\') at += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") quote = char;
    else if ((at === 0 || /\W/.test(jql[at - 1])) && /^order\s+by\b/i.test(jql.slice(at))) return at;
  }
  return -1;
}

/** The desk's filter without its sort order, so more can be added to it. */
export function filterOnly(jql: string): string {
  const at = orderByAt(jql);
  return (at < 0 ? jql : jql.slice(0, at)).trim();
}

/**
 * The desk's search: its own filter, kept to the desk's space in the search itself (W3-A follow-up
 * to the second final review, 5.1 #1), with the filter's sort order kept at the end. So a filter
 * written too broadly can't fill the 200-request limit with other spaces' requests, and their titles
 * are never read. `inDeskSpace` still checks every answer. A space is named by its ID, as JQL allows
 * (support.atlassian.com/jira-service-management-cloud/docs/jql-fields/, "Space": `space = 1234`;
 * `project` is the same field, as in the desk's default filter).
 */
export function deskSearchJql(queueJql: string, projectId: string): string {
  const filter = filterOnly(queueJql);
  const at = orderByAt(queueJql);
  const order = at < 0 ? undefined : queueJql.slice(at).trim();
  const space = `project = ${/^\d+$/.test(projectId) ? projectId : jqlString(projectId)}`;
  return [filter === '' ? space : `${space} AND (${filter})`, ...(order === undefined ? [] : [order])].join(' ');
}

/**
 * Of requests confirmed still open in this space, those the desk's own filter no longer matches
 * (a label, request type or the filter itself changed), asked of Jira as the app for those requests
 * alone. `null` when the check failed: then none of them leave.
 *
 * This check is itself a search, and Jira's search can lag behind a write (the sample writes labels
 * and dates, then reads at once). So it names the requests in `reconcileIssues`, which makes Jira
 * answer for them as they stand now (second final review, 5.1 #7). A request that can't be named
 * there (an ID that isn't a plain number) is never taken off on this check's word.
 */
async function leftTheFilter(jira: JiraClient, queueJql: string, ids: readonly RequestId[]): Promise<Set<RequestId> | null> {
  const sure = ids.filter((id) => reconcilable([id]).length === 1).slice(0, MAX_RECONCILE_ISSUES);
  if (sure.length === 0) return new Set();
  const filter = filterOnly(queueJql);
  const named = `id in (${sure.map(jqlString).join(',')})`;
  const found = await searchAll(jira, 'app', { jql: filter === '' ? named : `(${filter}) AND ${named}`, fields: ['summary'], maxIssues: sure.length, reconcileIssues: reconcilable(sure) });
  if (!found.ok) return null;
  const still = new Set(found.data.issues.map((issue) => issue.id));
  return new Set(sure.filter((id) => !still.has(id)));
}

/**
 * The requests a consequential action rests on (accept, Send, confirming a customer's date), to be
 * read as Jira holds them now (Astra's third review, 3.6): the request acted on first, then the
 * queue from the top, which is where any move happens. At most `MAX_RECONCILE_ISSUES`, the most a
 * search can name in `reconcileIssues`; on a longer queue the rest are read as search last saw them.
 */
export function actionRequests(state: DeskState, first: RequestId): RequestId[] {
  return [...new Set([first, ...state.order])].filter((id) => reconcilable([id]).length === 1).slice(0, MAX_RECONCILE_ISSUES);
}

/**
 * Reads Jira for the desk as it stands: the change it would make (not saved), or an error.
 *
 * `reconcile`: requests the search must answer for as Jira holds them now (their due dates and
 * titles included), not as its index last saw them. Jira's search doesn't promise to show a write
 * at once; naming issues in `reconcileIssues` does, for those issues only (Atlassian, "Search After
 * Write with Search And Reconcile": at most 50; same endpoint and scope as any search).
 */
export async function readJira(jira: JiraClient, state: DeskState, options: { reconcile?: readonly RequestId[] } = {}): Promise<{ ok: true; change: DeskChange | null } | SyncError> {
  const reconcileIssues = reconcilable(options.reconcile ?? []);
  // As the app, every page: membership is shared, so no single person's view of Jira decides it.
  const found = await searchAll(jira, 'app', {
    jql: deskSearchJql(state.queueJql, state.projectId),
    fields: SYNC_FIELDS,
    maxIssues: MAX_REQUESTS_PER_DESK,
    ...(reconcileIssues.length === 0 ? {} : { reconcileIssues }),
  });
  if (!found.ok) return toAppError(found.error);
  if (found.data.truncated) return err('TOO_LARGE', TOO_LARGE_WORDS);
  // Only this desk's own space: a request from elsewhere never joins, and one on the desk that Jira
  // now places elsewhere counts as missing, so Jira is asked about it below (and it leaves).
  const issues = inDeskSpace(found.data.issues, state.projectId);
  const seen = new Set(issues.map((issue) => issue.id));
  const missing = state.requests.filter((request) => request.state !== 'done' && !seen.has(request.id)).map((request) => request.id);
  const asked = missing.slice(0, MAX_DEPARTURE_CHECKS);
  // Each one asked about at the same time, so a read stays well inside its time.
  const verdicts = await Promise.all(asked.map(async (id) => ({ id, verdict: await missingVerdict(jira, state.projectId, id) })));
  const departed = new Set<RequestId>(verdicts.filter((entry) => entry.verdict === 'gone').map((entry) => entry.id));
  const moved = new Set<RequestId>(verdicts.filter((entry) => entry.verdict === 'moved').map((entry) => entry.id));
  // Still open here: the desk's own filter, asked about just these, says whether they left it.
  // One that it still matches was only missed by the search, and keeps its place.
  const openHere = verdicts.filter((entry) => entry.verdict === 'open-here').map((entry) => entry.id);
  const outOfFilter = await leftTheFilter(jira, state.queueJql, openHere);
  for (const id of outOfFilter ?? []) departed.add(id);
  return { ok: true, change: syncChangeOf(state, issues, departed, moved) };
}

/** The plan's day for a read made at `nowIso`: the frozen day of a sample desk, else today in the desk's zone. */
export function syncDayOf(state: DeskState, nowIso: string): IsoDate {
  return planDay(state, todayIn(state.clock.timeZone, nowIso));
}

/**
 * What Jira's change does to the desk on `day`, with the plan first moved to that day (second final
 * review, 5.1 #6). Work before today happened on the queue as it was, so the old order is rolled
 * forward to today before anything leaves or arrives; otherwise a request that left today takes
 * yesterday's work with it, and the next one in line looks finished early. The move is carried in
 * the change itself (`advance`), so saving it saves the new anchor too, and replaying it gives the
 * same desk. A desk whose plan can't be worked out keeps its anchor, as before.
 */
export function onSyncDay(state: DeskState, change: DeskChange, day: IsoDate): DeskChange {
  if (change.advance !== undefined) return change;
  try {
    const advance = advanceOf(state, day);
    return advance === null ? change : { ...change, advance };
  } catch (thrown) {
    if (thrown instanceof SchedulerError) return change;
    throw thrown;
  }
}

/**
 * The desk as Jira stands now, in memory only (the read-only comparison and the customer message):
 * the plan moved to `day`, then Jira's change applied, exactly as a saved read would do it. Same
 * revision number: this copy is never saved.
 */
export function withJiraNow(state: DeskState, change: DeskChange | null, day: IsoDate): DeskState {
  if (change === null) return state;
  return applyChange(state, onSyncDay(state, change, day), state.revision, orderAfter(state, change));
}

export type Synced = { ok: true; state: DeskState; desk: Row<'desks'> } | SyncError;

/**
 * Reads Jira, saves what changed as one revision (trying again if the desk moved meanwhile), and
 * answers the desk after it. `reconcileFor`: the request a consequential action is about; it and the
 * top of the queue are read as Jira holds them now (`actionRequests`). `reconcile`: requests named
 * outright (the sample's own, which the app made and knows).
 */
export async function syncAndLoad(
  tables: DeskTables,
  jira: JiraClient,
  deskId: string,
  actor: string,
  now: () => string,
  options: { reconcileFor?: RequestId; reconcile?: readonly RequestId[] } = {},
): Promise<Synced> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const loaded = await loadDesk(tables, { deskId });
    if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK_WORDS);
    const named = [...(options.reconcileFor === undefined ? [] : actionRequests(loaded.state, options.reconcileFor)), ...(options.reconcile ?? [])];
    const read = await readJira(jira, loaded.state, named.length === 0 ? {} : { reconcile: [...new Set(named)] });
    if (!read.ok) return read;
    const syncedAt = now();
    if (read.change === null) {
      await tables.desks.update({ desk_id: deskId }, { needs_sync: false, last_synced_at: syncedAt });
      return { ok: true, state: loaded.state, desk: { ...loaded.desk, needs_sync: false, last_synced_at: syncedAt } };
    }
    // The plan moves to today first, and that move is saved with the change (second final review, 5.1 #6).
    const change = onSyncDay(loaded.state, read.change, syncDayOf(loaded.state, syncedAt));
    const saved = await appendRevision(tables, {
      deskId,
      revision: loaded.state.revision + 1,
      change,
      order: orderAfter(loaded.state, change),
      anchorDate: change.advance?.anchorDate ?? loaded.state.anchorDate,
      actor,
      now: syncedAt,
    });
    if (saved.kind === 'too-large') return err('FAILED', 'This change is too big to save.');
    if (saved.kind === 'stale') continue; // the desk moved on while Jira was read: read again
    await tables.desks.update({ desk_id: deskId }, { needs_sync: false, last_synced_at: syncedAt });
    const after = await loadDesk(tables, { deskId });
    if (after.kind === 'none') return err('NOT_CONFIGURED', NO_DESK_WORDS);
    return { ok: true, state: after.state, desk: after.desk };
  }
  return err('FAILED', 'The desk kept changing while Jira was read. Try again.');
}
