/**
 * The sample desk (plan T-208): the back end of Get started. `getStartState`, `seedSampleDesk` and
 * `removeSampleData` as a `ServiceTable`, plus `buildSampleSpace` for the queue.
 *
 * How a run works:
 * - The screen calls `seedSampleDesk` again and again with the same `runId` until `done` (it stops
 *   once nothing changes for 90 s; see `frontend/start/seedPace.ts`). Each call runs the next step
 *   for at most `STEP_BUDGET_MS`, so it stays well inside the 25-second limit. A step that isn't finished stays `todo` and carries on next call.
 * - Everything a run makes is written to `seed_registry` before the next thing is made, keyed by
 *   the run. That is how a retry carries on without making a second space, and the only way
 *   "Remove sample data" knows what is the sample's: it never searches Jira by title.
 * - The space takes about 23 s to create (T-004), so it is made by the queue consumer; the seed
 *   call waits for it, a little at a time.
 * - Every Jira request carries the label `honest-queue-sample`, and the desk reads only requests
 *   with it, so anything else in the sample space never joins the sample desk.
 * - The safe cut (Astra's final review, finding 1, decided with Adi on 20 Dec):
 *   - The sample always gets its own new space. Building it in an existing space is gone; an older
 *     run that did is not carried on, only removed.
 *   - Remove deletes only the requests whose IDs the run recorded when Jira made them. A request
 *     whose reply was lost is never looked for by title (a real request can share the title): it
 *     is counted as unknown and Remove says it may be left behind.
 *   - Remove never deletes a space, and never calls it empty (Astra's third review, 3.7). It says
 *     what it checked (the requests it recorded are gone; what else it can see there) and that a
 *     Jira admin must check the space themselves before deleting it.
 *   Remove also detaches the sample desk from its space. The desk's own history stays, as every
 *   desk's does (append-only tables), but nothing shows it any more.
 */
import { samplePromiseHistory } from '../../../shared/dashboard-figures';
import { isSamplePreset, type SamplePreset } from '../../../shared/resolvers';
import { err, ok, SEED_STEPS, type Caller, type Result, type SampleDeskState, type SampleTour, type SeedStepName, type ServiceSpace, type ServiceTable } from '../../../shared';
import { formatDay } from '../../../shared/dates';
import type { Row } from '../../../shared/schema';
import { choseFairestResult } from '../../../shared/offers';
import { listServiceDesks } from '../../jira/adapters';
import type { JiraClient } from '../../jira/client';
import type { Tables } from '../../store/tables';
import type { RightsSource } from '../access';
import { deskService } from '../desk/service';
import { createDeskRows, loadDesk, type DeskTables } from '../desk/store';
import { DETACHED_PREFIX } from '../desk/membership';
import type { DeskState } from '../desk/model';
import { syncAndLoad } from '../desk/sync';
import {
  calendarEdits,
  FIXTURE,
  FIXTURES,
  reviewerEdits,
  SAMPLE_LABEL,
  SPACE_KEYS,
  spaceName,
  stepDrafts,
  teamEdits,
  type FixtureRequest,
  type SampleFixture,
} from './fixture';
import { createRequest, createSpace, deleteIssue, fieldValues, labelAndDue, requestFields, requestsLeftIn, requestTypes, spaceByKey } from './jira';

export type SampleTables = DeskTables &
  Pick<Tables, 'seed_registry' | 'proposals' | 'mirror_status' | 'promise_ledger' | 'previews' | 'customer_messages' | 'customer_message_drafts' | 'slot_offers' | 'slot_picks' | 'automation_results'>;

/** The queue job that makes the space. */
export interface SpaceJob extends Record<string, unknown> {
  kind: 'sample-space';
  runId: string;
  leadAccountId: string;
}

export interface SampleDeps {
  tables: SampleTables;
  jira: JiraClient;
  rights: RightsSource;
  now(): string;
  newId(prefix: string): string;
  /** Puts the space job on the queue. */
  enqueueSpace(job: SpaceJob): Promise<void>;
  /** Waits; tests pass a no-op. */
  sleep(ms: number): Promise<void>;
  /** Milliseconds since some start, for the step budget. */
  clock(): number;
}

/** How long one seed or remove call works before answering, well inside Forge's 25 s. */
export const STEP_BUDGET_MS = 15_000;
/** How long a seed call waits for the queue to make the space, checking every `SPACE_POLL_MS`. */
export const SPACE_WAIT_MS = 15_000;
export const SPACE_POLL_MS = 2_000;
/** A space job that has made nothing after this long is pushed again. */
export const SPACE_JOB_STALE_MS = 10 * 60_000;
/** How long a step waits for Jira's search to show requests it just made, before the next call. */
export const SEARCH_CATCH_UP_MS = 3_000;

const STEP_PROBLEM = 'Jira refused to create this. Try again, or remove what was created.';
const FIELD_PROBLEM = (fields: string[]) =>
  `The sample space's request form needs fields the sample can't fill in (${fields.join(', ')}). Ask a Jira admin to make them optional, then try again.`;
/** A request Jira may have made without saying so: what happened, and what Try again and Remove do about it. */
const UNCONFIRMED_PROBLEM = (title: string) =>
  `Jira didn't confirm whether it made "${title}". Try again: the sample makes it again. If Jira did make the first one, it stays in the sample space without the sample label, off the desk, and Remove sample data leaves it alone; a Jira admin can delete it.`;
const NOT_IN_EXISTING = 'The sample now always gets its own new space. Remove sample data, then create the sample desk again.';

// ---------------------------------------------------------------- the registry

type RegistryRow = Row<'seed_registry'>;

