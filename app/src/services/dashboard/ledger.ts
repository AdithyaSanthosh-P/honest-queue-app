/**
 * The promise ledger (wave 2, D): each request's first promise on a desk and the day it was
 * resolved, recorded by the issue trigger as they happen, so the promise dashboard's record is
 * real history rather than a guess from today's dates.
 *
 * - The first promise is the promised date the desk had when the request first changed: the due
 *   date a change replaced, or, when a request is resolved with no change seen, the promise the
 *   desk holds for it. A later due date change never replaces it, so moving a date doesn't turn a
 *   miss into a keep. A promise the lead set by hand is not replaced by Jira's due date at all.
 * - The resolved day is Jira's resolution time, as a date in the desk's time zone; on a desk with
 *   a frozen clock (the sample desk) it is the desk's own day. Reopening clears it.
 * - Requests on no desk, or only on a removed sample desk, are left alone.
 * - Only rate limits, server errors and network failures are thrown for a retry; Jira refusing
 *   the read is logged and dropped.
 */
import type { IsoDate } from '../../../shared/dates';
import type { Row } from '../../../shared/schema';
import { path, type JiraClient } from '../../jira/client';
import type { Tables } from '../../store/tables';
import { todayIn } from '../desk/model';
import { isDetachedDesk } from '../sample/service';
import { notePromise } from './first-promise';

export interface LedgerSignal {
  issueId: string;
  /** A new request: if it is already on a desk, its promise there is its first (review of D, MUST 1). */
  created?: true;
  /** The due date change, old and new, or `null` when the due date didn't change. */
  due: { from: IsoDate | null; to: IsoDate | null } | null;
  resolution: 'resolved' | 'reopened' | null;
}

interface ChangeItem {
  field?: unknown;
  fieldId?: unknown;
  from?: unknown;
  to?: unknown;
}

const dateOf = (value: unknown): IsoDate | null => (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value) ? (value.slice(0, 10) as IsoDate) : null);
const isField = (item: ChangeItem, name: string): boolean =>
  [item.field, item.fieldId].some((value) => typeof value === 'string' && value.toLowerCase() === name);

/** What an issue event changes for the ledger, or `null` when nothing. Pure. */
export function ledgerSignal(event: { eventType?: unknown; issue?: { id?: unknown } | null; changelog?: { items?: unknown } | null } | null | undefined): LedgerSignal | null {
  const issueId = typeof event?.issue?.id === 'string' && event.issue.id !== '' ? event.issue.id : null;
  if (issueId === null) return null;
  if (event?.eventType === 'avi:jira:created:issue') return { issueId, created: true, due: null, resolution: null };
  if (event?.eventType !== 'avi:jira:updated:issue') return null;
  const items = Array.isArray(event.changelog?.items) ? (event.changelog.items as ChangeItem[]) : [];
  const dueItem = items.find((item) => isField(item, 'duedate'));
  const resolutionItem = items.find((item) => isField(item, 'resolution'));
  const due = dueItem === undefined ? null : { from: dateOf(dueItem.from), to: dateOf(dueItem.to) };
  const resolution = resolutionItem === undefined ? null : resolutionItem.to === null || resolutionItem.to === undefined || resolutionItem.to === '' ? 'reopened' : 'resolved';
  return due === null && resolution === null ? null : { issueId, due, resolution };
}

export interface LedgerDeps {
  tables: Pick<Tables, 'desks' | 'requests' | 'promise_ledger'>;
  jira: JiraClient;
  now(): string;
}

export type LedgerOutcome = 'recorded' | 'unchanged' | 'not-on-desk' | 'skipped';

/** Jira errors worth trying again; anything else is a refusal that won't change. */
const RETRYABLE = new Set(['rate-limited', 'failed', 'conflict']);

/** When Jira says the request was resolved: its time, `null` when Jira gives none, or `refused`. Throws for a failure worth retrying. */
async function resolvedAt(jira: JiraClient, issueId: string): Promise<string | null | 'refused'> {
  const read = await jira.call<unknown>('app', 'GET', path`/rest/api/3/issue/${issueId}?${new URLSearchParams({ fields: 'resolutiondate' })}`);
  if (!read.ok) {
    if (RETRYABLE.has(read.error.kind)) throw new Error(`Jira could not be read (${read.error.kind}).`);
    return 'refused';
  }
  const fields = typeof read.data === 'object' && read.data !== null ? (read.data as { fields?: { resolutiondate?: unknown } }).fields : undefined;
  return typeof fields?.resolutiondate === 'string' && !Number.isNaN(Date.parse(fields.resolutiondate)) ? fields.resolutiondate : null;
}

