/**
 * The mirror (plan T-206, T-005 rule 4): after a decision is saved, write it onto each affected Jira
 * request as one issue property and one internal note, off the accept path.
 *
 *  - One job per decision revision: `{ deskId, revision }`. Jobs for one desk are delivered one at a
 *    time (the queue's per-key concurrency of 1), so two writes to one request never overlap.
 *  - Each request is handled on its own and its outcome recorded in `mirror_status`, the property
 *    and the note separately, so a retry redoes only what is left.
 *  - The property is written only when Jira holds no newer decision for that request: a slow job
 *    from an older decision never overwrites a newer one (review L1-7).
 *  - The note carries the decision ID as a marker; before writing, and after any failure, the app
 *    looks for its own note with that marker, so a note is never written twice.
 *  - A job lost before it reached the queue is found by `recoverMirrors`, run daily.
 */
import { formatDay, type IsoDate } from '../../../shared/dates';
import { DECISION_PROPERTY_KEY, REASON_CATEGORY_LABELS, type DecisionProperty, type DecisionRecord, type MirrorState, type MirrorStatus } from '../../../shared/offers';
import type { MirrorWork, Row } from '../../../shared/schema';
import { addInternalNote, getIssueProperty, myself, setIssueProperty } from '../../jira/adapters';
import type { JiraClient, JiraError } from '../../jira/client';
import type { Tables } from '../../store/tables';
import { todayIn } from '../desk/model';
import { loadDesk, type DeskTables } from '../desk/store';

export type MirrorTables = DeskTables & Pick<Tables, 'mirror_status' | 'previews'>;

export interface MirrorDeps {
  tables: MirrorTables;
  jira: JiraClient;
  now(): string;
  /** Puts a job on the hq-mirror queue under the desk's lock. The daily recovery only ever does this. */
  enqueue: Enqueue;
}

/** The queue job: one decision's revision on one desk. */
export interface MirrorJobBody extends Record<string, unknown> {
  deskId: string;
  revision: number;
}

/** Puts a mirror job on the queue. Best effort: `recoverMirrors` finds any job that never arrived. */
export type Enqueue = (job: MirrorJobBody) => Promise<void>;

/** After this many tries a request's write is left as failed, with the reason, for a person to see. */
export const MAX_MIRROR_ATTEMPTS = 5;

/** How far back the daily recovery looks for decisions whose Jira writes are still owed. */
export const RECOVERY_DAYS = 14;

/** How many decision jobs one recovery run puts back on the queue. */
export const RECOVERY_JOBS_PER_RUN = 50;

/** How many desks one recovery run looks at; the run starts at a different desk each day. */
export const RECOVERY_DESKS_PER_RUN = 25;

/**
 * The most requests one job writes to. Each takes up to five Jira calls, so this stays well inside
 * the consumer's 900-second limit; the rest are written by the next delivery (security review, 5).
 */
export const MAX_REQUESTS_PER_JOB = 25;

const PROBLEM_WORDS: Record<JiraError['kind'], string> = {
  'bad-request': 'Jira refused the write.',
  unauthorized: "The app isn't allowed to write to this request.",
  forbidden: "The app isn't allowed to write to this request.",
  'not-found': 'The request is no longer in Jira, or the app can no longer see it.',
  conflict: 'Jira was busy with this request. It will be tried again.',
  'rate-limited': 'Jira asked the app to slow down. It will be tried again.',
  failed: "Jira couldn't be reached. It will be tried again.",
};

/** Failures worth trying again; the others are left as failed straight away. */
const TRY_AGAIN = new Set<JiraError['kind']>(['conflict', 'rate-limited', 'failed']);

export interface DeliveryOutcome {
  /** Requests whose property and note are both written (or were already). */
  done: number;
  /** Requests left as failed for good. */
  failed: number;
  /** Requests with something still to try: the caller should deliver the job again later. */
  pending: number;
}

/** The day of an instant in the desk's zone (T-209). */
const dayOf = (at: string, timeZone: string | undefined): string => formatDay(todayIn(timeZone, at));
const dayOrNone = (date: IsoDate | null): string => (date === null ? 'no date' : formatDay(date));

