/**
 * The sample desk (plan T-208) on the in-memory store and a fake Jira that behaves like a small
 * site: spaces, requests with labels and due dates, taken keys refused, deletes.
 */
import { samplePromiseHistory } from '../../shared/dashboard-figures';
import { dashboardService } from '../../src/services/dashboard/service';
import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { deskService } from '../../src/services/desk/service';
import { loadDesk } from '../../src/services/desk/store';
import { FIXTURE, FIXTURES, SAMPLE_LABEL, spaceName } from '../../src/services/sample/fixture';
import { buildSampleSpace, sampleService, type SpaceJob } from '../../src/services/sample/service';
import { createFakeJira, type FakeCall } from '../mocks/fake-jira';
import { createMemoryTables, rowOf } from '../mocks/memory-tables';

const ADMIN: Caller = { accountId: 'admin-1', accountType: 'licensed', extension: {} };

interface Project {
  id: string;
  key: string;
  name: string;
  deskId: string;
}

interface Issue {
  id: string;
  key: string;
  projectId: string;
  summary: string;
  duedate: string | null;
  labels: string[];
}

type Lose = 'project' | 'request' | 'label';

function site(options: { requiredExtra?: { fieldId: string; type: string }; createStatus?: number; queueRuns?: boolean; loseReplyOnce?: Lose[]; clockStep?: number; searchLag?: number; hideMiddle?: number; deletedStayInSearch?: boolean; oldSpaces?: string[]; failCreateOnce?: string[]; refuseRequestOnce?: number; staleDueDates?: boolean } = {}) {
  // Each name here: the first such call does its work in Jira, but the reply is lost (500).
  const lose = new Set<Lose>(options.loseReplyOnce ?? []);
  const lost = (name: Lose) => (lose.delete(name) ? { status: 500, body: { errorMessages: ['lost'] } } : null);
  const projects: Project[] = [{ id: '20000', key: 'CLSD', name: 'Legal service desk', deskId: '7' }];
  // Sample spaces an earlier run left in place (Remove never deletes a space), under the sample's names.
  for (const [index, key] of (options.oldSpaces ?? []).entries()) projects.push({ id: String(29000 + index), key, name: spaceName(key), deskId: String(900 + index) });
  // Each key here: the first try to create it fails outright (a 500, nothing made), as an interrupted job.
  const failCreate = new Set(options.failCreateOnce ?? []);
  const issues: Issue[] = [{ id: '30000', key: 'CLSD-1', projectId: '20000', summary: 'A real request', duedate: null, labels: [] }];
  let nextId = 1;
  const jira = createFakeJira();
  const body = (call: FakeCall) => call.body as Record<string, unknown>;
  jira.on('POST', /\/rest\/api\/3\/project$/, (call) => {
    if (options.createStatus) return { status: options.createStatus, body: {} };
    const { key, name } = body(call) as { key: string; name: string };
    if (failCreate.delete(key)) return { status: 500, body: { errorMessages: ['interrupted'] } };
    if (projects.some((project) => project.key === key || project.name === name)) return { status: 400, body: { errors: { projectKey: 'taken' } } };
    const project = { id: String(21000 + nextId++), key, name, deskId: String(100 + nextId) };
    projects.push(project);
    return lost('project') ?? { status: 201, body: { id: Number(project.id), key } };
  });
  jira.on('DELETE', /\/rest\/api\/3\/project\/\d+\?enableUndo=false$/, (call) => {
    const id = call.path.match(/project\/(\d+)/)![1];
    const index = projects.findIndex((project) => project.id === id);
    if (index < 0) return { status: 404 };
    projects.splice(index, 1);
    for (let i = issues.length - 1; i >= 0; i -= 1) if (issues[i].projectId === id) issues.splice(i, 1);
    return { status: 204 };
  });
  jira.on('GET', /servicedesk\?/, () => ({
    status: 200,
    body: { values: projects.map((project) => ({ id: project.deskId, projectId: project.id, projectKey: project.key, projectName: project.name })), isLastPage: true },
  }));
  jira.on('GET', /requesttype\?/, { status: 200, body: { values: [{ id: '55', name: 'Request a contract review' }] } });
  jira.on('GET', /requesttype\/55\/field$/, {
    status: 200,
    body: {
      requestTypeFields: [
        { fieldId: 'summary', required: true, jiraSchema: { type: 'string' } },
        { fieldId: 'description', required: true, jiraSchema: { type: 'string' } },
        { fieldId: 'customfield_10100', required: true, jiraSchema: { type: 'date' } },
        ...(options.requiredExtra ? [{ fieldId: options.requiredExtra.fieldId, required: true, jiraSchema: { type: options.requiredExtra.type } }] : []),
      ],
    },
  });
  // With `refuseRequestOnce`, the first request Jira is asked to make is refused with that status: nothing made.
  let refuseRequest = options.refuseRequestOnce ?? 0;
  jira.on('POST', /\/rest\/servicedeskapi\/request$/, (call) => {
    if (refuseRequest > 0) {
      const status = refuseRequest;
      refuseRequest = 0;
      return { status, body: { errorMessage: 'refused' } };
    }
    const { serviceDeskId, requestFieldValues } = body(call) as { serviceDeskId: string; requestFieldValues: { summary: string } };
    const project = projects.find((candidate) => candidate.deskId === serviceDeskId)!;
    const count = issues.filter((issue) => issue.projectId === project.id).length + 1;
    const issue = { id: String(40000 + nextId++), key: `${project.key}-${count + 1}`, projectId: project.id, summary: requestFieldValues.summary, duedate: null, labels: [] };
    issues.push(issue);
    return lost('request') ?? { status: 201, body: { issueId: issue.id, issueKey: issue.key } };
  });
  jira.on('PUT', /\/rest\/api\/3\/issue\/[A-Z]+-\d+$/, (call) => {
    const key = call.path.split('/').pop()!;
    const issue = issues.find((candidate) => candidate.key === key);
    if (!issue) return { status: 404 };
    const failed = lost('label');
    if (failed) return failed; // this one fails outright: nothing written
    const fields = (body(call) as { fields: { duedate: string; labels: string[] } }).fields;
    Object.assign(issue, { duedate: fields.duedate, labels: fields.labels });
    return { status: 204 };
  });
  jira.on('DELETE', /\/rest\/api\/3\/issue\/\d+$/, (call) => {
    const id = call.path.split('/').pop()!;
    const index = issues.findIndex((issue) => issue.id === id);
    if (index < 0) return { status: 404 };
    const [deleted] = issues.splice(index, 1);
    if (options.deletedStayInSearch) ghosts.push(deleted);
    return { status: 204 };
  });
  // Jira's search can also keep returning requests deleted moments ago: with `deletedStayInSearch`,
  // a project-wide search still lists every deleted request.
  const ghosts: Issue[] = [];
  // Jira's search can miss requests made moments ago (seen on the demo site, 13 Dec): with
  // `searchLag`, the first N searches leave out the newest request.
  let lagging = options.searchLag ?? 0;
  let hidingMiddle = options.hideMiddle ?? 0;
  // With `staleDueDates`, Jira's search shows no due date for a request until a search names it in
  // `reconcileIssues` (its index hasn't caught up with the date written to it).
  const fresh = new Set<string>();
  // The desk's queue JQL: this space's requests with the sample label, oldest first.
  jira.on('POST', /search\/jql$/, (call) => {
    const jql = String(body(call).jql);
    // A search by ID (the check of which requests the caller can open) finds each one Jira holds.
    if (jql.startsWith('id in')) {
      const byId = issues.filter((issue) => jql.includes(`"${issue.id}"`));
      return { status: 200, body: { issues: byId.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary } })), isLast: true } };
    }
    const key = jql.match(/project = "?([A-Z]+)"?/)?.[1];
    const project = projects.find((candidate) => candidate.key === key);
    let found = [...issues, ...ghosts].filter((issue) => issue.projectId === project?.id && (!jql.includes(SAMPLE_LABEL) || issue.labels.includes(SAMPLE_LABEL)));
    if (lagging > 0 && jql.includes(SAMPLE_LABEL) && found.length >= FIXTURE.requests.length) {
      lagging -= 1;
      found = found.slice(0, -1);
    }
    // With `hideMiddle`, the first N label searches leave out a request from the middle, as the demo
    // site's search did on 14 Dec (HQSA-10 came back after the ones made after it).
    const middle = FIXTURE.requests[9]?.summary;
    if (hidingMiddle > 0 && jql.includes('resolution = EMPTY') && found.some((issue) => issue.summary === middle)) {
      hidingMiddle -= 1;
      found = found.filter((issue) => issue.summary !== middle);
    }
    for (const id of (body(call) as { reconcileIssues?: number[] }).reconcileIssues ?? []) fresh.add(String(id));
    const dueOf = (issue: Issue) => (options.staleDueDates && !fresh.has(issue.id) ? null : issue.duedate);
    return { status: 200, body: { issues: found.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: dueOf(issue), project: { id: issue.projectId } } })), isLast: true } };
  });
  jira.on('GET', /\/rest\/api\/3\/project\/[A-Z]+$/, (call) => {
    const project = projects.find((candidate) => candidate.key === call.path.split('/').pop());
    return project ? { status: 200, body: { id: project.id, key: project.key, name: project.name } } : { status: 404 };
  });
  jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: ADMIN.accountId, displayName: 'Ada Admin', timeZone: 'UTC' } });
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [] } });

  const db = createMemoryTables();
  const rights: RightsSource = {
    inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }),
    isJiraAdmin: async () => true,
    canSeeRequest: async () => false,
  };
  let now = Date.parse('2026-12-13T09:00:00.000Z');
  let ids = 0;
  const client = jiraClient(jira, { sleep: async () => undefined });
  const base = { tables: db, jira: client, now: () => new Date((now += 1000)).toISOString(), newId: (prefix: string) => `${prefix}-${(ids += 1)}` };
  const pushed: SpaceJob[] = [];
  const services = sampleService({
    ...base,
    rights,
    // Like the queue: the job runs (here at once, unless the test holds it).
    enqueueSpace: async (job) => {
      pushed.push(job);
      if (options.queueRuns !== false) await buildSampleSpace(base, job);
    },
    sleep: async (ms) => {
      now += ms;
    },
    clock: () => (now += options.clockStep ?? 0),
  });
  const desks = deskService({ ...base, rights });
  const call = async <K extends ResolverName>(name: K, request?: unknown): Promise<ResultOf<K>> =>
    (services[name] ?? desks[name])!(request as never, ADMIN) as Promise<ResultOf<K>>;
  return { jira, db, projects, issues, pushed, call, base, advance: (ms: number) => (now += ms) };
}