/**
 * Object kinds in `seed_registry`. Each row is one fact about a run:
 * - `run`: the run started; object_id `create` or `existing:<projectId>`
 * - `space-job`: the space job was pushed; `space-problem`: it failed, object_id is plain words
 * - `project`: a space the run made, `<projectId>:<key>`; `space`: one it uses, `<projectId>:<key>`
 * - `desk`: the desk, `<deskId>`; `issue`: `<fixtureId>:<issueId>:<key>`
 * - `step`: a step finished, `<step>:<count made>`
 * - `intent`: a request is about to be made, `<fixtureId>`, written BEFORE the Jira call
 * - `unknown`: a later try at that request, `<fixtureId>`, written BEFORE the Jira call: an earlier
 *   try got no reply, so Jira may or may not have made it. It is never looked for by title (Astra's
 *   final review, finding 1); the request is made again, and Remove says a copy may be left behind.
 *   The copy has no sample label, so the desk never reads it.
 * - `refused`: Jira refused that try outright (bad request, forbidden, unauthorized), `<fixtureId>`:
 *   it made nothing, so that try is not a possible copy (Astra's second review, follow-up)
 * - `labelled`: a request's label and promised date are saved, `<fixtureId>` (review, c)
 * - `space-key`: a space key an older version was about to try (review, b). Not trusted any more: a
 *   space on that key may be an earlier sample's, so it is never adopted (Astra's second review, 5.2)
 * - `space-key-free`: a space key this run saw free and is about to try, written BEFORE the Jira call
 * - `space-key-taken`: Jira refused that key or its name; never tried or adopted again by this run
 * - `placed`: how many sample requests have their place in the queue so far, `<count>` (progress only)
 */
type Kind =
  | 'run'
  | 'preset'
  | 'space-job'
  | 'space-problem'
  | 'project'
  | 'space'
  | 'desk'
  | 'issue'
  | 'step'
  | 'intent'
  | 'unknown'
  | 'refused'
  | 'labelled'
  | 'space-key'
  | 'space-key-free'
  | 'space-key-taken'
  | 'placed';

interface Run {
  runId: string;
  rows: RegistryRow[];
}

const live = (rows: readonly RegistryRow[]) => rows.filter((row) => row.removed_at === null);
const ofKind = (run: Run, kind: Kind) => run.rows.filter((row) => row.object_kind === kind);

function spaceOf(run: Run): { projectId: string; projectKey: string; made: boolean } | null {
  const row = ofKind(run, 'project')[0] ?? ofKind(run, 'space')[0];
  if (row === undefined) return null;
  const [projectId, projectKey] = row.object_id.split(':');
  return { projectId, projectKey, made: row.object_kind === 'project' };
}

const deskOf = (run: Run): string | null => ofKind(run, 'desk')[0]?.object_id ?? null;

/** The sample desk a run builds, recorded when it started (wave 2: a second sample desk); runs from before have none and are legal. */
const presetOf = (run: Run): SamplePreset => {
  const recorded = ofKind(run, 'preset')[0]?.object_id;
  return isSamplePreset(recorded) ? recorded : 'legal';
};
const fixtureOf = (run: Run): SampleFixture => FIXTURES[presetOf(run)];

function issuesOf(run: Run): Map<string, { issueId: string; key: string; row: RegistryRow }> {
  const issues = new Map<string, { issueId: string; key: string; row: RegistryRow }>();
  for (const row of ofKind(run, 'issue')) {
    const [fixtureId, issueId, key] = row.object_id.split(':');
    issues.set(fixtureId, { issueId, key, row });
  }
  return issues;
}

function finished(run: Run): Map<SeedStepName, number> {
  const done = new Map<SeedStepName, number>();
  for (const row of ofKind(run, 'step')) {
    const [name, count] = row.object_id.split(':');
    done.set(name as SeedStepName, Number(count) || 0);
  }
  return done;
}

/** The run that is still on the site (made and not removed), newest first. */
async function activeRun(tables: SampleTables): Promise<Run | null> {
  const rows = live(await tables.seed_registry.find({ removed_at: null }, { orderBy: [['created_at', 'asc']] }));
  if (rows.length === 0) return null;
  const runId = rows[rows.length - 1].run_id;
  return { runId, rows: rows.filter((row) => row.run_id === runId) };
}

async function runById(tables: SampleTables, runId: string): Promise<Run> {
  return { runId, rows: live(await tables.seed_registry.find({ run_id: runId })) };
}

/**
 * How far the sample desk's story has got, for the first-run checklist (design pass): from real
 * state only, and only for the sample's own rush request and Globex.
 */
async function tourOf(tables: SampleTables, run: Run): Promise<SampleTour> {
  const issues = issuesOf(run);
  // The run's own desk (legal or IT): each has its own rush request.
  const fixture = fixtureOf(run);
  const rush = issues.get(fixture.rush.id);
  const deskId = deskOf(run);
  const compared = rush !== undefined && (await tables.previews.find({ issue_id: rush.issueId }, { limit: 1 })).length > 0;
  let accepted: SampleTour['accepted'] = 'no';
  let movedKey: string | null = null;
  let message: SampleTour['message'] = 'none';
  if (rush !== undefined && deskId !== null) {
    const decided = (await tables.decisions.find({ desk_id: deskId, rush_issue_id: rush.issueId })).sort((a, b) => b.revision - a.revision)[0];
    if (decided !== undefined) {
      const record = (await tables.desk_revisions.find({ desk_id: deskId, revision: decided.revision }, { limit: 1 }))[0]?.decision_json ?? null;
      accepted = record !== null && choseFairestResult(record) ? 'fairest' : 'other';
      movedKey = record?.impacts[0]?.key ?? null;
      // A note to the customer of any request this decision moved.
      const notes = await tables.customer_messages.find({ decision_id: decided.decision_id });
      message = notes.some((note) => note.send_state === 'sent') ? 'sent' : notes.length > 0 ? 'drafted' : 'none';
    }
  }
  return {
    projectKey: spaceOf(run)?.projectKey ?? null,
    rushKey: rush?.key ?? null,
    // The seed titles each request with its fixture summary, so this is the title in Jira.
    rushTitle: rush !== undefined ? fixture.rush.summary : null,
    movedKey,
    compared,
    accepted,
    message,
  };
}

/**
 * The one sentence every note about a space left behind ends with. The app can't see every request
 * in a space (issue security, search lag, a lost reply), so the check is always the admin's.
 */
export function adminCheck(projectKey: string): string {
  return `The app never deletes a space. Before deleting ${projectKey}, a Jira admin must check it themselves and make sure nothing in it is needed: Jira can hide requests from the app, and a new request can take a moment to show up in search.`;
}

