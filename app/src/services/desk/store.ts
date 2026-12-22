/**
 * The desk in storage (plan T-204, T-005): reading a desk always catches up first, and every change
 * is one new revision row.
 *
 *  - The current revision is the highest row in `desk_revisions`; `desks.projected_revision` says how
 *    far the read tables have been brought up to date.
 *  - Catch-up applies each missing revision to the read tables, writing a row only when its
 *    revision is newer (T-005, rule 1), and moves the desk's own settings (leads, queue filter)
 *    together with `projected_revision` in one guarded update. Two readers can overlap safely: the
 *    loser's writes are older and land nowhere, and its cursor update matches no row.
 *  - Appending is one insert of revision N + 1. If that revision exists, the desk moved on: STALE.
 */
import { notePromisesAfter, notePromisesBefore } from '../dashboard/first-promise';
import { isIsoDate, type IsoDate } from '../../../shared/dates';
import type { Clock, DeskEdit, StepView } from '../../../shared/desk';
import type { DecisionRecord } from '../../../shared/offers';
import type { MirrorWork, Row } from '../../../shared/schema';
import { DEFAULT_POLICY, type Policy, type RequestId } from '../../../shared/scheduler';
import { revisions } from '../../store/revisions';
import type { Tables } from '../../store/tables';
import { applyChange, changeOf, type DeskChange, type RevisionKind } from './changes';
import type { DeskState, ModelRequest, ModelStep } from './model';

/** At most this many revisions are applied in one read, so a read stays well inside its time. */
export const CATCH_UP_BATCH = 25;

export type DeskTables = Pick<
  Tables,
  'desks' | 'desk_revisions' | 'teams' | 'reviewers' | 'absences' | 'holidays' | 'requests' | 'steps' | 'audit_log' | 'decisions' | 'decision_impacts' | 'promise_ledger'
>;

const json = <T>(value: unknown, fallback: T): T => (value === null || value === undefined ? fallback : (value as T));

function policyOf(raw: unknown): Policy {
  const value = (raw ?? {}) as Partial<Policy>;
  return {
    stickyOwner: typeof value.stickyOwner === 'boolean' ? value.stickyOwner : DEFAULT_POLICY.stickyOwner,
    reviewerOrder: value.reviewerOrder === 'alphabetical' ? 'alphabetical' : 'listed',
    workingWeekdays: Array.isArray(value.workingWeekdays) && value.workingWeekdays.length > 0 ? value.workingWeekdays : [...DEFAULT_POLICY.workingWeekdays],
  };
}

function clockOf(desk: Row<'desks'>): Clock {
  const timeZone = typeof desk.policy_json?.timeZone === 'string' && desk.policy_json.timeZone !== '' ? desk.policy_json.timeZone : 'UTC';
  return desk.clock_mode === 'frozen' && desk.frozen_today !== null ? { mode: 'frozen', today: desk.frozen_today, timeZone } : { mode: 'real', today: desk.anchor_date, timeZone };
}

/**
 * The desk as the read tables hold it, at `projected_revision`, with that revision's order. `ahead`
 * says a row was written by a newer revision than the cursor: another reader caught up while this
 * one read, or one stopped after writing rows but before moving the cursor. Such a state is never
 * served as it is (T-005 rule 1; review, 1).
 */