type Site = ReturnType<typeof site>;

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

async function seed(s: Site, runId = 'run-1', space: unknown = { kind: 'create' }, preset?: string) {
  let state;
  for (let call = 0; call < 20; call += 1) {
    state = unwrap(await s.call('seedSampleDesk', { runId, space, ...(preset === undefined ? {} : { preset }) }));
    if (state.done || state.steps.some((step) => step.status === 'failed')) return state;
  }
  return state!;
}

async function remove(s: Site) {
  let total = 0;
  for (let call = 0; call < 50; call += 1) {
    const result = unwrap(await s.call('removeSampleData'));
    total += result.removed;
    if (result.done) return { ...result, total };
  }
  throw new Error('remove never finished');
}

const posts = (s: Site, pattern: RegExp) => s.jira.calls.filter((call) => call.method === 'POST' && pattern.test(call.path)).length;

describe('sample desk (T-208)', () => {
  it('builds the whole sample desk in a new space, step by step', async () => {
    const s = site();
    const state = await seed(s);
    expect(state.done).toBe(true);
    expect(state.steps.map((step) => step.status)).toEqual(['done', 'done', 'done', 'done', 'done', 'done', 'done']);
    expect(state.projectKey).toBe('HQSA');
    expect(state.deskId).not.toBeNull();
    // The legal and privacy desk is the default (and the video's).
    expect(state.preset).toBe('legal');

    // In Jira: one space, 19 requests, each labelled with its promised date.
    expect(posts(s, /\/project$/)).toBe(1);
    const made = s.issues.filter((issue) => issue.projectId === state.projectId);
    expect(made).toHaveLength(FIXTURE.requests.length + 1);
    for (const issue of made) expect(issue.labels).toEqual([SAMPLE_LABEL]);
    const globex = made.find((issue) => issue.summary === 'Globex - Data sharing agreement')!;
    expect(globex.duedate).toBe('2027-01-06');

    // In the app: the desk on a frozen Monday, the queue in the fixture's order, the rush unplaced.
    const desk = await loadDesk(s.db, { deskId: state.deskId! });
    if (desk.kind !== 'desk') throw new Error('no desk');
    expect(desk.state.isSample).toBe(true);
    expect(desk.state.clock).toMatchObject({ mode: 'frozen', today: '2027-01-04' });
    expect(desk.state.teams.map((team) => team.name)).toEqual(['Legal', 'Privacy', 'Security', 'Finance']);
    expect(desk.state.reviewers.map((reviewer) => reviewer.displayName)).toEqual(FIXTURE.reviewers.map((reviewer) => reviewer.id));
    expect(desk.state.absences).toHaveLength(FIXTURE.absences.length);
    expect(desk.state.holidays.map((holiday) => holiday.date)).toEqual(['2027-01-18']);
    const titles = desk.state.order.map((id) => desk.state.requests.find((request) => request.id === id)!.title);
    expect(titles).toEqual(FIXTURE.requests.map((request) => request.summary));
    const rush = desk.state.requests.find((request) => request.title === FIXTURE.rush.summary)!;
    expect(rush.state).toBe('unplaced');
    expect(rush.steps).toHaveLength(2);

    // The story's first line, on the desk the seed built: Globex is promised Wednesday and finishes Tuesday.
    const view = unwrap(await s.call('getDesk', { projectId: state.projectId }));
    const row = view.requests.find((request) => request.title === globex.summary)!;
    expect(row).toMatchObject({ promisedDate: '2027-01-06', earliestFinish: '2027-01-05', late: false });
    expect(view.requests.filter((request) => request.state === 'open').every((request) => request.late === false)).toBe(true);

    // Wave 2, D: twelve weeks of sample promise history, so the dashboard has a record to show, marked as sample.
    const ledger = await s.db.promise_ledger.find({ desk_id: state.deskId! });
    expect(ledger.filter((row) => row.issue_id.startsWith('sample-history-'))).toHaveLength(samplePromiseHistory('2027-01-04').length);
    // And each sample request's first promise, written when it arrived on the desk (review of D, MUST 1).
    const arrived = ledger.filter((row) => !row.issue_id.startsWith('sample-history-'));
    expect(arrived).toHaveLength(FIXTURE.requests.length + 1);
    expect(arrived.find((row) => row.issue_id === globex.id)?.first_promised).toBe('2027-01-06');
    const board = unwrap(await dashboardService({ tables: s.db, rights: { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: false }), isJiraAdmin: async () => false, canSeeRequest: async () => false }, now: () => '2027-01-04T09:00:00.000Z' }).getDashboard!({ deskId: state.deskId! }, ADMIN));
    expect(board).toMatchObject({ isSample: true, record: { state: 'ready' } });
  });

  it('builds the IT change desk when asked: its own teams, requests and rush, the same labels, and Remove leaves nothing', async () => {
    const s = site();
    const it = FIXTURES.it;
    const state = await seed(s, 'run-1', { kind: 'create' }, 'it');
    expect(state).toMatchObject({ done: true, preset: 'it' });
    const made = s.issues.filter((issue) => issue.projectId === state.projectId);
    expect(made.map((issue) => issue.summary).sort()).toEqual([...it.requests, it.rush].map((request) => request.summary).sort());
    for (const issue of made) expect(issue.labels).toEqual([SAMPLE_LABEL]);
    const desk = await loadDesk(s.db, { deskId: state.deskId! });
    if (desk.kind !== 'desk') throw new Error('no desk');
    expect(desk.state.teams.map((team) => team.name)).toEqual(['Security', 'Ops', 'Network', 'Change Advisory']);
    expect(desk.state.reviewers.map((reviewer) => reviewer.displayName)).toEqual(it.reviewers.map((reviewer) => reviewer.id));
    expect(desk.state.absences).toHaveLength(it.absences.length);
    const rush = desk.state.requests.find((request) => request.title === it.rush.summary)!;
    expect(rush.state).toBe('unplaced');
    // Beat 1 of its story, on the desk the seed built: the migration is promised Wednesday and finishes Tuesday.
    const view = unwrap(await s.call('getDesk', { projectId: state.projectId }));
    const migration = view.requests.find((request) => request.title === it.requests.find((candidate) => candidate.id === 'orders-db-migration')!.summary)!;
    expect(migration).toMatchObject({ promisedDate: '2027-01-06', earliestFinish: '2027-01-05', late: false });
    // Get started names the IT desk's own rush, not the legal desk's CEO office request (review of R-E).
    const start = unwrap(await s.call('getStartState'));
    const rushIssue = made.find((issue) => issue.summary === it.rush.summary)!;
    expect(start.tour).toMatchObject({ rushKey: rushIssue.key, rushTitle: it.rush.summary });
    const removed = await remove(s);
    expect(removed).toMatchObject({ done: true, remaining: 0, problems: [] });
    expect(s.issues.filter((issue) => issue.projectId === state.projectId)).toHaveLength(0);
  });

  it('a run keeps the desk it started with, whatever later calls ask for', async () => {
    const s = site();
    let state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' }, preset: 'it' }));
    for (let call = 0; call < 20 && !state.done; call += 1) state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' }, preset: 'legal' }));
    expect(state).toMatchObject({ done: true, preset: 'it' });
    expect(s.issues.some((issue) => issue.summary === FIXTURES.it.rush.summary)).toBe(true);
    expect(s.issues.some((issue) => issue.summary === FIXTURE.rush.summary)).toBe(false);
  });

  it('refuses a sample desk it does not know', async () => {
    const s = site();
    expect(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' }, preset: 'finance' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('carries on after an interrupted step without making a second space or a second request', async () => {
    const s = site();
    let state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
    expect(state.nextStep).toBe('team');
    // The screen reloads and sends a new runId: the unfinished run carries on (review L1-16).
    for (let call = 0; call < 20 && !state.done; call += 1) state = unwrap(await s.call('seedSampleDesk', { runId: 'run-2', space: { kind: 'create' } }));
    expect(state).toMatchObject({ done: true, runId: 'run-1' });
    expect(posts(s, /\/project$/)).toBe(1);
    expect(posts(s, /servicedeskapi\/request$/)).toBe(FIXTURE.requests.length + 1);
    // Asking again after it's done changes nothing.
    expect(unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } })).done).toBe(true);
    expect(posts(s, /servicedeskapi\/request$/)).toBe(FIXTURE.requests.length + 1);
  });

  it('waits for the queue to make the space, then carries on', async () => {
    const s = site({ queueRuns: false });
    const state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
    expect(state.steps[0].status).toBe('todo');
    expect(state.nextStep).toBe('space');
    expect(s.pushed).toHaveLength(1);
    // A second call while the job is still running doesn't push it again.
    unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
    expect(s.pushed).toHaveLength(1);
  });

  it('seed and remove twice: Remove takes every sample request, and the second run starts clean in its own new space', async () => {
    const s = site();
    for (const [runId, key] of [['run-1', 'HQSA'], ['run-2', 'HQSB']]) {
      const state = await seed(s, runId);
      expect(state).toMatchObject({ done: true, projectKey: key });
      const removed = await remove(s);
      expect(removed).toMatchObject({ done: true, remaining: 0, problems: [] });
      // Every sample request goes; the space stays for a Jira admin to check (the safe cut).
      expect(s.issues.map((issue) => issue.key)).toEqual(['CLSD-1']);
      expect(s.projects.map((project) => project.key)).toContain(key);
      expect(s.jira.calls.some((call) => call.method === 'DELETE' && /\/project\//.test(call.path))).toBe(false);
      expect(unwrap(await s.call('getStartState')).sample).toBeNull();
      const left = await s.db.seed_registry.find({ removed_at: null });
      expect(left).toHaveLength(0);
      // The sample promise history goes with it.
      expect(await s.db.promise_ledger.find({ desk_id: state.deskId! })).toHaveLength(0);
    }
  });

  it("Remove clears what wave 2 kept about the sample's requests (messages, picked dates, Automation answers), and nothing of another desk", async () => {
    const s = site();
    const state = await seed(s);
    const deskId = state.deskId!;
    const issueId = (await s.db.requests.find({ desk_id: deskId }))[0].issue_id;
    const at = '2027-01-04T09:00:00.000Z';
    for (const desk of [deskId, 'other-desk']) {
      const issue = desk === deskId ? issueId : '99999';
      expect(await s.db.customer_messages.insert(rowOf('customer_messages', { decision_id: `dec-${desk}`, issue_id: issue, desk_id: desk, draft_at: at, updated_at: at }))).toEqual({ ok: true });
      expect(await s.db.slot_offers.insert(rowOf('slot_offers', { token: `t-${desk}`, list_id: `l-${desk}`, issue_id: issue, desk_id: desk, created_at: at, expires_at: at }))).toEqual({ ok: true });
      expect(await s.db.slot_picks.insert(rowOf('slot_picks', { issue_id: issue, desk_id: desk, picked_at: at }))).toEqual({ ok: true });
      expect(await s.db.automation_results.insert(rowOf('automation_results', { issue_id: issue, fingerprint: 'f', created_at: at, expires_at: at }))).toEqual({ ok: true });
      // L6's replaced drafts (wave 2, B): the text of a draft a lead or Rovo replaced, kept by the request.
      expect(await s.db.customer_message_drafts.insert(rowOf('customer_message_drafts', { draft_id: `d-${desk}`, decision_id: `dec-${desk}`, issue_id: issue, saved_at: at, replaced_at: at }))).toEqual({ ok: true });
    }
    expect(await remove(s)).toMatchObject({ done: true, remaining: 0 });
    for (const table of ['customer_messages', 'slot_offers', 'slot_picks', 'automation_results', 'customer_message_drafts'] as const) {
      const left = s.db.dump(table) as Array<{ issue_id: string }>;
      expect(left.map((row) => row.issue_id), table).toEqual(['99999']);
    }
  });

  it('says in plain words when Jira refuses to make the space, and tries again on the next press', async () => {
    const s = site({ createStatus: 403 });
    const state = await seed(s);
    expect(state.steps[0]).toMatchObject({ status: 'failed', problem: 'Only a Jira admin can create the sample space.' });
    await seed(s);
    expect(s.pushed).toHaveLength(2);
  });

  it("names the required fields it can't fill instead of making half a request", async () => {
    const s = site({ requiredExtra: { fieldId: 'customfield_777', type: 'user' } });
    const state = await seed(s);
    const requests = state.steps.find((step) => step.name === 'requests')!;
    expect(requests).toMatchObject({ status: 'failed', problem: expect.stringContaining('customfield_777') });
    expect(posts(s, /servicedeskapi\/request$/)).toBe(0);
  });

  it('keeps a finished sample: a new run is refused until it is removed', async () => {
    const s = site();
    await seed(s, 'run-1');
    const again = await s.call('seedSampleDesk', { runId: 'run-9', space: { kind: 'create' } });
    expect(again).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('shows the spaces, which have desks, and the sample on Get started', async () => {
    const s = site();
    const before = unwrap(await s.call('getStartState'));
    expect(before).toMatchObject({ canCreateSpace: true, sample: null, viewer: { isAdmin: true } });
    expect(before.spaces).toEqual([{ projectId: '20000', projectKey: 'CLSD', name: 'Legal service desk', deskId: null }]);
    const state = await seed(s);
    const after = unwrap(await s.call('getStartState'));
    expect(after.sample).toMatchObject({ done: true, runId: 'run-1', deskId: state.deskId });
    expect(after.spaces.find((space) => space.projectKey === 'HQSA')?.deskId).toBe(state.deskId);
  });

  it('hardcodes no site URL, account ID or project key', async () => {
    const { readFileSync } = await import('node:fs');
    for (const file of ['fixture.ts', 'jira.ts', 'service.ts']) {
      const source = readFileSync(new URL(`../../src/services/sample/${file}`, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/atlassian\.net|CLSD|HQSPK|\b\d{6}:[0-9a-f-]{36}\b|5[0-9a-f]{23}/);
    }
  });

  describe("coord's review fixes (T-208)", () => {
    it('(a) a request whose reply was lost is made again, never looked for by title; the unconfirmed copy stays off the desk and Remove reports it', async () => {
      const s = site({ loseReplyOnce: ['request'] });
      // The lost reply shows as a failed step; "Try again" carries on.
      const first = await seed(s);
      expect(first.steps.find((step) => step.name === 'requests')?.status).toBe('failed');
      // The step says what really happened: Jira may have made it (Astra's second review, 5.2), not "Jira refused".
      const problem = first.steps.find((step) => step.name === 'requests')?.problem ?? '';
      expect(problem).toContain(`Jira didn't confirm whether it made "${FIXTURE.requests[0].summary}"`);
      expect(problem).not.toMatch(/refused/);
      // Before Try again nothing has been made again, and the state says so.
      expect(first.unconfirmed).toEqual([{ title: FIXTURE.requests[0].summary, madeAgain: false }]);
      const state = await seed(s);
      expect(state.done).toBe(true);
      // The finished desk still names the possible leftover, so Get started can warn about it.
      expect(state.unconfirmed).toEqual([{ title: FIXTURE.requests[0].summary, madeAgain: true }]);
      const inSpace = s.issues.filter((issue) => issue.projectId === state.projectId);
      // One unconfirmed copy, unlabelled, so the desk never reads it; every sample request labelled once.
      expect(inSpace).toHaveLength(FIXTURE.requests.length + 2);
      const labelled = inSpace.filter((issue) => issue.labels.includes(SAMPLE_LABEL));
      expect(labelled).toHaveLength(FIXTURE.requests.length + 1);
      expect(new Set(labelled.map((issue) => issue.summary)).size).toBe(labelled.length);
      expect(s.jira.calls.some((call) => call.method === 'POST' && /search\/jql$/.test(call.path) && /summary ~/.test(String((call.body as { jql?: string }).jql)))).toBe(false);
      const removed = await remove(s);
      const left = s.issues.filter((issue) => issue.projectId === state.projectId);
      expect(left.map((issue) => issue.summary)).toEqual([FIXTURE.requests[0].summary]);
      expect((removed.leftBehind ?? []).join(' ')).toContain(FIXTURE.requests[0].summary);
    });

    for (const status of [400, 401, 403]) {
      it(`a request Jira refuses (${status}) made nothing: no "may have been made twice" before or after Try again, and Remove says nothing of it`, async () => {
        const s = site({ refuseRequestOnce: status });
        const first = await seed(s);
        const requests = first.steps.find((step) => step.name === 'requests');
        expect(requests).toMatchObject({ status: 'failed', problem: expect.stringContaining('Jira refused to create this') });
        expect(first.unconfirmed ?? []).toEqual([]);
        const state = await seed(s);
        expect(state.done).toBe(true);
        expect(state.unconfirmed ?? []).toEqual([]);
        const removed = await remove(s);
        expect((removed.leftBehind ?? []).join(' ')).not.toMatch(/didn't confirm/);
      });
    }

    it('(b) a space whose reply was lost is adopted, not followed by a second space', async () => {
      const s = site({ loseReplyOnce: ['project'] });
      const state = await seed(s);
      expect(state).toMatchObject({ done: true, projectKey: 'HQSA' });
      expect(s.projects.map((project) => project.key)).toEqual(['CLSD', 'HQSA']);
    });

    it("(b) an old sample space on a key this run tried is never adopted: the sample gets a new space (Astra's second review, 5.2)", async () => {
      // HQSA is an earlier sample's space, kept after Remove. This run tries HQSA (taken), then HQSB,
      // whose try is interrupted. The retry must not take HQSA for its own: its name alone can't say whose it is.
      const s = site({ oldSpaces: ['HQSA'], failCreateOnce: ['HQSB'] });
      const first = await seed(s);
      expect(first.steps.find((step) => step.name === 'space')?.status).toBe('failed');
      const state = await seed(s);
      expect(state.done).toBe(true);
      expect(state.projectKey).not.toBe('HQSA');
      expect(s.projects.find((project) => project.key === state.projectKey)?.id).not.toBe('29000');
      expect(s.issues.filter((issue) => issue.projectId === '29000')).toEqual([]);
    });

    it('(b) a space job that arrives after Remove makes nothing', async () => {
      const s = site({ queueRuns: false });
      unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
      await remove(s);
      await buildSampleSpace(s.base, s.pushed[0]);
      expect(s.projects.map((project) => project.key)).toEqual(['CLSD']);
    });

    it('(c) a label that failed to save is saved on the next call, so the desk can read the request', async () => {
      const s = site({ loseReplyOnce: ['label'] });
      const state = await seed(s);
      expect(state.steps.find((step) => step.name === 'requests')?.status).toBe('failed');
      const done = await seed(s);
      expect(done.done).toBe(true);
      const made = s.issues.filter((issue) => issue.projectId === done.projectId);
      for (const issue of made) expect(issue).toMatchObject({ labels: [SAMPLE_LABEL], duedate: expect.any(String) });
    });

    it('(d) placing the queue stops at the time budget and carries on from the first unplaced request', async () => {
      // Every look at the clock costs 1 s: placing 18 requests can't fit in one 15 s call.
      const s = site({ clockStep: 1_000 });
      let state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
      let callsOnSteps = 0;
      // Each call spent placing shows as progress: the count placed so far (Astra's second review, 5.2).
      const placedSoFar: number[] = [];
      for (let call = 0; call < 40 && !state.done; call += 1) {
        const ranSteps = state.nextStep === 'steps';
        if (ranSteps) callsOnSteps += 1;
        state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
        expect(state.steps.some((step) => step.status === 'failed')).toBe(false);
        if (ranSteps && state.nextStep === 'steps') placedSoFar.push(state.steps.find((step) => step.name === 'steps')!.created);
      }
      expect(state.done).toBe(true);
      expect(callsOnSteps).toBeGreaterThan(1);
      expect(placedSoFar.length).toBeGreaterThan(0);
      expect(placedSoFar[0]).toBeGreaterThan(0);
      for (let index = 1; index < placedSoFar.length; index += 1) expect(placedSoFar[index]).toBeGreaterThan(placedSoFar[index - 1]);
      const desk = await loadDesk(s.db, { deskId: state.deskId! });
      if (desk.kind !== 'desk') throw new Error('no desk');
      const titles = desk.state.order.map((id) => desk.state.requests.find((request) => request.id === id)!.title);
      expect(titles).toEqual(FIXTURE.requests.map((request) => request.summary));
    });
  });

  describe("the finished desk is checked against the sample before it says ready (Astra's second review, 5.2)", () => {
    async function upToLastStep(s: Site) {
      let state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
      for (let call = 0; call < 30 && state.nextStep !== 'desk'; call += 1) state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
      expect(state.nextStep).toBe('desk');
      const runRows = s.db.dump('seed_registry') as Array<{ object_kind: string; object_id: string }>;
      const deskId = runRows.find((row) => row.object_kind === 'desk')!.object_id;
      const desk = await loadDesk(s.db, { deskId });
      if (desk.kind !== 'desk') throw new Error('no desk');
      return { deskId, state: desk.state };
    }
    const last = (s: Site) => s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }).then(unwrap);

    it('a promised date that differs from the sample stops it, in plain words', async () => {
      const s = site();
      const { deskId, state } = await upToLastStep(s);
      unwrap(await s.call('editDesk', { deskId, edits: [{ kind: 'set-promised-date', request: state.order[3], promisedDate: '2027-02-01' }] }));
      const after = await last(s);
      expect(after.done).toBe(false);
      expect(after.steps.find((step) => step.name === 'desk')).toMatchObject({ status: 'failed', problem: expect.stringContaining("doesn't match the sample") });
    });

    it('an order that differs from the sample stops it', async () => {
      const s = site();
      const { deskId, state } = await upToLastStep(s);
      const swapped = [state.order[1], state.order[0], ...state.order.slice(2)];
      unwrap(await s.call('reorderRequests', { deskId, order: swapped, expectedRevision: state.revision, reason: 'A test of the check', reasonCategory: 'other' }));
      const after = await last(s);
      expect(after.done).toBe(false);
      expect(after.steps.find((step) => step.name === 'desk')?.status).toBe('failed');
    });

    it('the sample as made passes', async () => {
      const s = site();
      await upToLastStep(s);
      expect((await last(s)).done).toBe(true);
    });

    // Astra's third review, 5.2: the inputs the story depends on are checked too.
    const failedWith = async (s: Site, words: string) => {
      const after = await last(s);
      expect(after.done).toBe(false);
      expect(after.steps.find((step) => step.name === 'desk')).toMatchObject({ status: 'failed', problem: expect.stringContaining(words) });
    };

    it("Maya's recorded day away missing stops it", async () => {
      const s = site();
      const { deskId, state } = await upToLastStep(s);
      expect(state.absences.length).toBeGreaterThan(0);
      unwrap(await s.call('editDesk', { deskId, edits: state.absences.map((absence) => ({ kind: 'remove-absence', absence: absence.id })) }));
      await failedWith(s, 'day away');
    });

    it("a request's review steps that differ from the sample stop it", async () => {
      const s = site();
      const { deskId, state } = await upToLastStep(s);
      unwrap(await s.call('editDesk', { deskId, edits: [{ kind: 'set-days-remaining', request: state.order[1], step: 0, days: 9 }] }));
      await failedWith(s, 'different review steps');
    });

    it("a sample date other than the sample's own stops it", async () => {
      const s = site();
      const { deskId } = await upToLastStep(s);
      await s.db.desks.update({ desk_id: deskId }, { frozen_today: '2027-01-05' as never });
      await failedWith(s, 'Mon 4 Jan');
    });
  });

  describe('found on the demo site (T-701, 13 Dec)', () => {
    it("waits for Jira's search to catch up with new requests instead of failing the step", async () => {
      const s = site({ searchLag: 6 });
      let state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
      for (let call = 0; call < 20 && !state.done; call += 1) {
        expect(state.steps.some((step) => step.status === 'failed')).toBe(false);
        state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
      }
      expect(state.done).toBe(true);
      expect(state.steps.some((step) => step.status === 'failed')).toBe(false);
    });

    it("reads the sample's requests as Jira holds them before saying their dates are wrong, when search still shows old dates (Astra's third review, 3.6)", async () => {
      const s = site({ staleDueDates: true });
      let state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
      for (let call = 0; call < 30 && !state.done && !state.steps.some((step) => step.status === 'failed'); call += 1) {
        state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
      }
      expect(state.steps.filter((step) => step.status === 'failed')).toEqual([]);
      expect(state.done).toBe(true);
    });

    it('keeps the sample order when the search misses a request from the middle for a while (demo site, 14 Dec)', async () => {
      const s = site({ hideMiddle: 4 });
      let state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
      for (let call = 0; call < 30 && !state.done; call += 1) state = unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
      expect(state.done).toBe(true);
      const deskId = state.deskId!;
      const view = unwrap(await s.call('getDesk', { projectId: s.projects.find((project) => project.key === 'HQSA')!.id }));
      expect(view.desk.deskId).toBe(deskId);
      expect(view.requests.map((row) => row.title)).toEqual(FIXTURE.requests.map((request) => request.summary));
      expect(view.requests.filter((row) => row.late === true)).toEqual([]);
    });

    it("names the space without repeating its key (Get started shows 'name (KEY)')", async () => {
      const s = site();
      await seed(s);
      const made = s.projects.find((project) => project.key === 'HQSA')!;
      expect(made.name).toBe('Honest Queue sample desk');
      expect(made.name).not.toContain('HQSA');
    });
  });

  describe('the safe cut (Astra final review, finding 1)', () => {
    const projectDeletes = (s: Site) => s.jira.calls.filter((call) => call.method === 'DELETE' && /\/rest\/api\/3\/project\//.test(call.path));

    it("a genuine request with a sample request's title survives Remove, even after a lost creation reply (Astra's reproduction)", async () => {
      const s = site({ queueRuns: false, loseReplyOnce: ['request'] });
      unwrap(await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } }));
      await buildSampleSpace(s.base, s.pushed[0]);
      const space = s.projects.find((project) => project.key === 'HQSA')!;
      // Someone raises a real request in the sample space, titled like the first sample request.
      const title = FIXTURE.requests[0].summary;
      s.issues.push({ id: '39999', key: 'HQSA-900', projectId: space.id, summary: title, duedate: null, labels: [] });
      const first = await seed(s);
      expect(first.steps.find((step) => step.name === 'requests')?.status).toBe('failed');
      const state = await seed(s);
      expect(state.done).toBe(true);
      // The real request was not taken over by the sample.
      const genuine = s.issues.find((issue) => issue.id === '39999')!;
      expect(genuine.labels).toEqual([]);
      const desk = await loadDesk(s.db, { deskId: state.deskId! });
      if (desk.kind !== 'desk') throw new Error('no desk');
      expect(desk.state.requests.some((request) => request.id === '39999')).toBe(false);

      const removed = await remove(s);
      expect(removed.done).toBe(true);
      // It survives, the space is never deleted, and Remove says what it left behind.
      expect(s.issues.some((issue) => issue.id === '39999')).toBe(true);
      expect(s.projects.some((project) => project.key === 'HQSA')).toBe(true);
      expect(projectDeletes(s)).toHaveLength(0);
      const left = (removed.leftBehind ?? []).join(' ');
      expect(left).toContain(title);
      expect(left).toContain('HQSA');
      expect(left).toMatch(/a Jira admin must check it themselves/);
      // What is left: the genuine request and the sample's own unconfirmed copy. The note must not
      // call both of them requests the sample didn't make (Astra's re-review).
      expect(left).not.toMatch(/didn't make/);
      expect(left).toMatch(/HQSA still has 2 requests, so it was left as it is/);
      expect(left).toMatch(/may be the sample's own unconfirmed requests/);
    });

    it("finds no other requests even when Jira's search still lists the requests it just deleted", async () => {
      const s = site({ deletedStayInSearch: true });
      await seed(s);
      const removed = await remove(s);
      expect(removed).toMatchObject({ done: true, remaining: 0, problems: [] });
      expect(removed.leftBehind).toEqual([expect.stringMatching(/found no other requests it can see in HQSA/)]);
    });

    it('never calls the space empty: it says only what it checked, and that a Jira admin must check the space before deleting it (Astra 3.7)', async () => {
      const s = site();
      await seed(s);
      const removed = await remove(s);
      const left = (removed.leftBehind ?? []).join(' ');
      expect(left).not.toMatch(/empty/i);
      expect(left).not.toMatch(/can delete it\./);
      expect(left).toMatch(/requests the sample recorded making in HQSA are gone/);
      expect(left).toMatch(/Jira can hide requests from the app/);
      expect(left).toMatch(/Before deleting HQSA, a Jira admin must check it themselves/);
    });

    it('Remove deletes only the requests it recorded making, never the space, and says what it checked', async () => {
      const s = site();
      const state = await seed(s);
      const removed = await remove(s);
      expect(removed).toMatchObject({ done: true, remaining: 0, problems: [] });
      expect(projectDeletes(s)).toHaveLength(0);
      expect(s.projects.map((project) => project.key)).toEqual(['CLSD', 'HQSA']);
      expect(s.issues.filter((issue) => issue.projectId === state.projectId)).toHaveLength(0);
      expect(removed.leftBehind).toEqual([expect.stringMatching(/HQSA are gone.*a Jira admin must check it themselves/)]);
      expect(unwrap(await s.call('getStartState')).sample).toBeNull();
    });

    it('Remove names what else is still in the sample space', async () => {
      const s = site();
      const state = await seed(s);
      s.issues.push({ id: '39998', key: 'HQSA-901', projectId: state.projectId!, summary: 'Our own work', duedate: null, labels: [] });
      const removed = await remove(s);
      expect(s.issues.some((issue) => issue.id === '39998')).toBe(true);
      expect(projectDeletes(s)).toHaveLength(0);
      expect((removed.leftBehind ?? []).join(' ')).toMatch(/HQSA still has 1 request/);
    });

    it('refuses to start a sample in an existing space: the sample always gets its own new space', async () => {
      const s = site();
      const refused = await s.call('seedSampleDesk', { runId: 'run-1', space: { kind: 'existing', projectId: '20000' } });
      expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(await s.db.seed_registry.find({})).toHaveLength(0);
      expect(s.issues.map((issue) => issue.key)).toEqual(['CLSD-1']);
    });

    it('an older run in an existing space is not carried on, and Remove takes only its recorded requests, never the space', async () => {
      const s = site();
      const row = (kind: string, objectId: string, n: number) =>
        s.db.seed_registry.insert({ registry_id: `old-${n}`, run_id: 'old', step: 'start', object_kind: kind, object_id: objectId, created_at: `2026-12-01T00:00:0${n}.000Z`, removed_at: null });
      s.issues.push({ id: '41000', key: 'CLSD-2', projectId: '20000', summary: FIXTURE.requests[0].summary, duedate: null, labels: [SAMPLE_LABEL] });
      s.issues.push({ id: '41001', key: 'CLSD-3', projectId: '20000', summary: FIXTURE.requests[1].summary, duedate: null, labels: [] });
      await row('run', 'existing:20000', 1);
      await row('space', '20000:CLSD', 2);
      await row('issue', `${FIXTURE.requests[0].id}:41000:CLSD-2`, 3);
      // An intent with no ID: a lost reply. CLSD-3 has its title but nothing says the sample made it.
      await row('intent', FIXTURE.requests[1].id, 4);
      const carried = unwrap(await s.call('seedSampleDesk', { runId: 'old', space: { kind: 'existing', projectId: '20000' } }));
      expect(carried.steps.some((step) => step.status === 'failed')).toBe(true);
      expect(posts(s, /servicedeskapi\/request$/)).toBe(0);
      const removed = await remove(s);
      expect(removed.done).toBe(true);
      expect(s.issues.map((issue) => issue.key).sort()).toEqual(['CLSD-1', 'CLSD-3']);
      expect(projectDeletes(s)).toHaveLength(0);
      expect((removed.leftBehind ?? []).join(' ')).toContain(FIXTURE.requests[1].summary);
    });
  });
});