/** How a run stands, for the screen. */
export function stateOf(run: Run, failed?: { step: SeedStepName; problem: string }): SampleDeskState {
  const done = finished(run);
  const issues = issuesOf(run);
  const space = spaceOf(run);
  const problem = ofKind(run, 'space-problem')[0]?.object_id ?? null;
  const steps = SEED_STEPS.map((name) => {
    if (done.has(name)) return { name, status: 'done' as const, created: done.get(name) ?? 0, problem: null };
    if (failed?.step === name) return { name, status: 'failed' as const, created: 0, problem: failed.problem };
    if (name === 'space' && problem !== null && space === null) return { name, status: 'failed' as const, created: 0, problem };
    const inProgress =
      name === 'requests'
        ? [...issues.keys()].filter((id) => id !== fixtureOf(run).rush.id).length
        : name === 'steps'
          ? Math.max(0, ...ofKind(run, 'placed').map((row) => Number(row.object_id) || 0))
          : 0;
    return { name, status: 'todo' as const, created: inProgress, problem: null };
  });
  const nextStep = steps.find((step) => step.status !== 'done')?.name ?? null;
  const madeInJira = ofKind(run, 'project').length + ofKind(run, 'issue').length + ofKind(run, 'desk').length;
  const madeInApp = [...done.entries()].filter(([name]) => ['team', 'calendar', 'steps'].includes(name)).reduce((sum, [, count]) => sum + count, 0);
  return {
    runId: run.runId,
    preset: presetOf(run),
    steps,
    nextStep,
    done: nextStep === null,
    createdCount: madeInJira + madeInApp,
    projectId: space?.projectId ?? null,
    projectKey: space?.projectKey ?? null,
    deskId: nextStep === null ? deskOf(run) : null,
    unconfirmed: unconfirmedOf(run).map(({ request, madeAgain }) => ({ title: request.summary, madeAgain })),
  };
}

/**
 * The sample requests Jira may have made without confirming it: every try (the intent, then each
 * later try), less the one try that did get a reply, less each try Jira refused outright, which made
 * nothing. `madeAgain` says whether a later try has made the request by now.
 */
function unconfirmedOf(run: Run): Array<{ request: FixtureRequest; madeAgain: boolean }> {
  const fixture = fixtureOf(run);
  const tries = (kind: Kind, id: string) => ofKind(run, kind).filter((row) => row.object_id === id).length;
  return [...fixture.requests, fixture.rush].flatMap((request) => {
    if (tries('intent', request.id) === 0) return [];
    const made = ofKind(run, 'issue').some((row) => row.object_id.split(':')[0] === request.id) ? 1 : 0;
    const maybe = tries('intent', request.id) + tries('unknown', request.id) - tries('refused', request.id) - made;
    return maybe > 0 ? [{ request, madeAgain: made === 1 }] : [];
  });
}

// ---------------------------------------------------------------- the service