/** The property written on one request for one decision. Small on purpose: the record stays in the app. */
export function propertyFor(decision: DecisionRecord, revision: number, work: MirrorWork): DecisionProperty {
  // Only what the portal shows, plus the ID and the revision for ordering (security review, MUST 1).
  return {
    decisionId: decision.decisionId,
    deskRevision: revision,
    role: work.role,
    approvedAt: decision.approvedAt,
    reasonCategory: decision.reasonCategory,
  };
}

const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many);

/** ", a date that could still change" after a date the record kept as not firm; nothing otherwise. */
const couldChange = (status: string | undefined, date: string | null): string => (date !== null && status !== undefined && status !== 'firm' ? ', a date that could still change' : '');

/** The internal note, in plain words. Only agents see it; the decision ID is its marker. */
export function noteFor(decision: DecisionRecord, work: MirrorWork): string[] {
  const rush = decision.rush;
  const category = decision.reasonCategory ? REASON_CATEGORY_LABELS[decision.reasonCategory] : 'not given';
  const lines: string[] = [];
  // A sample desk's plan is pinned to one day: say so, so nobody reads its dates as real (final review 3.2).
  if (decision.clock?.mode === 'frozen') lines.push(`Sample desk: this plan is pinned to ${dayOrNone(decision.effectiveDate ?? null)}, so its dates are from that day.`);
  if (work.role === 'rush' && rush) {
    const position = decision.chosen?.position ?? null;
    const notNow = position === null;
    lines.push(
      notNow
        ? 'Honest Queue: a desk lead decided this rush request does not join the queue for now.'
        : `Honest Queue: a desk lead accepted this rush request at place ${(position ?? 0) + 1} in the queue.`,
    );
    // A date that could still change says so (Astra's second review, 5.3); records from before 22 Dec have no status.
    if (!notNow) lines.push(`Expected finish: ${dayOrNone(rush.earliestFinish)}${couldChange(rush.status, rush.earliestFinish)}. Promised: ${dayOrNone(rush.promisedDate)}.`);
    const moved = decision.impacts.length;
    const late = decision.impacts.filter((impact) => impact.newlyLate).length;
    if (moved === 0) lines.push('No other request moves.');
    else lines.push(`${moved} other ${plural(moved, 'request moves', 'requests move')}; ${late === 0 ? 'none of them newly misses its promised date' : `${late} of them newly ${plural(late, 'misses its', 'miss their')} promised date`}.`);
  } else {
    const impact = decision.impacts.find((candidate) => candidate.requestId === work.requestId);
    // Agents of this request may not be able to open the rush, so its key and title, and the lead's
    // written reason (which may quote it), stay out of this note (final review, section 4 #2).
    lines.push(
      rush
        ? 'Honest Queue: a desk lead approved taking a rush request ahead of this request.'
        : 'Honest Queue: a desk lead changed the order of the queue, and this request moved.',
    );
    if (impact) {
      lines.push(`Expected finish moves from ${dayOrNone(impact.finishBefore)} to ${dayOrNone(impact.finishAfter)}${couldChange(impact.statusAfter, impact.finishAfter)}. Promised: ${dayOrNone(impact.promisedDate)}.`);
      if (impact.newlyLate) lines.push('This request is now expected to miss its promised date.');
    }
  }
  const approved = `Approved by ${decision.approvedBy.displayName} on ${dayOf(decision.approvedAt, decision.clock?.timeZone)}.`;
  // The kind of reason only, on every note, the rush's too (second final review, 5.1 #4): the lead's
  // written reason may name any request on the desk, and Jira shows each note to everyone who can
  // open that one request. The words stay on the decision in Honest Queue, masked per reader.
  const why = `Kind of reason: ${category}. The desk lead's full reason is on the decision in Honest Queue.`;
  lines.push(approved, why, '', `Honest Queue record ${decision.decisionId}`);
  return lines;
}

/** The issue key for one request in a decision, from the record itself. */
function keyOf(decision: DecisionRecord, requestId: string): string | null {
  if (decision.rush?.requestId === requestId) return decision.rush.key;
  return decision.impacts.find((impact) => impact.requestId === requestId)?.key ?? decision.names.requests[requestId]?.key ?? null;
}

