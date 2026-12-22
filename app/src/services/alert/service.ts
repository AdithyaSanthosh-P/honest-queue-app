/**
 * The proactive rush alert (wave 2, A).
 *
 * When a request on a desk is new, or its due date or priority changes, the issue trigger queues one
 * job (one at a time per request). The job works out, with the same comparison the request panel
 * uses, what taking that request now would do to everyone else, and posts ONE internal note on it.
 *
 * - The note's marker is a fingerprint of everything the answer depends on (the desk's revision and
 *   Jira inputs, the request's due date, priority and steps). `addInternalNote` looks for its own
 *   note with that marker before posting and again after a failure, and jobs for one request run one
 *   at a time, so a retry, a duplicate job or a race never posts twice. A new input is a new note.
 * - A request with no sizes yet waits: nothing is guessed. Its alert comes with a later change.
 * - The note is seen by every agent of the rush's space. Another request is named only when it is in
 *   that same space and has no issue security level; otherwise it is "a request in another space" or
 *   "a restricted request" (its dates still show, under that label). A desk's queue search can span
 *   spaces, so this matters (coord's review of A, 1).
 * - Only rushes in a service space: elsewhere "internal" means nothing (review, 2).
 * - At most one note per request per 30 minutes; a change inside the window is pushed again for
 *   later, so the next note shows the latest state (review, 3).
 * - Only rate limits, server errors and network failures are retried; Jira refusing (400, 403, 404)
 *   is logged and dropped (review, 4).
 * - Nothing is decided: the note says only a desk lead can decide, in the request's panel.
 */
import { createHash } from 'node:crypto';
import { formatDay } from '../../../shared/dates';
import { fairestHeadline } from '../../../shared/wording';
import type { Impact, Placement, RequestId } from '../../../shared/scheduler';
import { addInternalNote, findNoteWithMarker, myself, searchJql } from '../../jira/adapters';
import { path, type JiraClient } from '../../jira/client';
import type { DeskState } from '../desk/model';
import { advancedTo, planDay, todayIn } from '../desk/model';
import { loadDesk, type DeskTables } from '../desk/store';
import { buildComparison, fingerprintOf, type Built, type BuildError } from '../offers/service';
import { activeDeskOfIssue, isDetachedDesk } from '../desk/membership';
import { changedWords, rushSignal, type IssueEventLike, type RushChange } from './rules';

/** The queue job. */
export interface AlertJob extends Record<string, unknown> {
  kind: 'rush-alert';
  deskId: string;
  issueId: string;
  changed: RushChange[];
}

/** Jobs for one request run one at a time, so two alerts for it never overlap. */
export const alertConcurrencyKey = (issueId: string): string => `hq-alert-${issueId}`;

export interface AlertDeps {
  tables: DeskTables;
  jira: JiraClient;
  now(): string;
  /** Puts a job on the app's queue under the given concurrency key (limit 1), now or after a delay. */
  enqueue(job: AlertJob, concurrencyKey: string, delaySeconds?: number): Promise<void>;
}

export type AlertOutcome = 'posted' | 'already-posted' | 'waiting' | 'not-on-desk' | 'skipped' | 'cooling-down';

/** One note per request per this many minutes (review of A, 3). */
export const COOLDOWN_MINUTES = 30;
/** Forge's longest queue delay (async events API, "Push API"). */
const MAX_DELAY_SECONDS = 900;
/** Jira errors worth trying again; anything else is a refusal that won't change (review of A, 4). */
const RETRYABLE = new Set(['rate-limited', 'failed', 'conflict']);

const MARKER_PREFIX = 'honest-queue-alert';

/** Requests named per offer; the rest are counted. */
const MAX_NAMED = 5;

const PLACEMENTS: readonly Placement[] = [{ kind: 'top' }, { kind: 'no-new-missed-promises' }, { kind: 'fairest' }, { kind: 'defer' }];

/**
 * What taking a request now would do, shared by the alert and the Automation action: the request is
 * taken out of its place if it has one, gets Jira's due date (unless a lead set the promise by hand),
 * and is offered at the top, at the highest place where nobody newly misses a promise, at the fairest
 * place (F), and not now.
 * Pure: the desk passed in is not changed.
 *
 * The whole desk, the request still in its place, is moved to the plan's day first, and only then is
 * the request taken out (Astra's third review, 3.1): work done before today happened on the queue as
 * it was, so the request keeps the days already done on it and the next in line never gets them.
 */