export function sampleService(deps: SampleDeps): ServiceTable {
  const desks = deskService({ tables: deps.tables, jira: deps.jira, rights: deps.rights, now: deps.now, newId: deps.newId });

  const record = async (runId: string, step: string, kind: Kind, objectId: string): Promise<void> => {
    const inserted = await deps.tables.seed_registry.insert({
      registry_id: deps.newId('seed'),
      run_id: runId,
      step,
      object_kind: kind,
      object_id: objectId.slice(0, 128),
      created_at: deps.now(),
      removed_at: null,
    });
    if (!inserted.ok) throw new Error('The sample desk could not keep track of what it made.');
  };

  /** Runs a desk service call as the admin and turns its refusal into a thrown step problem. */
  const desk = async <T>(call: Promise<Result<T>>): Promise<T> => {
    const result = await call;
    if (!result.ok) throw new StepProblem(result.error.message);
    return result.data;
  };

  const loaded = async (deskId: string) => {
    const state = await loadDesk(deps.tables, { deskId });
    if (state.kind === 'none') throw new StepProblem('The sample desk went missing. Remove sample data and try again.');
    return state.state;
  };

  const idsByName = (pairs: readonly { id: string; name: string }[]) => new Map(pairs.map((pair) => [pair.name, pair.id]));

  async function serviceDeskOf(projectId: string): Promise<string> {
    const list = await listServiceDesks(deps.jira, 'app');
    if (!list.ok) throw new StepProblem(STEP_PROBLEM);
    const found = list.data.find((candidate) => candidate.projectId === projectId);
    if (found === undefined) throw new StepProblem("The sample space isn't a service space the app can see.");
    return found.id;
  }

  /** The request type every sample request uses: the first one whose required fields can all be filled. */
  async function requestTypeOf(serviceDeskId: string): Promise<{ typeId: string; fields: Awaited<ReturnType<typeof requestFields>> & { ok: true } }> {
    const types = await requestTypes(deps.jira, serviceDeskId);
    if (!types.ok || types.data.length === 0) throw new StepProblem("The sample space has no request type to raise requests with.");
    let lastUnfillable: string[] = [];
    for (const type of types.data) {
      const fields = await requestFields(deps.jira, serviceDeskId, type.id);
      if (!fields.ok) continue;
      const { unfillable } = fieldValues(FIXTURE.requests[0], fields.data /* any sample request shows whether the fields can be filled */);
      if (unfillable.length === 0) return { typeId: type.id, fields };
      lastUnfillable = unfillable;
    }
    throw new StepProblem(FIELD_PROBLEM(lastUnfillable));
  }

  /**
   * Makes the fixture requests not made yet, until the budget runs out. Answers whether all are made
   * and labelled. An intent row goes in before each Jira call; a request with an intent but no ID
   * (the reply was lost) is recorded as unknown and made again, never looked for by title (Astra's
   * final review, finding 1). Label and promised date are their own record, so a failed save is
   * tried again (coord's review, c).
   */
  async function makeRequests(run: Run, step: SeedStepName, wanted: readonly FixtureRequest[], until: number): Promise<boolean> {
    const space = spaceOf(run);
    if (space === null) throw new StepProblem('The sample space is missing. Remove sample data and try again.');
    const made = issuesOf(run);
    const labelled = new Set(ofKind(run, 'labelled').map((row) => row.object_id));
    const intended = new Set(ofKind(run, 'intent').map((row) => row.object_id));
    const label = async (request: FixtureRequest, key: string) => {
      const saved = await labelAndDue(deps.jira, key, request.deadline);
      if (!saved.ok) throw new StepProblem(STEP_PROBLEM);
      await record(run.runId, step, 'labelled', request.id);
    };
    for (const request of wanted) {
      const issue = made.get(request.id);
      if (issue !== undefined && !labelled.has(request.id)) {
        if (deps.clock() > until) return false;
        await label(request, issue.key);
      }
    }
    const todo = wanted.filter((request) => !made.has(request.id));
    if (todo.length === 0) return true;
    const serviceDeskId = await serviceDeskOf(space.projectId);
    const { typeId, fields } = await requestTypeOf(serviceDeskId);
    for (const request of todo) {
      if (deps.clock() > until) return false;
      // An earlier try got no reply: Jira may have made it, but only a recorded ID says what is ours.
      await record(run.runId, step, intended.has(request.id) ? 'unknown' : 'intent', request.id);
      const created = await createRequest(deps.jira, serviceDeskId, typeId, fieldValues(request, fields.data).values);
      // A refusal made nothing, and is recorded so it never shows as a possible copy; any other
      // failure may be a lost reply, with the request made in Jira.
      if (!created.ok) {
        if (!['bad-request', 'forbidden', 'unauthorized'].includes(created.error.kind)) throw new StepProblem(UNCONFIRMED_PROBLEM(request.summary));
        await record(run.runId, step, 'refused', request.id);
        throw new StepProblem(STEP_PROBLEM);
      }
      const found = { issueId: created.data.issueId, key: created.data.issueKey };
      await record(run.runId, step, 'issue', `${request.id}:${found.issueId}:${found.key}`);
      await label(request, found.key);
    }
    return true;
  }

  /** Brings the new requests onto the desk, gives each its steps, and places the queue in the fixture's order. */
  async function stepsAndPlaces(run: Run, caller: Caller, requests: readonly FixtureRequest[], place: boolean, until: number): Promise<number | null> {
    const deskId = deskOf(run);
    if (deskId === null) throw new StepProblem('The sample desk is missing. Remove sample data and try again.');
    await desk(desks.syncDesk!({ deskId }, caller));
    const issues = issuesOf(run);
    let state = await loaded(deskId);
    // Jira's search can miss requests made moments ago, and not only the newest (seen on the demo
    // site, 13 and 14 Dec): wait until every one is on the desk before placing any, or a request the
    // search missed would land at the bottom and break the sample's order. Carry on next call.
    const missing = requests.some((request) => {
      const issue = issues.get(request.id);
      return !issue || !state.requests.some((candidate) => candidate.id === issue.issueId);
    });
    if (missing) {
      await deps.sleep(SEARCH_CATCH_UP_MS);
      return null;
    }
    // Placed before they have steps, so placing one can't move anyone (nothing to plan yet).
    if (place) {
      let placed = requests.filter((request) => {
        const issue = issues.get(request.id);
        return issue !== undefined && state.requests.some((candidate) => candidate.id === issue.issueId && candidate.state !== 'unplaced');
      }).length;
      const before = placed;
      // How many are placed so far, once per call: Get started counts it as progress, so a call spent
      // placing never looks stalled (Astra's second review, 5.2).
      const progress = async () => {
        if (placed > before) await record(run.runId, 'steps', 'placed', String(placed));
      };
      for (const request of requests) {
        const issue = issues.get(request.id);
        const onDesk = issue && state.requests.find((candidate) => candidate.id === issue.issueId);
        if (onDesk?.state !== 'unplaced') continue;
        // Bounded: the next call carries on from the first one still unplaced (coord's review, d).
        if (deps.clock() > until) {
          await progress();
          return null;
        }
        await desk(desks.placeAtBottom!({ deskId, requestId: onDesk.id }, caller));
        placed += 1;
      }
      await progress();
      state = await loaded(deskId);
    }
    const teamIds = idsByName(state.teams);
    const reviewerIds = idsByName(state.reviewers.map((reviewer) => ({ id: reviewer.id, name: reviewer.displayName })));
    const edits = requests.flatMap((request) => {
      const issue = issues.get(request.id)!;
      const onDesk = state.requests.find((candidate) => candidate.id === issue.issueId)!;
      return onDesk.steps.length > 0 ? [] : [{ kind: 'set-steps' as const, request: onDesk.id, steps: stepDrafts(request, teamIds, reviewerIds) }];
    });
    if (edits.length > 0) await desk(desks.editDesk!({ deskId, edits, expectedRevision: state.revision }, caller));
    return edits.length;
  }

  /** Runs one step. Answers the count it made when the step finished, or `null` to carry on next call. */
  async function runStep(run: Run, step: SeedStepName, space: { kind: 'create' } | { kind: 'existing'; projectId: string }, caller: Caller): Promise<number | null> {
    const until = deps.clock() + STEP_BUDGET_MS;
    switch (step) {
      case 'space': {
        if (spaceOf(run) !== null) return 1;
        // The safe cut: never into an existing space (the seed call refuses such runs before this).
        if (space.kind === 'existing') throw new StepProblem(NOT_IN_EXISTING);
        const job = ofKind(run, 'space-job').at(-1);
        const stale = job !== undefined && Date.parse(deps.now()) - Date.parse(job.created_at) > SPACE_JOB_STALE_MS;
        if (job === undefined || stale || ofKind(run, 'space-problem').length > 0) {
          await record(run.runId, step, 'space-job', 'queued');
          await deps.enqueueSpace({ kind: 'sample-space', runId: run.runId, leadAccountId: caller.accountId });
        }
        // Wait for the queue a little at a time; the screen calls again if it isn't there yet.
        const waitUntil = deps.clock() + SPACE_WAIT_MS;
        while (deps.clock() < waitUntil) {
          await deps.sleep(SPACE_POLL_MS);
          const now = await runById(deps.tables, run.runId);
          if (spaceOf(now) !== null) return 1;
          const problem = ofKind(now, 'space-problem').filter((row) => row.created_at >= (ofKind(now, 'space-job').at(-1)?.created_at ?? ''));
          if (problem.length > 0) throw new StepProblem(problem[0].object_id);
        }
        return null;
      }
      case 'team': {
        let deskId = deskOf(run);
        const where = spaceOf(run);
        if (where === null) throw new StepProblem('The sample space is missing. Remove sample data and try again.');
        if (deskId === null) {
          deskId = deps.newId('desk');
          const made = await createDeskRows(deps.tables, {
            deskId,
            projectId: where.projectId,
            projectKey: where.projectKey,
            queueJql: `project = ${where.projectKey} AND labels = ${SAMPLE_LABEL} AND resolution = EMPTY ORDER BY created ASC`,
            clock: { mode: 'frozen', today: fixtureOf(run).today, timeZone: 'UTC' },
            isSample: true,
            anchorDate: fixtureOf(run).today,
            actor: caller.accountId,
            now: deps.now(),
          });
          if (made === 'exists') throw new StepProblem('The sample space already has a desk. Remove sample data and try again.');
          await record(run.runId, step, 'desk', deskId);
        }
        // Twelve weeks of sample promise history for the dashboard (wave 2, D); a retry finds them there.
        for (const entry of samplePromiseHistory(fixtureOf(run).today)) {
          await deps.tables.promise_ledger.insert({ desk_id: deskId, issue_id: entry.requestId, first_promised: entry.firstPromised, resolved_on: entry.resolvedOn, updated_at: deps.now() });
        }
        let state = await loaded(deskId);
        const teams = teamEdits(state.teams.map((team) => team.name), fixtureOf(run));
        if (teams.length > 0) await desk(desks.editDesk!({ deskId, edits: teams }, caller));
        state = await loaded(deskId);
        const reviewers = reviewerEdits(idsByName(state.teams), state.reviewers.map((reviewer) => reviewer.displayName), fixtureOf(run));
        if (reviewers.length > 0) await desk(desks.editDesk!({ deskId, edits: reviewers }, caller));
        return state.teams.length + fixtureOf(run).reviewers.length;
      }
      case 'calendar': {
        const deskId = deskOf(run);
        if (deskId === null) throw new StepProblem('The sample desk is missing. Remove sample data and try again.');
        const state = await loaded(deskId);
        const reviewerIds = idsByName(state.reviewers.map((reviewer) => ({ id: reviewer.id, name: reviewer.displayName })));
        const edits = calendarEdits(reviewerIds, { absences: state.absences, holidays: state.holidays.map((holiday) => holiday.date) }, fixtureOf(run));
        if (edits.length > 0) await desk(desks.editDesk!({ deskId, edits }, caller));
        return fixtureOf(run).absences.length + fixtureOf(run).holidays.length;
      }
      case 'requests':
        return (await makeRequests(run, step, fixtureOf(run).requests, until)) ? fixtureOf(run).requests.length : null;
      case 'steps':
        return (await stepsAndPlaces(run, caller, fixtureOf(run).requests, true, until)) === null ? null : fixtureOf(run).requests.length;
      case 'rush': {
        if (!(await makeRequests(run, step, [fixtureOf(run).rush], until))) return null;
        // The rush arrives without a place: that is the decision the lead makes with Compare offers.
        if ((await stepsAndPlaces(await runById(deps.tables, run.runId), caller, [fixtureOf(run).rush], false, until)) === null) return null;
        return 1;
      }
      case 'desk': {
        const deskId = deskOf(run);
        if (deskId === null) throw new StepProblem('The sample desk is missing. Remove sample data and try again.');
        let state = await loaded(deskId);
        const fixture = fixtureOf(run);
        // Jira's search can still show old values for requests written moments ago (a due date, a
        // label): before saying the desk doesn't match, read the requests this run made once more,
        // named in `reconcileIssues` so Jira answers for them as it holds them now (Astra's third
        // review, 3.6). The sample has fewer than the 50 a search can name.
        if (state.order.length !== fixture.requests.length || sampleMismatch(state, issuesOf(run), fixture) !== null) {
          const synced = await syncAndLoad(deps.tables, deps.jira, deskId, caller.accountId, deps.now, { reconcile: [...issuesOf(run).values()].map((issue) => issue.issueId) });
          if (synced.ok) state = synced.state;
        }
        const queued = state.order.length;
        if (queued !== fixture.requests.length) throw new StepProblem(`The sample queue has ${queued} requests, not ${fixture.requests.length}. Remove sample data and try again.`);
        // Before saying ready, the desk must be the sample the guide describes: the requests this run
        // made, in the sample's order, each with its promised date, and the rush request waiting for a
        // place with its own date (Astra's second review, 5.2).
        const mismatch = sampleMismatch(state, issuesOf(run), fixture);
        if (mismatch !== null) throw new StepProblem(`The sample desk doesn't match the sample: ${mismatch}. Remove sample data and create it again.`);
        return 1;
      }
    }
  }

  /**
   * What Remove leaves on purpose, in plain words (the safe cut): requests the sample may have made
   * but couldn't confirm, and the space, which the app never deletes.
   *
   * It never calls a space empty (Astra's third review, 3.7): the app searches as itself, so Jira's
   * issue security can hide requests from it, a request made moments ago can be missing from search,
   * and a lost reply can have left a request it never recorded. It says only what it checked, and
   * that a Jira admin must check the space before deleting it.
   */
  async function leftBehindBy(runId: string, space: ReturnType<typeof spaceOf>): Promise<string[]> {
    // Every row of the run, removed ones too: an earlier Remove call may have closed its issue rows.
    const rows = await deps.tables.seed_registry.find({ run_id: runId });
    const run: Run = { runId, rows };
    const where = space === null ? 'the sample space' : space.projectKey;
    const notes: string[] = [];
    for (const { request } of unconfirmedOf(run)) {
      notes.push(
        `Jira didn't confirm whether the sample made "${request.summary}", so the app left it alone. If ${where} has a request with that title that nobody needs, a Jira admin can delete it.`,
      );
    }
    if (space?.made === true) {
      const key = space.projectKey;
      const check = adminCheck(key);
      // Jira's search can still list requests deleted moments ago (its lag, seen on the demo site,
      // 13 and 14 Dec), so every request this run recorded making is left out of the count.
      const recorded = new Set(ofKind(run, 'issue').map((row) => row.object_id.split(':')[1]));
      const left = await requestsLeftIn(deps.jira, key, recorded.size + 50);
      const gone = `The requests the sample recorded making in ${key} are gone.`;
      if (!left.ok) notes.push(`${gone} The app couldn't search ${key} for anything else, so it left the space in place. ${check}`);
      else {
        const others = left.data.issueIds.filter((id) => !recorded.has(id)).length;
        if (others === 0 && !left.data.more) notes.push(`${gone} The app found no other requests it can see in ${key}, and left the space in place. ${check}`);
        else {
          const count = left.data.more ? `${others} or more requests` : others === 1 ? '1 request' : `${others} requests`;
          // Neutral on purpose: an unconfirmed sample request (named above) may be among them.
          const maybe = notes.length > 0 ? " Some of them may be the sample's own unconfirmed requests named above." : '';
          notes.push(`${gone} The sample space ${key} still has ${count}, so it was left as it is.${maybe} ${check}`);
        }
      }
    }
    if (space === null) {
      // A space whose reply was lost: a key this run saw free and tried, there now under the sample's name.
      const liveRun = { runId, rows: live(rows) };
      const taken = new Set(ofKind(liveRun, 'space-key-taken').map((row) => row.object_id));
      for (const row of [...ofKind(liveRun, 'space-key'), ...ofKind(liveRun, 'space-key-free')].filter((tried) => !taken.has(tried.object_id))) {
        const there = await spaceByKey(deps.jira, row.object_id);
        if (there.ok && there.data !== null && there.data.name === spaceName(row.object_id)) {
          notes.push(`Jira may have made the sample space ${row.object_id} without confirming it. ${adminCheck(row.object_id)}`);
        }
      }
    }
    return notes;
  }

  return {
    async getStartState(_request, caller) {
      const admin = await deps.rights.isJiraAdmin(caller);
      const list = await listServiceDesks(deps.jira, 'user');
      if (!list.ok) return err('FAILED', "Couldn't read the service spaces from Jira. Try again.");
      const spaces: ServiceSpace[] = [];
      for (const space of list.data) {
        // One row lookup per space, not a whole desk load (from T-207's version).
        const desk = (await deps.tables.desks.find({ project_id: space.projectId }, { limit: 1 }))[0];
        spaces.push({ projectId: space.projectId, projectKey: space.projectKey, name: space.projectName, deskId: desk?.desk_id ?? null });
      }
      const run = await activeRun(deps.tables);
      const sample = run === null ? null : stateOf(run);
      return ok({
        viewer: { accountId: caller.accountId, canView: admin === true, canAct: admin === true, isAdmin: admin === true },
        canCreateSpace: admin === true,
        spaces,
        sample,
        tour: run !== null && sample?.done === true ? await tourOf(deps.tables, run) : null,
      });
    },

    async seedSampleDesk({ runId, space, preset }, caller) {
      if (typeof runId !== 'string' || runId === '' || runId.length > 64) return err('INVALID_INPUT', 'Start the sample desk again.');
      // `existing` is still accepted from a screen carrying on an unfinished run (the run keeps its own space).
      if (space?.kind !== 'create' && !(space?.kind === 'existing' && typeof space.projectId === 'string')) return err('INVALID_INPUT', 'Start the sample desk again.');
      if (preset !== undefined && !isSamplePreset(preset)) return err('INVALID_INPUT', 'Pick one of the sample desks offered.');
      // An unfinished run carries on, whatever runId the screen sends (review L1-16); a finished one stays.
      const active = await activeRun(deps.tables);
      if (active !== null && active.runId !== runId && stateOf(active).done) {
        return err('INVALID_INPUT', 'The sample desk is already set up. Remove sample data first to make it again.');
      }
      let run = active ?? { runId, rows: [] };
      if (run.rows.length === 0) {
        // The safe cut: a new sample always gets its own new space (Astra's final review, finding 1).
        if (space.kind !== 'create') return err('INVALID_INPUT', 'The sample desk always gets its own new service space. Create it in a new space.');
        await record(runId, 'start', 'run', 'create');
        await record(runId, 'start', 'preset', preset ?? 'legal');
        run = await runById(deps.tables, runId);
      }
      const where: typeof space = (ofKind(run, 'run')[0]?.object_id ?? 'create') === 'create' ? { kind: 'create' } : { kind: 'existing', projectId: ofKind(run, 'run')[0].object_id.slice('existing:'.length) };
      const step = stateOf(run).nextStep;
      if (step === null) return ok(stateOf(run));
      // An older run in an existing space is only removed, never carried on.
      if (where.kind === 'existing') return ok(stateOf(run, { step, problem: NOT_IN_EXISTING }));
      try {
        const count = await runStep(run, step, where, caller);
        if (count !== null) await record(run.runId, step, 'step', `${step}:${count}`);
        return ok(stateOf(await runById(deps.tables, run.runId)));
      } catch (error) {
        const problem = error instanceof StepProblem ? error.message : STEP_PROBLEM;
        console.error(`[sample] step ${step} failed:`, error instanceof StepProblem ? 'refused' : error instanceof Error ? error.name : typeof error);
        return ok(stateOf(await runById(deps.tables, run.runId), { step, problem }));
      }
    },

    async removeSampleData(_request, caller) {
      const run = await activeRun(deps.tables);
      if (run === null) return ok({ done: true, removed: 0, remaining: 0, problems: [] });
      const until = deps.clock() + STEP_BUDGET_MS;
      const problems: string[] = [];
      let removed = 0;
      const gone = async (row: RegistryRow) => {
        await deps.tables.seed_registry.update({ registry_id: row.registry_id }, { removed_at: deps.now() });
      };
      const space = spaceOf(run);
      // 1. The desk: detached from its space, so the space shows no desk and can have a new one.
      for (const row of ofKind(run, 'desk')) {
        await deps.tables.desks.update({ desk_id: row.object_id }, { project_id: detachedId(row.object_id), project_key: DETACHED_KEY });
        // What wave 2 kept about the sample's requests was sample data too: its promise history (D), the
        // messages to customers (B), picked dates (E) and the Automation action's answers (J). Found by
        // the wave 2 end-to-end test. Read the requests first: the desk's rows are kept, its issues listed.
        const sampleIssues = (await deps.tables.requests.find({ desk_id: row.object_id })).map((request) => request.issue_id);
        const always = '9999-12-31T23:59:59.999Z';
        await deps.tables.promise_ledger.removeBefore({ desk_id: row.object_id }, { column: 'updated_at', value: always });
        await deps.tables.customer_messages.removeBefore({ desk_id: row.object_id }, { column: 'updated_at', value: always });
        await deps.tables.slot_offers.removeBefore({ desk_id: row.object_id }, { column: 'created_at', value: always });
        await deps.tables.slot_picks.removeBefore({ desk_id: row.object_id }, { column: 'picked_at', value: always });
        for (const issueId of sampleIssues) {
          await deps.tables.automation_results.removeBefore({ issue_id: issueId }, { column: 'created_at', value: always });
          // The text of drafts a lead or Rovo replaced (L6's table; a working table since 14 Dec, coord).
          await deps.tables.customer_message_drafts.removeBefore({ issue_id: issueId }, { column: 'replaced_at', value: always });
        }
        await gone(row);
        removed += 1;
      }
      // 2. The requests the run recorded making, by their recorded IDs: nothing else (the safe cut).
      for (const row of ofKind(run, 'issue')) {
        if (deps.clock() > until) break;
        const [, issueId, key] = row.object_id.split(':');
        const deleted = await deleteIssue(deps.jira, issueId);
        if (deleted.ok || deleted.error.kind === 'not-found') {
          await gone(row);
          removed += 1;
        } else problems.push(`Couldn't remove ${key}.`);
      }
      const after = await runById(deps.tables, run.runId);
      const made = after.rows.filter((row) => ['issue', 'desk'].includes(row.object_kind));
      // A problem that will happen again ends the loop instead of spinning (the screen calls up to 50 times).
      if (made.length > 0 || problems.length > 0) return ok({ done: problems.length > 0, removed, remaining: made.length, problems });
      // 3. Nothing recorded is left. Say plainly what stays, then close the run.
      const leftBehind = await leftBehindBy(run.runId, space);
      for (const row of after.rows) await gone(row);
      void caller;
      return ok({ done: true, removed, remaining: 0, problems, leftBehind });
    },

  };
}