/** The status row for one request in one decision, made if it isn't there yet. */
async function statusRow(tables: MirrorTables, decisionId: string, issueId: string, revision: number, now: string): Promise<Row<'mirror_status'>> {
  const existing = (await tables.mirror_status.find({ decision_id: decisionId, issue_id: issueId }, { limit: 1 }))[0];
  if (existing) return existing;
  const row: Row<'mirror_status'> = {
    decision_id: decisionId,
    issue_id: issueId,
    desk_revision: revision,
    property_state: 'pending',
    note_state: 'pending',
    attempts: 0,
    problem: null,
    updated_at: now,
  };
  const saved = await tables.mirror_status.insert(row);
  if (saved.ok) return row;
  // Another delivery made it first.
  const again = (await tables.mirror_status.find({ decision_id: decisionId, issue_id: issueId }, { limit: 1 }))[0];
  if (again) return again;
  throw new Error('The mirror status could not be saved.');
}

const isSettled = (status: Row<'mirror_status'>): boolean =>
  (status.property_state === 'done' && status.note_state === 'done') || status.property_state === 'failed' || status.note_state === 'failed' || status.attempts >= MAX_MIRROR_ATTEMPTS;

/** Delivers one decision's Jira writes, one request at a time. Safe to run any number of times. */
export async function deliverMirror(
  deps: Pick<MirrorDeps, 'tables' | 'jira' | 'now'>,
  job: MirrorJobBody,
  options: { maxRequests?: number } = {},
): Promise<DeliveryOutcome> {
  const maxRequests = options.maxRequests ?? MAX_REQUESTS_PER_JOB;
  let written = 0;
  const outcome: DeliveryOutcome = { done: 0, failed: 0, pending: 0 };
  const row = (await deps.tables.desk_revisions.find({ desk_id: job.deskId, revision: job.revision }, { limit: 1 }))[0];
  const decision = row?.decision_json ?? null;
  const owed = row?.mirror_pending_json ?? [];
  if (!row || decision === null || owed.length === 0) return outcome;
  let appAccountId: string | null = null;
  for (const work of owed) {
    const status = await statusRow(deps.tables, decision.decisionId, work.requestId, row.revision, deps.now());
    if (isSettled(status)) {
      if (status.property_state === 'done' && status.note_state === 'done') outcome.done += 1;
      else outcome.failed += 1;
      continue;
    }
    if (written >= maxRequests) {
      // Left for the next delivery of this job.
      outcome.pending += 1;
      continue;
    }
    written += 1;
    const key = keyOf(decision, work.requestId);
    let property = status.property_state as MirrorState;
    let note = status.note_state as MirrorState;
    let problem: string | null = null;
    const settle = (error: JiraError): MirrorState => {
      problem = PROBLEM_WORDS[error.kind];
      return TRY_AGAIN.has(error.kind) && status.attempts + 1 < MAX_MIRROR_ATTEMPTS ? 'pending' : 'failed';
    };
    if (key === null) {
      property = 'failed';
      note = 'failed';
      problem = "The record doesn't say which Jira request this is.";
    } else {
      if (property !== 'done') {
        // Write only when Jira has nothing newer for this request (review L1-7).
        const current = await getIssueProperty<DecisionProperty>(deps.jira, 'app', key, DECISION_PROPERTY_KEY);
        if (!current.ok) property = settle(current.error);
        else if (current.data !== null && typeof current.data.deskRevision === 'number' && current.data.deskRevision >= row.revision) property = 'done';
        else {
          const written = await setIssueProperty(deps.jira, 'app', key, DECISION_PROPERTY_KEY, propertyFor(decision, row.revision, work));
          property = written.ok ? 'done' : settle(written.error);
        }
      }
      if (note !== 'done') {
        if (appAccountId === null) {
          const me = await myself(deps.jira, 'app');
          if (me.ok) appAccountId = me.data.accountId;
          else note = settle(me.error);
        }
        if (appAccountId !== null) {
          // addInternalNote looks for the note with this decision's marker first, and again after a failure.
          const written = await addInternalNote(deps.jira, key, decision.decisionId, noteFor(decision, work), { appAccountId });
          note = written.ok ? 'done' : settle(written.error);
        }
      }
    }
    const allDone = property === 'done' && note === 'done';
    await deps.tables.mirror_status.update(
      { decision_id: status.decision_id, issue_id: status.issue_id },
      { property_state: property, note_state: note, attempts: status.attempts + 1, problem: allDone ? null : problem, updated_at: deps.now() },
    );
    if (allDone) outcome.done += 1;
    else if (property === 'failed' || note === 'failed') outcome.failed += 1;
    else outcome.pending += 1;
  }
  return outcome;
}