export function weighTakenNow(state: DeskState, requestId: RequestId, jiraDue: string | null | undefined, now: string): { trial: DeskState; built: Built | BuildError } {
  const day = planDay(state, todayIn(state.clock.timeZone, now));
  let advanced = state;
  try {
    advanced = advancedTo(state, day).state;
  } catch {
    // A plan that can't be worked out is weighed as it stands; `buildComparison` says what it can.
  }
  const trial: DeskState = JSON.parse(JSON.stringify(advanced));
  const rush = trial.requests.find((candidate) => candidate.id === requestId);
  if (rush !== undefined) {
    if (jiraDue !== undefined && rush.promiseSource !== 'manual') rush.promisedDate = jiraDue as DeskState['requests'][number]['promisedDate'];
    if (rush.state === 'open') {
      trial.order = trial.order.filter((id) => id !== requestId);
      rush.state = 'unplaced';
    }
  }
  return { trial, built: buildComparison(trial, requestId, PLACEMENTS, [], day) };
}

/** The live desk a request is on, if any (never one Remove sample data detached). */
async function liveDeskOf(tables: DeskTables, issueId: string): Promise<string | null> {
  // The one desk that holds it open; two at once is ambiguous (Astra's third review, 3.5).
  return activeDeskOfIssue(tables, issueId);
}

/** From the issue trigger: queues an alert for a rush signal on a live desk. Answers whether it did. */
export async function queueAlert(deps: AlertDeps, event: IssueEventLike): Promise<boolean> {
  const signal = rushSignal(event);
  if (signal === null) return false;
  const deskId = await liveDeskOf(deps.tables, signal.issueId);
  if (deskId === null) return false;
  await deps.enqueue({ kind: 'rush-alert', deskId, issueId: signal.issueId, changed: signal.changed }, alertConcurrencyKey(signal.issueId));
  return true;
}

interface Fresh {
  duedate: string | null;
  priority: string | null;
  projectId: string | null;
  projectType: string | null;
}

/**
 * The request's due date, priority and space as Jira holds them now, read as the app. `gone` when
 * Jira says it isn't there; `refused` for any other refusal. Throws for a failure worth retrying.
 */
export async function freshFields(jira: JiraClient, issueId: string): Promise<Fresh | 'gone' | 'refused'> {
  const read = await jira.call<unknown>('app', 'GET', path`/rest/api/3/issue/${issueId}?${new URLSearchParams({ fields: 'duedate,priority,project' })}`);
  if (!read.ok) {
    if (RETRYABLE.has(read.error.kind)) throw new Error(`Jira could not be read (${read.error.kind}).`);
    return read.error.kind === 'not-found' ? 'gone' : 'refused';
  }
  const fields = (typeof read.data === 'object' && read.data !== null ? (read.data as { fields?: Record<string, unknown> }).fields : undefined) ?? {};
  const due = typeof fields.duedate === 'string' && /^\d{4}-\d{2}-\d{2}/.test(fields.duedate) ? fields.duedate.slice(0, 10) : null;
  const priority = typeof fields.priority === 'object' && fields.priority !== null ? (fields.priority as { name?: unknown }).name : null;
  const project = typeof fields.project === 'object' && fields.project !== null ? (fields.project as { id?: unknown; projectTypeKey?: unknown }) : {};
  return {
    duedate: due,
    priority: typeof priority === 'string' ? priority : null,
    projectId: typeof project.id === 'string' || typeof project.id === 'number' ? String(project.id) : null,
    projectType: typeof project.projectTypeKey === 'string' ? project.projectTypeKey : null,
  };
}

type Visibility = 'named' | 'other-space' | 'restricted';

/**
 * How each moved request may appear in a note on the rush: named only when it is in the rush's own
 * space and has no security level. If Jira can't say, it is restricted.
 */
async function visibilityOf(jira: JiraClient, ids: readonly string[], rushProjectId: string): Promise<Map<string, Visibility>> {
  const seen = new Map<string, Visibility>(ids.map((id) => [id, 'restricted']));
  if (ids.length === 0) return seen;
  const found = await searchJql(jira, 'app', { jql: `id in (${ids.join(',')})`, fields: ['security', 'project'], maxResults: 100 });
  if (!found.ok) return seen;
  for (const issue of found.data.issues) {
    if (!seen.has(issue.id)) continue;
    const security = issue.fields.security;
    const project = issue.fields.project as { id?: unknown } | null | undefined;
    const projectId = project && (typeof project.id === 'string' || typeof project.id === 'number') ? String(project.id) : null;
    if (security !== null && security !== undefined) seen.set(issue.id, 'restricted');
    else if (projectId !== rushProjectId) seen.set(issue.id, 'other-space');
    else seen.set(issue.id, 'named');
  }
  return seen;
}