/**
 * A sample desk that Remove detached keeps its history rows (append-only tables) but belongs to no
 * space. Every lookup by space or request key must skip it (found on the demo site, 13 Dec: an old
 * detached desk hid the live one from the tools).
 */
export { DETACHED_PREFIX, isDetachedDesk } from '../desk/membership';
export const DETACHED_KEY = 'REMOVED';
export const detachedId = (deskId: string): string => `${DETACHED_PREFIX}${deskId.slice(-20)}`;

/**
 * How the finished desk differs from the fixture, in a few plain words, or `null` when it is exactly
 * the sample: the recorded requests in the fixture's order, each promised on its fixture date, and the
 * rush request on the desk, unplaced, promised on its own date.
 */
function sampleMismatch(
  state: Pick<DeskState, 'order' | 'requests' | 'clock' | 'teams' | 'reviewers' | 'absences' | 'holidays'>,
  issues: ReadonlyMap<string, { issueId: string }>,
  fixture: SampleFixture,
): string | null {
  // The story is told on the sample's own day (Astra's third review, 5.2).
  const sampleDay = `${formatDay(fixture.today)} ${fixture.today.slice(0, 4)}`;
  if (state.clock.mode !== 'frozen' || state.clock.today !== fixture.today) return `its date is not the sample's ${sampleDay}`;
  const byId = new Map(state.requests.map((request) => [request.id, request]));
  const teamName = new Map(state.teams.map((team) => [team.id, team.name]));
  const reviewerName = new Map(state.reviewers.map((reviewer) => [reviewer.id, reviewer.displayName]));
  // Each step as the sample gives it: its team, its size, and the one reviewer who must do it.
  const stepsMatch = (onDesk: (typeof state.requests)[number] | undefined, request: FixtureRequest): boolean => {
    const steps = onDesk?.steps ?? [];
    return (
      steps.length === request.steps.length &&
      request.steps.every((want, index) => {
        const have = steps[index];
        return (
          have.team !== null &&
          teamName.get(have.team) === want.team &&
          have.daysTotal === want.days &&
          have.daysRemaining === want.days &&
          (have.reviewer === null ? want.reviewer === undefined : reviewerName.get(have.reviewer) === want.reviewer)
        );
      })
    );
  };
  for (const [index, request] of fixture.requests.entries()) {
    const issueId = issues.get(request.id)?.issueId;
    if (issueId === undefined) return `"${request.summary}" was not made`;
    if (state.order[index] !== issueId) return `"${request.summary}" is not in place ${index + 1} of the queue`;
    if (byId.get(issueId)?.promisedDate !== request.deadline) return `"${request.summary}" has a different promised date`;
    if (!stepsMatch(byId.get(issueId), request)) return `"${request.summary}" has different review steps`;
  }
  const rushId = issues.get(fixture.rush.id)?.issueId;
  const rush = rushId === undefined ? undefined : byId.get(rushId);
  if (rush === undefined) return `the rush request "${fixture.rush.summary}" is not on the desk`;
  if (rush.state !== 'unplaced') return `the rush request "${fixture.rush.summary}" already has a place`;
  if (rush.promisedDate !== fixture.rush.deadline) return `the rush request "${fixture.rush.summary}" has a different promised date`;
  if (!stepsMatch(rush, fixture.rush)) return `the rush request "${fixture.rush.summary}" has different review steps`;
  // The days away and holidays the story turns on (Maya's day away moves the fairest place).
  for (const absence of fixture.absences) {
    const recorded = state.absences.some((known) => reviewerName.get(known.reviewer) === absence.reviewer && known.from <= absence.date && absence.date <= known.to);
    if (!recorded) return `${absence.reviewer}'s day away on ${formatDay(absence.date)} is not recorded`;
  }
  for (const holiday of fixture.holidays) {
    if (!state.holidays.some((known) => known.date === holiday.date)) return `the holiday on ${formatDay(holiday.date)} is not recorded`;
  }
  return null;
}