async function stateFromTables(tables: DeskTables, desk: Row<'desks'>, order: RequestId[]): Promise<{ state: DeskState; ahead: boolean }> {
  const deskId = desk.desk_id;
  const [allTeams, allReviewers, allAbsences, allHolidays, allRequests, allSteps] = await Promise.all([
    tables.teams.findWithRemoved({ desk_id: deskId }, { orderBy: [['sort', 'asc']] }),
    tables.reviewers.findWithRemoved({ desk_id: deskId }, { orderBy: [['sort', 'asc']] }),
    tables.absences.findWithRemoved({ desk_id: deskId }),
    tables.holidays.findWithRemoved({ desk_id: deskId }),
    tables.requests.findWithRemoved({ desk_id: deskId }),
    tables.steps.findWithRemoved({ desk_id: deskId }, { orderBy: [['seq', 'asc']] }),
  ]);
  const everything = [allTeams, allReviewers, allAbsences, allHolidays, allRequests, allSteps].flat();
  const ahead = everything.some((row) => row.row_revision > desk.projected_revision);
  const live = <R extends { deleted: boolean }>(rows: R[]) => rows.filter((row) => row.deleted !== true) as Array<Exclude<R, { deleted: true }>>;
  const teams = live(allTeams);
  const reviewers = live(allReviewers);
  const absences = live(allAbsences);
  const holidays = live(allHolidays);
  const requests = live(allRequests);
  const steps = live(allSteps);
  const stepsOf = (issueId: string): ModelStep[] =>
    steps
      .filter((step) => step.issue_id === issueId)
      .map((step) => ({
        team: step.team_id,
        daysTotal: step.days_total,
        daysRemaining: step.days_remaining,
        reviewer: step.named_reviewer_id,
        owner: step.owner_reviewer_id,
        source: (step.source as StepView['source']) ?? 'manual',
        citations: json(step.citations_json, []),
      }));
  const state: DeskState = {
    deskId,
    projectId: desk.project_id,
    projectKey: desk.project_key,
    queueJql: desk.queue_jql,
    clock: clockOf(desk),
    policy: policyOf(desk.policy_json),
    isSample: desk.is_sample,
    leads: json<string[]>(desk.leads_json, []).map(String),
    anchorDate: desk.anchor_date,
    revision: desk.projected_revision,
    order: [...order],
    teams: teams.map((team) => ({ id: team.team_id, name: team.name })),
    reviewers: reviewers.map((reviewer) => ({ id: reviewer.reviewer_id, team: reviewer.team_id, displayName: reviewer.display_name, accountId: reviewer.account_id })),
    absences: absences.map((absence) => ({ id: absence.absence_id, reviewer: absence.reviewer_id, from: absence.from_date, to: absence.to_date, note: absence.note })),
    holidays: holidays.map((holiday) => ({ id: holiday.holiday_id, date: holiday.holiday_date, name: holiday.name })),
    requests: requests.map(
      (request): ModelRequest => ({
        id: request.issue_id,
        key: request.issue_key,
        title: request.title,
        state: request.state as ModelRequest['state'],
        promisedDate: request.promised_date,
        promiseSource: request.promise_source as ModelRequest['promiseSource'],
        inputsConfirmed: request.inputs_confirmed,
        steps: stepsOf(request.issue_id),
      }),
    ),
  };
  return { state, ahead };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A request's own row, without its steps (they have their own rows). */
const fieldsOf = (request: ModelRequest) => [request.key, request.title, request.state, request.promisedDate, request.promiseSource, request.inputsConfirmed];

/**
 * Writes what changed between two desks into the read tables, as of `revision`: changed and new rows
 * through `applyAt`, removed ones through `removeAt`. Safe to run twice, and an older run never wins.
 */
async function writeDiff(tables: DeskTables, before: DeskState, after: DeskState, revision: number): Promise<void> {
  const deskId = after.deskId;
  const sync = async <T extends { id: string }>(
    previous: T[],
    next: T[],
    write: (item: T, index: number) => Promise<void>,
    remove: (item: T) => Promise<void>,
  ) => {
    for (const [index, item] of next.entries()) {
      const old = previous.find((candidate) => candidate.id === item.id);
      const oldIndex = old === undefined ? -1 : previous.indexOf(old);
      if (old === undefined || !same(old, item) || oldIndex !== index) await write(item, index);
    }
    for (const item of previous) if (!next.some((candidate) => candidate.id === item.id)) await remove(item);
  };
  await sync(before.teams, after.teams, (team, sort) => tables.teams.applyAt(revision, { team_id: team.id, desk_id: deskId, name: team.name, sort }), (team) =>
    tables.teams.removeAt(revision, { team_id: team.id }),
  );
  await sync(
    before.reviewers,
    after.reviewers,
    (reviewer, sort) =>
      tables.reviewers.applyAt(revision, { reviewer_id: reviewer.id, desk_id: deskId, team_id: reviewer.team, display_name: reviewer.displayName, account_id: reviewer.accountId, sort }),
    (reviewer) => tables.reviewers.removeAt(revision, { reviewer_id: reviewer.id }),
  );
  await sync(
    before.absences,
    after.absences,
    (absence) =>
      tables.absences.applyAt(revision, { absence_id: absence.id, desk_id: deskId, reviewer_id: absence.reviewer, from_date: absence.from, to_date: absence.to, note: absence.note }),
    (absence) => tables.absences.removeAt(revision, { absence_id: absence.id }),
  );
  await sync(
    before.holidays,
    after.holidays,
    (holiday) => tables.holidays.applyAt(revision, { holiday_id: holiday.id, desk_id: deskId, holiday_date: holiday.date, name: holiday.name }),
    (holiday) => tables.holidays.removeAt(revision, { holiday_id: holiday.id }),
  );
  for (const request of after.requests) {
    const old = before.requests.find((candidate) => candidate.id === request.id);
    if (old === undefined || !same(fieldsOf(old), fieldsOf(request))) {
      await tables.requests.applyAt(revision, {
        desk_id: deskId,
        issue_id: request.id,
        issue_key: request.key,
        title: request.title,
        state: request.state,
        promised_date: request.promisedDate,
        promise_source: request.promiseSource,
        inputs_confirmed: request.inputsConfirmed,
        jira_updated: null,
      });
    }
    const oldSteps = old?.steps ?? [];
    for (const [seq, step] of request.steps.entries()) {
      if (!same(oldSteps[seq], step)) {
        await tables.steps.applyAt(revision, {
          desk_id: deskId,
          issue_id: request.id,
          seq,
          team_id: step.team,
          days_total: step.daysTotal,
          days_remaining: step.daysRemaining,
          named_reviewer_id: step.reviewer,
          owner_reviewer_id: step.owner,
          source: step.source,
          citations_json: step.citations,
        });
      }
    }
    for (let seq = request.steps.length; seq < oldSteps.length; seq += 1) await tables.steps.removeAt(revision, { desk_id: deskId, issue_id: request.id, seq });
  }
  // A request taken off the desk (moved to another space): its row and its steps go too.
  for (const request of before.requests) {
    if (after.requests.some((candidate) => candidate.id === request.id)) continue;
    for (let seq = 0; seq < request.steps.length; seq += 1) await tables.steps.removeAt(revision, { desk_id: deskId, issue_id: request.id, seq });
    await tables.requests.removeAt(revision, { desk_id: deskId, issue_id: request.id });
  }
}

/** A decision saved with a revision, into the decisions read tables (for lists and lookups). */
async function writeDecision(tables: DeskTables, decision: DecisionRecord, revision: number): Promise<void> {
  await tables.decisions.applyAt(revision, {
    decision_id: decision.decisionId,
    desk_id: decision.deskId,
    revision,
    kind: decision.kind,
    rush_issue_id: decision.rush?.requestId ?? null,
    rush_issue_key: decision.rush?.key ?? null,
    outcome: decision.chosen?.outcome ?? null,
    reason_category: decision.reasonCategory,
    approved_by: decision.approvedBy.accountId,
    approved_at: decision.approvedAt,
    moved_count: decision.impacts.length,
    newly_late_count: decision.impacts.filter((impact) => impact.newlyLate).length,
  });
  for (const impact of decision.impacts) {
    await tables.decision_impacts.applyAt(revision, {
      decision_id: decision.decisionId,
      issue_id: impact.requestId,
      issue_key: impact.key,
      finish_before: impact.finishBefore,
      finish_after: impact.finishAfter,
      promised_date: impact.promisedDate,
      late_before: impact.lateBefore,
      late_after: impact.lateAfter,
      newly_late: impact.newlyLate,
    });
  }
}

export type LoadResult = { kind: 'desk'; state: DeskState; desk: Row<'desks'> } | { kind: 'none' };

/** Finds a desk by its ID or its space, caught up to its newest revision. */
export async function loadDesk(tables: DeskTables, by: { deskId: string } | { projectId: string }): Promise<LoadResult> {
  const history = revisions(tables);
  for (let round = 0; round < 40; round += 1) {
    const where = 'deskId' in by ? { desk_id: by.deskId } : { project_id: by.projectId };
    const desk = (await tables.desks.find(where, { limit: 1 }))[0];
    if (desk === undefined) return { kind: 'none' };
    const latest = await history.latest(desk.desk_id);
    const projected = desk.projected_revision;
    const orderAt = async (revision: number): Promise<RequestId[]> => {
      if (revision === 0) return [];
      const row = (await tables.desk_revisions.find({ desk_id: desk.desk_id, revision }, { limit: 1 }))[0];
      return row === undefined ? [] : json<RequestId[]>(row.order_json, []).map(String);
    };
    const read = await stateFromTables(tables, desk, await orderAt(projected));
    let state = read.state;
    const behind = latest !== null && latest.revision > projected;
    if (read.ahead && !behind) continue; // another reader moved the tables on while this one read: read again
    if (!behind) return { kind: 'desk', state, desk };
    // Behind: catch up from these tables. If some rows are already ahead (a reader stopped part-way),
    // replaying is idempotent, so the result is the whole newest revision, and only that is served.
    // Catch up a batch of revisions, then look again.
    const pending = await history.after(desk.desk_id, projected, CATCH_UP_BATCH);
    let cursor = projected;
    for (const row of pending) {
      const change = changeOf(row.edits_json);
      const next = change === null ? { ...state, revision: row.revision } : applyChange(state, change, row.revision, json<RequestId[]>(row.order_json, []).map(String));
      await writeDiff(tables, state, next, row.revision);
      if (row.decision_json !== null) await writeDecision(tables, row.decision_json, row.revision);
      const moved = await tables.desks.update(
        { desk_id: desk.desk_id, projected_revision: cursor },
        // The anchor moves with the revision that moved the plan to a new day (final review, 4 #4).
        { projected_revision: row.revision, anchor_date: next.anchorDate, leads_json: next.leads, queue_jql: next.queueJql, policy_json: { ...next.policy, timeZone: next.clock.timeZone ?? 'UTC' } },
      );
      if (moved === 0) break; // another reader got there first: read again
      cursor = row.revision;
      state = next;
    }
  }
  throw new Error('The desk could not be brought up to date.');
}

/** Creates the desk row and its first revision. */
export async function createDeskRows(
  tables: DeskTables,
  desk: { deskId: string; projectId: string; projectKey: string; queueJql: string; clock: Clock; isSample: boolean; anchorDate: IsoDate; actor: string; now: string },
): Promise<'created' | 'exists'> {
  const inserted = await tables.desks.insert({
    desk_id: desk.deskId,
    project_id: desk.projectId,
    project_key: desk.projectKey,
    queue_jql: desk.queueJql,
    clock_mode: desk.clock.mode,
    frozen_today: desk.clock.mode === 'frozen' ? desk.clock.today : null,
    policy_json: { ...DEFAULT_POLICY, workingWeekdays: [...DEFAULT_POLICY.workingWeekdays], timeZone: desk.clock.timeZone ?? 'UTC' },
    projected_revision: 0,
    anchor_date: desk.anchorDate,
    needs_sync: false,
    is_sample: desk.isSample,
    leads_json: [],
    last_synced_at: null,
    created_at: desk.now,
  });
  if (!inserted.ok) return 'exists';
  await appendRevision(tables, { deskId: desk.deskId, revision: 1, change: { kind: 'created' }, order: [], anchorDate: desk.anchorDate, actor: desk.actor, now: desk.now });
  return 'created';
}

export type AppendOutcome =
  | { kind: 'saved'; revision: number }
  | { kind: 'stale' }
  | { kind: 'too-large' }
  /** This retry ID is already used on this desk (T-005 rule 2): the row it saved. */
  | { kind: 'retry'; existing: Row<'desk_revisions'> | null };

/** The most one revision row may hold, in UTF-8 bytes: well under Forge SQL's 1 MiB request limit (review, 3). */
export const REVISION_BYTE_BUDGET = 768 * 1024;

/** The size of a row as it is sent, in UTF-8 bytes. */
export function rowBytes(row: unknown): number {
  return new TextEncoder().encode(JSON.stringify(row)).length;
}

/**
 * One new revision: the change, the whole queue after it, who made it and when. The edits it holds
 * also go to the audit log (one row per edit). `revision-taken`: someone else saved first.
 */
export async function appendRevision(
  tables: DeskTables,
  write: {
    deskId: string;
    revision: number;
    change: DeskChange;
    order: RequestId[];
    anchorDate: IsoDate;
    actor: string;
    now: string;
    /** A reorder that moved dates carries its record, and the Jira writes it still owes. */
    decision?: DecisionRecord | null;
    mirror?: MirrorWork[] | null;
    /** An accept's retry ID and the hash of what it was used for (T-005 rule 2). */
    retryId?: string | null;
    retryHash?: string | null;
  },
): Promise<AppendOutcome> {
  const kind: RevisionKind = write.change.kind;
  const row: Row<'desk_revisions'> = {
    desk_id: write.deskId,
    revision: write.revision,
    kind,
    order_json: write.order,
    decision_json: write.decision ?? null,
    impacts_json: write.decision?.impacts ?? null,
    mirror_pending_json: write.mirror ?? null,
    // The change rides in edits_json (T-005 rule 3); its shape is DeskChange, not only DeskEdit.
    edits_json: [write.change] as unknown as DeskEdit[],
    retry_id: write.retryId ?? null,
    retry_hash: write.retryHash ?? null,
    anchor_date: isIsoDate(write.anchorDate) ? write.anchorDate : write.now.slice(0, 10),
    actor_account_id: write.actor,
    created_at: write.now,
  };
  if (rowBytes(row) > REVISION_BYTE_BUDGET) return { kind: 'too-large' };
  // The promise each touched request had, kept as its first if none is yet (review of D, MUST 1).
  await notePromisesBefore(tables, write.deskId, write.change, write.now);
  const saved = await revisions(tables).append(row);
  if (saved.kind === 'retry-taken') return { kind: 'retry', existing: saved.existing };
  if (saved.kind !== 'saved') return { kind: 'stale' };
  await notePromisesAfter(tables, write.deskId, write.change, write.now);
  const audits: Array<{ kind: string; payload: unknown }> =
    write.change.kind === 'edit'
      ? write.change.edits.map((edit) => ({ kind: edit.kind, payload: edit }))
      : write.change.kind === 'confirm'
        ? [{ kind: 'set-steps', payload: { kind: 'set-steps', request: write.change.requestId, steps: write.change.steps } as DeskEdit }]
        : write.change.kind === 'reorder' ? [{ kind: 'reorder', payload: { order: write.order } }] : [];
  for (const [index, audit] of audits.entries()) {
    await tables.audit_log.insert({
      audit_id: `${write.deskId}-${write.revision}-${index}`,
      desk_id: write.deskId,
      revision: write.revision,
      actor_account_id: write.actor,
      at: write.now,
      kind: audit.kind,
      payload_json: audit.payload as Row<'audit_log'>['payload_json'],
    });
  }
  return { kind: 'saved', revision: write.revision };
}