/** When the app last posted an alert note on this request, if within the cooldown; `null` otherwise. */
async function lastAlertWithin(jira: JiraClient, issueId: string, appAccountId: string, nowMs: number): Promise<number | null> {
  const params = new URLSearchParams({ startAt: '0', maxResults: '50', orderBy: '-created' });
  const read = await jira.call<unknown>('app', 'GET', path`/rest/api/3/issue/${issueId}/comment?${params}`);
  if (!read.ok) {
    if (RETRYABLE.has(read.error.kind)) throw new Error(`Jira could not be read (${read.error.kind}).`);
    return null;
  }
  const comments = typeof read.data === 'object' && read.data !== null && Array.isArray((read.data as { comments?: unknown }).comments) ? (read.data as { comments: unknown[] }).comments : [];
  let latest: number | null = null;
  for (const raw of comments) {
    const comment = raw as { author?: { accountId?: unknown }; jsdPublic?: unknown; created?: unknown; body?: unknown };
    if (comment.author?.accountId !== appAccountId || comment.jsdPublic !== false || typeof comment.created !== 'string') continue;
    if (!JSON.stringify(comment.body ?? '').includes(`${MARKER_PREFIX}:`)) continue;
    const at = Date.parse(comment.created);
    if (Number.isFinite(at) && nowMs - at < COOLDOWN_MINUTES * 60_000) latest = latest === null ? at : Math.max(latest, at);
  }
  return latest;
}

/**
 * What happens to one moved request's promise, from the resulting status (final review): a request
 * already past its promise isn't "still on time", and one with no promise isn't either. A change
 * that is not a later finish (earlier, the same day, a date gained or lost) is worded as what it
 * is, never as "later" (Astra's second review, 4). "On time" only for a sure date (its follow-up).
 */
export function alertImpactWords(
  impact: Pick<Impact, 'newlyLate' | 'promisedDate' | 'lateBefore' | 'lateAfter' | 'finishBefore' | 'finishAfter' | 'statusBefore' | 'statusAfter'>,
): string {
  if (impact.newlyLate) return 'would newly miss its promise';
  if (impact.finishAfter === null) return impact.finishBefore === null ? 'would still have no date' : 'would have no date yet';
  // "On time" only for a sure date: an unsure one is not late yet, but could still change (follow-up review).
  const sure = impact.statusAfter === 'firm';
  const promise = (lead: string, unsure: string) => {
    if (impact.promisedDate === null) return `${lead} (it has no promised date)`;
    if (impact.lateAfter === true) return impact.lateBefore === true ? `${lead}, still past its promise` : `${lead}, after its promise`;
    if (impact.lateAfter !== false) return lead;
    return sure ? `${lead}, on time` : `${lead}, ${unsure}`;
  };
  if (impact.finishBefore === null) return promise('would get a date', 'one that could still change');
  if (impact.finishAfter < impact.finishBefore) return promise('would finish earlier', 'on a date that could still change');
  if (impact.finishAfter === impact.finishBefore) {
    if (impact.statusAfter !== 'firm' && impact.statusBefore === 'firm') return 'would keep its date, but that date could change';
    if (impact.statusAfter === 'firm' && impact.statusBefore !== 'firm') return 'would keep its date, now a sure one';
    return 'would keep its date';
  }
  if (impact.promisedDate === null) return 'would finish later (it has no promised date)';
  if (impact.lateAfter === true) return impact.lateBefore === true ? 'is already past its promise and would finish even later' : 'would finish later, after its promise';
  if (impact.lateAfter === false) return sure ? 'would finish later, still on time' : 'would finish later, on a date that could still change';
  return 'would finish later, with no sure date';
}