/** A problem a step reports in plain words. */
class StepProblem extends Error {}

/**
 * The queue job: makes the space for a run, trying the next free key if one is taken. Each key is
 * checked free and recorded for the run before Jira is asked, so a space whose reply was lost is
 * found and adopted, not followed by a second one; a key that was already taken is never adopted,
 * even under the sample's name (an earlier sample's space keeps it); and a job for a run that was
 * removed meanwhile makes nothing (coord's review, b; Astra's second review, 5.2).
 */
export async function buildSampleSpace(deps: Pick<SampleDeps, 'tables' | 'jira' | 'now' | 'newId'>, job: SpaceJob): Promise<void> {
  const run = await runById(deps.tables, job.runId);
  if (ofKind(run, 'run').length === 0) return; // removed, or never started: nothing to make
  if (ofKind(run, 'project').length > 0) return;
  const note = async (kind: Kind, objectId: string) => {
    await deps.tables.seed_registry.insert({
      registry_id: deps.newId('seed'),
      run_id: job.runId,
      step: 'space',
      object_kind: kind,
      object_id: objectId.slice(0, 128),
      created_at: deps.now(),
      removed_at: null,
    });
  };
  // A key counts as this run's only if the run saw it free just before asking Jira for it. A space
  // found on any other key is never adopted, whatever its name: an earlier sample's space, kept after
  // Remove, has the same predictable name (Astra's second review, 5.2).
  const checkedFree = new Set(ofKind(run, 'space-key-free').map((row) => row.object_id));
  const taken = new Set(ofKind(run, 'space-key-taken').map((row) => row.object_id));
  const unchecked = async (): Promise<void> => note('space-problem', "Couldn't check which sample space keys are free. Try again.");
  for (const key of SPACE_KEYS) {
    if (taken.has(key)) continue;
    const there = await spaceByKey(deps.jira, key);
    if (!there.ok) return unchecked();
    if (checkedFree.has(key)) {
      // Free when this run tried it, there now under the sample's name: only this run's call made it
      // (space jobs run one at a time per site).
      if (there.data !== null && there.data.name === spaceName(key)) {
        await note('project', `${there.data.projectId}:${key}`);
        return;
      }
      if (there.data !== null) continue;
    } else {
      if (there.data !== null) continue; // someone else's, or an earlier sample's: never ours
      await note('space-key-free', key);
    }
    const created = await createSpace(deps.jira, key, job.leadAccountId);
    if (created.ok) {
      // Recorded even if the run was removed meanwhile: the app never deletes a space, so the record
      // keeps it on Get started, where Remove says it is there for a Jira admin to delete.
      await note('project', `${created.data.projectId}:${created.data.projectKey}`);
      return;
    }
    // A taken key or name answers 400: try the next key, and never take this one for ours later.
    if (created.error.kind === 'bad-request') {
      await note('space-key-taken', key);
      continue;
    }
    // A lost reply may also land here: the key was free a moment ago, so a space there now is ours.
    const after = await spaceByKey(deps.jira, key);
    if (after.ok && after.data !== null && after.data.name === spaceName(key)) {
      await note('project', `${after.data.projectId}:${key}`);
      return;
    }
    console.error('[sample] space not created:', created.error.kind, created.error.status);
    await note('space-problem', created.error.kind === 'forbidden' ? 'Only a Jira admin can create the sample space.' : STEP_PROBLEM);
    return;
  }
  await note('space-problem', 'Every sample space key (HQSA to HQSZ) is taken. Ask a Jira admin to delete old sample spaces, then try again.');
}