/** Each affected request's Jira writes for one decision, as the screens show them. */
export async function mirrorStatusOf(tables: Pick<Tables, 'mirror_status'>, row: Row<'desk_revisions'>): Promise<MirrorStatus[]> {
  const decision = row.decision_json;
  const owed = row.mirror_pending_json ?? [];
  if (decision === null || owed.length === 0) return [];
  const statuses = new Map((await tables.mirror_status.find({ decision_id: decision.decisionId })).map((status) => [status.issue_id, status]));
  return owed.map((work) => {
    const status = statuses.get(work.requestId);
    return {
      requestId: work.requestId,
      property: (status?.property_state as MirrorState | undefined) ?? 'pending',
      note: (status?.note_state as MirrorState | undefined) ?? 'pending',
      problem: status?.problem ?? null,
    };
  });
}

export interface RecoveryOutcome {
  /** Decision jobs put back on the queue because some of their writes were still owed. */
  requeued: number;
  /** Comparisons older than a day that were cleared. */
  previewsCleared: number;
}

/**
 * The daily safety net. A job lost on its way to the queue, or one that stopped while Jira was
 * down, is put back on the queue here, under the same per-desk lock as every other job, so it
 * never races a delivery in progress (security review, 2). Nothing is written to Jira from here,
 * which also keeps the run well inside the scheduled trigger's time limit (3). Comparisons older
 * than a day are cleared.
 */
export async function recoverMirrors(deps: MirrorDeps, options: { maxDesks?: number } = {}): Promise<RecoveryOutcome> {
  const outcome: RecoveryOutcome = { requeued: 0, previewsCleared: 0 };
  const maxDesks = options.maxDesks ?? RECOVERY_DESKS_PER_RUN;
  const now = deps.now();
  const since = new Date(Date.parse(now) - RECOVERY_DAYS * 86_400_000).toISOString();
  const desks = (await deps.tables.desks.find({})).sort((a, b) => (a.desk_id < b.desk_id ? -1 : a.desk_id > b.desk_id ? 1 : 0));
  // A different starting desk each day, so every desk is looked at even past the cap.
  const start = desks.length === 0 ? 0 : (Math.floor(Date.parse(now) / 86_400_000) * maxDesks) % desks.length;
  const today = [...desks.slice(start), ...desks.slice(0, start)].slice(0, maxDesks);
  for (const desk of today) {
    if (outcome.requeued >= RECOVERY_JOBS_PER_RUN) break;
    // Catch up first, so every decision saved is in the decisions table.
    const loaded = await loadDesk(deps.tables, { deskId: desk.desk_id });
    if (loaded.kind === 'none') continue;
    // Only recent decisions, picked in the query itself (3).
    const recent = (await deps.tables.decisions.find({ desk_id: desk.desk_id }, { above: { column: 'approved_at', value: since } })).sort((a, b) => a.revision - b.revision);
    if (recent.length === 0) continue;
    const statuses = await deps.tables.mirror_status.find({}, { anyOf: { column: 'decision_id', values: recent.map((decision) => decision.decision_id) } });
    const revisions = await deps.tables.desk_revisions.find({ desk_id: desk.desk_id }, { anyOf: { column: 'revision', values: recent.map((decision) => decision.revision) } });
    for (const decision of recent) {
      if (outcome.requeued >= RECOVERY_JOBS_PER_RUN) break;
      const owed = revisions.find((row) => row.revision === decision.revision)?.mirror_pending_json ?? [];
      if (owed.length === 0) continue;
      const mine = statuses.filter((status) => status.decision_id === decision.decision_id);
      if (owed.every((work) => mine.some((status) => status.issue_id === work.requestId && isSettled(status)))) continue;
      await deps.enqueue({ deskId: desk.desk_id, revision: decision.revision });
      outcome.requeued += 1;
    }
  }
  outcome.previewsCleared = await deps.tables.previews.removeBefore({}, { column: 'created_at', value: new Date(Date.parse(now) - 86_400_000).toISOString() });
  return outcome;
}