/** The note, in plain words. */
export function alertLines(input: {
  changed: readonly RushChange[];
  comparison: NonNullable<Extract<ReturnType<typeof buildComparison>, { kind: 'built' }>>['comparison'];
  nameOf: (id: RequestId) => string;
}): string[] {
  const { comparison, nameOf } = input;
  const what = changedWords(input.changed);
  const lines: string[] = [
    what === '' ? 'Honest Queue: this request is new on the desk.' : `Honest Queue: this request's ${what} changed.`,
    'If it were taken now:',
  ];
  for (const offer of comparison.offers) {
    if (offer.outcome === 'deferred') {
      lines.push('- Not now: nobody moves.');
      continue;
    }
    if (offer.outcome !== 'placed' || offer.rush === null) {
      if (offer.placement.kind === 'no-new-missed-promises') lines.push('- There is no place where nobody newly misses a promise.');
      continue;
    }
    // The fairest place (F): its headline names nobody, so it is safe whoever reads the note.
    if (offer.placement.kind === 'fairest') {
      if (offer.position === null) continue;
      const headline = fairestHeadline(offer.position, offer.newlyLate.length, offer.fairest?.dependsOn.length ?? 0, offer.searched);
      lines.push(`- ${headline} It would finish ${offer.rush.finish === null ? 'with no date yet' : formatDay(offer.rush.finish)}.`);
      continue;
    }
    const top = comparison.offers.find((candidate) => candidate.placement.kind === 'top');
    if (offer.placement.kind === 'no-new-missed-promises' && top?.outcome === 'placed' && top.position === offer.position) {
      lines.push('- The top is also the highest place where nobody newly misses a promise.');
      continue;
    }
    const where = offer.placement.kind === 'top' ? 'At the top of the queue' : `At place ${(offer.position ?? 0) + 1}, the highest where nobody newly misses a promise`;
    const finish = offer.rush.finish === null ? 'no date yet' : formatDay(offer.rush.finish);
    const late = offer.rush.late === true ? ', after its promised date' : '';
    lines.push(`- ${where}: it would finish ${finish}${late}.`);
    if (offer.impacts.length === 0) lines.push('  Nobody else moves.');
    // Those who newly miss a promise first, then those who finish later but on time; at most five named.
    const ordered = [...offer.impacts].sort((a, b) => Number(b.newlyLate) - Number(a.newlyLate));
    for (const impact of ordered.slice(0, MAX_NAMED)) {
      const before = impact.finishBefore ? formatDay(impact.finishBefore) : 'no date';
      const after = impact.finishAfter ? formatDay(impact.finishAfter) : 'no date';
      const promised = impact.promisedDate ? `, promised ${formatDay(impact.promisedDate)}` : '';
      const how = alertImpactWords(impact);
      lines.push(`  ${nameOf(impact.request)} ${how}: ${before} to ${after}${promised}.`);
    }
    if (ordered.length > MAX_NAMED) lines.push(`  And ${ordered.length - MAX_NAMED} more would move.`);
  }
  lines.push('Only a desk lead can decide, in the request\'s Honest Queue panel. Dates come from fixed rules and the desk\'s recorded inputs.');
  return lines;
}