/** The sample services for `LIVE.services`, built on first use. */
export function liveSampleServices(): ServiceTable {
  const build = async (): Promise<ServiceTable> => {
    const [{ forgeTransport, jiraClient }, { forgeRunner }, { sqlTables }, { jiraRights }, { randomUUID }] = await Promise.all([
      import('../../jira/client'),
      import('../../store/sql'),
      import('../../store/tables'),
      import('../access'),
      import('node:crypto'),
    ]);
    const jira = jiraClient(await forgeTransport());
    return sampleService({
      tables: sqlTables(await forgeRunner()),
      jira,
      rights: jiraRights(jira),
      now: () => new Date().toISOString(),
      newId: (prefix) => `${prefix}-${randomUUID()}`,
      enqueueSpace: forgeEnqueueSpace,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      clock: () => Date.now(),
    });
  };
  return Object.fromEntries(
    SAMPLE_RESOLVERS.map((name) => [
      name,
      async (request: unknown, caller: Caller) => {
        const { withStore, cachedReadiness, forgeMigrationRunner, forgeSetupMarker, queueMigrations } = await import('../../store/migrations');
        const runner = await forgeMigrationRunner();
        const services = await build();
        const service = services[name] as (request: unknown, caller: Caller) => Promise<unknown>;
        // Storage not set up yet answers SETTING_UP and starts the migrations, as the desk services do.
        return withStore(
          () => service(request, caller),
          () => {
            return queueMigrations();
          },
          // Dated from when the migrations pending now were first seen (coord, 14 Dec).
          cachedReadiness(runner, undefined, await forgeSetupMarker()),
        );
      },
    ]),
  ) as ServiceTable;
}