/** The day a resolution at `at` (or now) falls on for this desk. */
function deskDayOf(desk: Row<'desks'>, at: string | null, now: string): IsoDate {
  if (desk.clock_mode === 'frozen' && desk.frozen_today !== null) return desk.frozen_today;
  return todayIn(desk.policy_json.timeZone, at ?? now);
}

/** From the issue trigger: records what the event changes in the ledger of every live desk the request is on (only those holding it open, when any does). */
export async function recordPromiseEvent(deps: LedgerDeps, event: Parameters<typeof ledgerSignal>[0]): Promise<LedgerOutcome> {
  const signal = ledgerSignal(event);
  if (signal === null) return 'unchanged';
  const onDesks: Array<{ desk: Row<'desks'>; request: Row<'requests'> }> = [];
  for (const request of await deps.tables.requests.find({ issue_id: signal.issueId }, { limit: 20 })) {
    const desk = (await deps.tables.desks.find({ desk_id: request.desk_id }, { limit: 1 }))[0];
    if (desk !== undefined && !isDetachedDesk(desk)) onDesks.push({ desk, request });
  }
  // A request that moved projects keeps a done row on its old desk (Astra's third review, 3.5). Once a
  // desk holds it open, the old desk's record of when it resolved the request is that desk's history:
  // a reopening or a later resolution belongs to the desks that hold it open, not to the old one.
  if (onDesks.some(({ request }) => request.state !== 'done')) {
    for (let index = onDesks.length - 1; index >= 0; index -= 1) if (onDesks[index].request.state === 'done') onDesks.splice(index, 1);
  }
  if (onDesks.length === 0) return 'not-on-desk';

  // Read Jira once, before anything is written, so a refusal or a retry leaves the ledger as it was.
  let at: string | null = null;
  if (signal.resolution === 'resolved') {
    const read = await resolvedAt(deps.jira, signal.issueId);
    if (read === 'refused') {
      console.warn('[ledger] Jira refused the read of a resolved request; nothing recorded');
      return 'skipped';
    }
    at = read;
  }

  let outcome: LedgerOutcome = 'unchanged';
  const now = deps.now();
  for (const { desk, request } of onDesks) {
    const key = { desk_id: desk.desk_id, issue_id: signal.issueId };
    const byHand = request.promise_source === 'manual';
    // The first promise, if none is recorded: the desk's promise for a new request; for a due date
    // change, the date it replaced, or the new one if it had none (a hand-set promise is left alone).
    if (signal.created === true && (await notePromise(deps.tables, desk.desk_id, signal.issueId, request.promised_date, now))) outcome = 'recorded';
    if (signal.due !== null && !byHand) {
      const wrote = (await notePromise(deps.tables, desk.desk_id, signal.issueId, signal.due.from, now)) || (await notePromise(deps.tables, desk.desk_id, signal.issueId, signal.due.to, now));
      if (wrote) outcome = 'recorded';
    }
    const known = (await deps.tables.promise_ledger.find(key, { limit: 1 }))[0];
    const resolvedOn = signal.resolution === 'resolved' ? deskDayOf(desk, at, now) : signal.resolution === 'reopened' ? null : undefined;
    if (resolvedOn === undefined) continue;
    if (known === undefined) {
      const inserted = await deps.tables.promise_ledger.insert({ ...key, first_promised: request.promised_date, resolved_on: resolvedOn, updated_at: now });
      if (!inserted.ok) {
        // Another event wrote the row first: keep its first promise, set the resolution.
        await deps.tables.promise_ledger.update(key, { resolved_on: resolvedOn, updated_at: now });
      }
      outcome = 'recorded';
      continue;
    }
    if (known.resolved_on !== resolvedOn) {
      await deps.tables.promise_ledger.update(key, { resolved_on: resolvedOn, updated_at: now });
      outcome = 'recorded';
    }
  }
  return outcome;
}