/** Runs one alert job. Throws only when Jira or storage fails, so the queue tries again. */
export async function runAlert(deps: AlertDeps, job: AlertJob): Promise<AlertOutcome> {
  const deskRow = (await deps.tables.desks.find({ desk_id: job.deskId }, { limit: 1 }))[0];
  if (deskRow === undefined || isDetachedDesk(deskRow)) return 'not-on-desk';
  const loaded = await loadDesk(deps.tables, { deskId: job.deskId });
  if (loaded.kind === 'none') return 'not-on-desk';
  const request = loaded.state.requests.find((candidate) => candidate.id === job.issueId && candidate.state !== 'done');
  if (request === undefined) return 'not-on-desk';

  // Jira's values now: the event may be minutes old, and the desk reads Jira only when a lead looks.
  const fresh = await freshFields(deps.jira, job.issueId);
  if (fresh === 'gone') return 'not-on-desk';
  if (fresh === 'refused' || fresh.projectId === null) return 'skipped';
  // Moved to another space since this desk last read Jira: not this desk's request any more, so this
  // desk never works out or posts an alert about it (Astra's third review, 3.5).
  if (fresh.projectId !== deskRow.project_id) return 'not-on-desk';
  if (fresh.projectType !== 'service_desk') {
    console.log('[alert] skipped: the request is not in a service space');
    return 'skipped';
  }
  const { trial, built } = weighTakenNow(loaded.state, job.issueId, fresh.duedate, deps.now());
  const rush = trial.requests.find((candidate) => candidate.id === job.issueId)!;
  if (built.kind === 'incomplete') return 'waiting';
  if (built.kind !== 'built') return 'not-on-desk';

  // What the note would say, not the desk's revision: an edit that leaves this request's offers alone
  // is not a new input (review of A, 3).
  const offersDigest = built.comparison.offers.map((offer) => [
    offer.placement.kind,
    offer.outcome,
    offer.position,
    offer.rush?.finish ?? null,
    offer.impacts.map((impact) => [impact.request, impact.finishBefore, impact.finishAfter, impact.newlyLate]),
  ]);
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ due: rush.promisedDate, priority: fresh.priority, steps: rush.steps, offers: offersDigest, jira: fingerprintOf(trial, job.issueId) }))
    .digest('hex')
    .slice(0, 16);
  const marker = `${MARKER_PREFIX}:${fingerprint}`;

  // The app's own account: its notes are the only ones the marker and the cooldown count.
  const me = await myself(deps.jira, 'app');
  if (!me.ok) {
    if (RETRYABLE.has(me.error.kind)) throw new Error(`Jira could not be read (${me.error.kind}).`);
    return 'skipped';
  }
  const appAccountId = me.data.accountId;
  const existing = await findNoteWithMarker(deps.jira, job.issueId, marker, appAccountId);
  if (!existing.ok) {
    if (RETRYABLE.has(existing.error.kind)) throw new Error(`Jira could not be read (${existing.error.kind}).`);
    return 'skipped';
  }
  if (existing.data !== null) return 'already-posted';
  const nowMs = Date.parse(deps.now());
  const last = await lastAlertWithin(deps.jira, job.issueId, appAccountId, nowMs);
  if (last !== null) {
    // Inside the cooldown: try again once it ends (in steps of at most 15 minutes), with the latest state.
    const waitSeconds = Math.ceil((last + COOLDOWN_MINUTES * 60_000 - nowMs) / 1000) + 5;
    await deps.enqueue(job, alertConcurrencyKey(job.issueId), Math.min(MAX_DELAY_SECONDS, Math.max(1, waitSeconds)));
    return 'cooling-down';
  }

  const moved = [...new Set(built.comparison.offers.flatMap((offer) => offer.impacts.map((impact) => impact.request)))];
  const visibility = await visibilityOf(deps.jira, moved, fresh.projectId);
  const nameOf = (id: RequestId): string => {
    const seen = visibility.get(id) ?? 'restricted';
    if (seen === 'restricted') return 'a restricted request';
    if (seen === 'other-space') return 'a request in another space';
    const other = loaded.state.requests.find((candidate) => candidate.id === id);
    return other === undefined ? 'another request' : `${other.key} ${other.title}`;
  };

  const lines = [...alertLines({ changed: job.changed, comparison: built.comparison, nameOf }), '', `Honest Queue alert ${marker}`];
  // To the issue ID: a key goes stale when a request moves space (review of A, nit).
  const posted = await addInternalNote(deps.jira, job.issueId, marker, lines, { appAccountId });
  if (!posted.ok) {
    if (RETRYABLE.has(posted.error.kind)) throw new Error(`The rush alert could not be posted (${posted.error.kind}).`);
    console.warn('[alert] Jira refused the note; not retried:', posted.error.kind);
    return 'skipped';
  }
  return posted.data.created ? 'posted' : 'already-posted';
}

/** The alert's dependencies on the real store, Jira and queue, built on first use. */
export async function liveAlertDeps(): Promise<AlertDeps> {
  const [{ forgeTransport, jiraClient }, { forgeRunner }, { sqlTables }, { MIRROR_QUEUE_KEY }] = await Promise.all([
    import('../../jira/client'),
    import('../../store/sql'),
    import('../../store/tables'),
    import('../decisions/queue'),
  ]);
  return {
    tables: sqlTables(await forgeRunner()),
    jira: jiraClient(await forgeTransport()),
    now: () => new Date().toISOString(),
    // The app's one queue (hq-mirror); the consumer tells jobs apart by `kind`.
    enqueue: async (job, concurrencyKey, delaySeconds) => {
      const { Queue } = await import('@forge/events');
      await new Queue({ key: MIRROR_QUEUE_KEY }).push({
        body: job,
        ...(delaySeconds === undefined ? {} : { delayInSeconds: delaySeconds }),
        concurrency: { key: concurrencyKey, limit: 1 },
      });
    },
  };
}