/** The concurrency key for space jobs: one at a time per site, apart from the mirror's per-desk keys. */
export const SAMPLE_CONCURRENCY_KEY = 'hq-sample';

/** The space job rides the app's one queue (hq-mirror); the consumer tells it apart by `kind`. */
async function forgeEnqueueSpace(job: SpaceJob): Promise<void> {
  const [{ Queue }, { MIRROR_QUEUE_KEY }] = await Promise.all([import('@forge/events'), import('../decisions/queue')]);
  await new Queue({ key: MIRROR_QUEUE_KEY }).push({ body: job, concurrency: { key: SAMPLE_CONCURRENCY_KEY, limit: 1 } });
}

/** The space job's dependencies on the real store and Jira, for the consumer. */
export async function liveSpaceDeps(): Promise<Pick<SampleDeps, 'tables' | 'jira' | 'now' | 'newId'>> {
  const [{ forgeTransport, jiraClient }, { forgeRunner }, { sqlTables }, { randomUUID }] = await Promise.all([
    import('../../jira/client'),
    import('../../store/sql'),
    import('../../store/tables'),
    import('node:crypto'),
  ]);
  return { tables: sqlTables(await forgeRunner()), jira: jiraClient(await forgeTransport()), now: () => new Date().toISOString(), newId: (prefix) => `${prefix}-${randomUUID()}` };
}

export const SAMPLE_RESOLVERS = ['getStartState', 'seedSampleDesk', 'removeSampleData'] as const;
