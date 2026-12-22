/**
 * Desk membership (final review, section 4 #3): a Jira search that misses a request must never
 * change who is on the shared desk. The desk is read as the app, every page; a request missing from
 * that read leaves only once Jira confirms it was resolved, deleted or moved to another space. On
 * an uncertain read it keeps its place.
 */
import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import type { Row } from '../../shared/schema';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { deskService } from '../../src/services/desk/service';
import { loadDesk } from '../../src/services/desk/store';
import { planOf } from '../../src/services/desk/view';
import { snapshotOf } from '../../src/services/offers/readonly';
import { createFakeJira } from '../mocks/fake-jira';
import { createMemoryTables } from '../mocks/memory-tables';

const SPACE = '10000';
const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };

interface Issue {
  id: string;
  key: string;
  summary: string;
  /** Left out of the search answer, though Jira still holds it as it is (the search missed it). */
  missedBySearch?: boolean;
  resolved?: boolean;
  projectId?: string;
  deleted?: boolean;
  /** The single-issue read fails. */
  readFails?: boolean;
  /** Still open in the space, but no longer matches the desk's queue filter (a label or the filter changed). */
  leftFilter?: boolean;
  /** Kept from the app by a security level without the app's role: the app's searches and reads don't find it. */
  hiddenFromApp?: boolean;
  /** Matched by a queue filter written too broadly, so the desk's search returns it whatever its space. */
  inBroadFilter?: boolean;
  /**
   * Just written (created, labelled or its date changed), and Jira's search hasn't caught up: every
   * search misses it unless the search names it in `reconcileIssues`, as Atlassian documents.
   */
  lagging?: boolean;
}

/** Whether a search names `id` in `reconcileIssues` (numbers, as the API takes them). */
const reconciles = (body: unknown, id: string) => ((body as { reconcileIssues?: unknown[] }).reconcileIssues ?? []).includes(Number(id));

/** Whether a search names one space up front (`project = <id> AND ...`): then Jira returns only that space's requests. */
const inSpaceOnly = (body: unknown) => /^project = (\d+) AND /.exec(String((body as { jql?: string }).jql))?.[1] === SPACE;

function setup(issues: Issue[]) {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const inJira = issues;
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, (call) => ({
    status: 200,
    body: {
      issues: inJira
        .filter((issue) =>
          // A search by ID (the visibility check) finds any issue Jira still holds; the desk's own search can miss one.
          String((call.body as { jql?: string }).jql).startsWith('id in')
            ? !issue.deleted && String((call.body as { jql?: string }).jql).includes(`"${issue.id}"`)
            : call.actor === 'app' && issue.hiddenFromApp
              ? false
              : /\) AND id in \(/.test(String((call.body as { jql?: string }).jql))
              ? // The desk's own filter, asked about named requests only: the filter still applies, and a
                // request Jira's search hasn't caught up with is found only when the search reconciles it.
                String((call.body as { jql?: string }).jql).includes(`"${issue.id}"`) && !issue.leftFilter && !issue.resolved && !issue.deleted && (issue.projectId ?? SPACE) === SPACE && (!issue.lagging || reconciles(call.body, issue.id))
              : !issue.missedBySearch && !issue.leftFilter && !issue.resolved && !issue.deleted && ((issue.projectId ?? SPACE) === SPACE || (issue.inBroadFilter === true && !inSpaceOnly(call.body))),
        )
        .map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: null, project: { id: issue.projectId ?? SPACE } } })),
      isLast: true,
    },
  }));
  jira.on('GET', /\/rest\/api\/3\/issue\/[^/?]+\?/, (call) => {
    const id = call.path.split('/')[5].split('?')[0];
    const issue = inJira.find((candidate) => candidate.id === id || candidate.key === id);
    if (issue === undefined || issue.deleted || (call.actor === 'app' && issue.hiddenFromApp)) return { status: 404 };
    if (issue.readFails) return { status: 500 };
    return {
      status: 200,
      body: {
        id: issue.id,
        key: issue.key,
        fields: {
          project: { id: issue.projectId ?? SPACE },
          resolution: issue.resolved ? { name: 'Done' } : null,
          status: { statusCategory: { key: issue.resolved ? 'done' : 'indeterminate' } },
        },
      },
    };
  });
  jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: LEAD.accountId, displayName: 'Dana Lead' } });
  const rights: RightsSource = {
    inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }),
    isJiraAdmin: async () => false,
    canSeeRequest: async () => true,
  };
  let clock = Date.parse('2027-01-04T09:00:00.000Z');
  let ids = 0;
  const client = jiraClient(jira, { sleep: async () => undefined });
  const now = () => new Date((clock += 1000)).toISOString();
  const services = deskService({
    tables: db,
    jira: client,
    rights,
    now,
    newId: (prefix) => `${prefix}-${(ids += 1)}`,
  });
  const call = async <K extends ResolverName>(name: K, request: unknown, caller: Caller = LEAD): Promise<ResultOf<K>> => {
    const service = services[name] as (request: unknown, caller: Caller) => Promise<ResultOf<K>>;
    return service(request, caller);
  };
  /** Moves the clock to `iso` (the next `now()` is a second after it). */
  const at = (iso: string) => {
    clock = Date.parse(iso);
  };
  return { db, jira, client, now, inJira, call, at };
}

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

/** A desk with DESK-1 and DESK-2 placed, in that order. */
async function placedDesk(t: ReturnType<typeof setup>) {
  const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
  unwrap(await t.call('syncDesk', { deskId }));
  for (const id of ['1001', '1002']) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
  return deskId;
}

const two = (): Issue[] => [
  { id: '1001', key: 'DESK-1', summary: 'Globex DPA' },
  { id: '1002', key: 'DESK-2', summary: 'Initech NDA' },
];

describe('desk membership: a search that misses a request never changes the shared desk', () => {
  it('reads the desk as the app, so one agent’s narrower view of Jira never decides membership', async () => {
    const t = setup(two());
    await placedDesk(t);
    const searches = t.jira.calls.filter((call) => call.path.includes('search/jql') && !String((call.body as { jql?: string }).jql).startsWith('id in'));
    expect(searches.length).toBeGreaterThan(0);
    expect(searches.every((call) => call.actor === 'app')).toBe(true);
  });

  it('a request still open in the space but missing from one search keeps its place', async () => {
    const t = setup(two());
    const deskId = await placedDesk(t);
    t.inJira[0].missedBySearch = true;
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests.map((row) => row.key)).toEqual(['DESK-1', 'DESK-2']);
    t.inJira[0].missedBySearch = false;
    const again = unwrap(await t.call('syncDesk', { deskId }));
    expect(again.requests.map((row) => row.key)).toEqual(['DESK-1', 'DESK-2']);
    expect(again.unplaced).toEqual([]);
  });

  it('a request still open in the space that no longer matches the desk’s filter leaves the desk', async () => {
    const t = setup(two());
    const deskId = await placedDesk(t);
    t.inJira[0].leftFilter = true;
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests.map((row) => row.key)).toEqual(['DESK-2']);
    expect(view.unplaced).toEqual([]);
  });

  it('the filter check asks the desk’s own filter, without its sort order, as the app', async () => {
    const t = setup(two());
    const deskId = await placedDesk(t);
    t.inJira[0].missedBySearch = true;
    unwrap(await t.call('syncDesk', { deskId }));
    const checks = t.jira.calls.filter((call) => /\) AND id in \(/.test(String((call.body as { jql?: string } | undefined)?.jql)));
    expect(checks.length).toBe(1);
    expect(checks[0].actor).toBe('app');
    const jql = String((checks[0].body as { jql?: string }).jql);
    expect(jql).toContain('resolution = EMPTY');
    expect(jql).not.toMatch(/order by/i);
    expect(jql).toContain('"1001"');
  });

  it('two search misses never take off a request Jira confirms is open: the filter check reconciles it (second final review, 5.1 #7)', async () => {
    const t = setup(two());
    const deskId = await placedDesk(t);
    // DESK-1 was just changed in Jira, and the search index lags: both the desk's search and a plain
    // filter search miss it, though it still matches the filter.
    t.inJira[0].missedBySearch = true;
    t.inJira[0].lagging = true;
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests.map((row) => row.key)).toEqual(['DESK-1', 'DESK-2']);
    const checks = t.jira.calls.filter((call) => /\) AND id in \(/.test(String((call.body as { jql?: string } | undefined)?.jql)));
    expect(checks.length).toBe(1);
    expect((checks[0].body as { reconcileIssues?: unknown }).reconcileIssues).toEqual([1001]);
  });

  it('a reconciled filter check that still misses it is the real answer: it left the filter', async () => {
    const t = setup(two());
    const deskId = await placedDesk(t);
    t.inJira[0].lagging = true;
    t.inJira[0].leftFilter = true;
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests.map((row) => row.key)).toEqual(['DESK-2']);
  });

  it('when the filter check itself fails, a request that left the filter keeps its place for now', async () => {
    const t = setup(two());
    const deskId = await placedDesk(t);
    t.inJira[0].leftFilter = true;
    t.jira.on('POST', /search\/jql$/, (call) =>
      /\) AND id in \(/.test(String((call.body as { jql?: string }).jql))
        ? { status: 500 }
        : String((call.body as { jql?: string }).jql).startsWith('id in') // the caller's visibility check sees both
          ? { status: 200, body: { issues: t.inJira.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary } })), isLast: true } }
          : { status: 200, body: { issues: [{ id: '1002', key: 'DESK-2', fields: { summary: 'Initech NDA', duedate: null, project: { id: SPACE } } }], isLast: true } },
    );
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests.map((row) => row.key)).toEqual(['DESK-1', 'DESK-2']);
  });

  // Jira answers "not found" both for a deleted request and for one the app is kept out of, and the
  // app can't tell them apart. Counting "not found" as deleted is safe because a request only joins
  // a desk through the app's own search: one the app can't read never arrives in the first place.
  it('a request the app is kept out of never joins the desk, so "not found" can mean deleted', async () => {
    const t = setup([...two(), { id: '1003', key: 'DESK-3', summary: 'Locked away', hiddenFromApp: true }]);
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.unplaced.map((row) => row.key).sort()).toEqual(['DESK-1', 'DESK-2']);
  });

  it('when Jira cannot be asked about a missing request, it keeps its place', async () => {
    const t = setup(two());
    const deskId = await placedDesk(t);
    t.inJira[0].missedBySearch = true;
    t.inJira[0].readFails = true;
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests.map((row) => row.key)).toEqual(['DESK-1', 'DESK-2']);
  });

  it('a request leaves only once Jira confirms it was resolved, deleted or moved to another space', async () => {
    const t = setup([...two(), { id: '1003', key: 'DESK-3', summary: 'Third' }]);
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('syncDesk', { deskId }));
    for (const id of ['1001', '1002', '1003']) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
    t.inJira[0].resolved = true;
    t.inJira[1].deleted = true;
    t.inJira[2].projectId = '20000';
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests).toEqual([]);
  });
});

describe('the desk keeps to its own space, whatever its queue filter says (second final review, 5.1 #1)', () => {
  // The desk's search runs as the app, with a filter a lead can edit: a filter written too broadly
  // must never bring another space's requests onto this desk.
  const broad = (): Issue[] => [...two(), { id: '3001', key: 'HR-1', summary: 'Payroll dispute', projectId: '20000', inBroadFilter: true }];

  it('a request from another space that the filter returns never joins the desk', async () => {
    const t = setup(broad());
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.unplaced.map((row) => row.key).sort()).toEqual(['DESK-1', 'DESK-2']);
    expect((await t.db.requests.find({ desk_id: deskId })).map((row) => row.issue_key).sort()).toEqual(['DESK-1', 'DESK-2']);
  });

  it('the search asks Jira for each request\'s space, so the check has something to go on', async () => {
    const t = setup(two());
    await placedDesk(t);
    const search = t.jira.calls.find((call) => call.path.includes('search/jql') && call.actor === 'app' && !/id in \(/.test(String((call.body as { jql?: string }).jql)));
    expect((search?.body as { fields?: string[] }).fields).toContain('project');
  });

  it('a request on the desk that moved to another space leaves, even while the filter still returns it', async () => {
    const t = setup(two());
    const deskId = await placedDesk(t);
    t.inJira[0].projectId = '20000';
    t.inJira[0].inBroadFilter = true;
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests.map((row) => row.key)).toEqual(['DESK-2']);
  });

  it('the space is part of the search itself, around the desk\'s own filter and before its sort order', async () => {
    const t = setup(two());
    await placedDesk(t);
    const search = t.jira.calls.find((call) => call.path.includes('search/jql') && call.actor === 'app' && !/id in \(/.test(String((call.body as { jql?: string }).jql)));
    expect(String((search?.body as { jql?: string }).jql)).toBe('project = 10000 AND (project = "DESK" AND resolution = EMPTY) ORDER BY created ASC');
  });

  it('more than 200 requests from other spaces in a broad filter neither stop the read nor say this desk is too big (W3-A follow-up)', async () => {
    const elsewhere: Issue[] = Array.from({ length: 205 }, (_, index) => ({ id: String(5000 + index), key: `HR-${index + 1}`, summary: `Other space ${index + 1}`, projectId: '20000', inBroadFilter: true }));
    const t = setup([...two(), ...elsewhere]);
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    const view = await t.call('syncDesk', { deskId });
    expect(view.ok).toBe(true);
    expect(unwrap(view).unplaced.map((row) => row.key).sort()).toEqual(['DESK-1', 'DESK-2']);
  });

  it('a request that moved to another space is taken off this desk, not kept as done, so it has one desk row (W3-A follow-up)', async () => {
    const t = setup(two());
    const deskId = await placedDesk(t);
    const [team] = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }] })).createdIds as string[];
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-steps', request: '1001', steps: [{ team, days: 2, reviewer: null }] }] }));
    t.inJira[0].projectId = '20000';
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests.map((row) => row.key)).toEqual(['DESK-2']);
    expect(await t.db.requests.find({ issue_id: '1001' })).toEqual([]);
    expect(await t.db.steps.find({ issue_id: '1001' })).toEqual([]);
    // The same desk rebuilt from its revisions agrees.
    const original = await loadDesk(t.db, { deskId });
    const fresh = createMemoryTables();
    await fresh.desks.insert({ ...(t.db.dump('desks')[0] as Row<'desks'>), projected_revision: 0 });
    for (const row of t.db.dump('desk_revisions')) await fresh.desk_revisions.insert(row as Row<'desk_revisions'>);
    const rebuilt = await loadDesk(fresh, { deskId });
    if (original.kind !== 'desk' || rebuilt.kind !== 'desk') throw new Error('no desk');
    expect(rebuilt.state.requests).toEqual(original.state.requests);
    expect(rebuilt.state.order).toEqual(['1002']);
    expect(await fresh.requests.find({ issue_id: '1001' })).toEqual([]);
  });

  it('a request resolved in this space is still kept as done', async () => {
    const t = setup(two());
    const deskId = await placedDesk(t);
    t.inJira[0].resolved = true;
    unwrap(await t.call('syncDesk', { deskId }));
    expect(await t.db.requests.find({ issue_id: '1001' })).toMatchObject([{ state: 'done' }]);
  });

  it('the in-memory desk the read-only comparison uses leaves it out too', async () => {
    const t = setup(broad());
    const deskId = await placedDesk(t);
    const snapshot = await snapshotOf({ tables: t.db, jira: t.client, now: t.now }, deskId);
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    expect(snapshot.data.requests.map((request) => request.key).sort()).toEqual(['DESK-1', 'DESK-2']);
  });
});

describe('a new desk on a space that already has open requests (final review, section 4 #8)', () => {
  it('the first open reads Jira, so the desk is never shown empty, and says when it last read', async () => {
    const t = setup(two());
    unwrap(await t.call('createDesk', { projectId: SPACE }));
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(view.unplaced.map((row) => row.key).sort()).toEqual(['DESK-1', 'DESK-2']);
    expect(view.desk.lastSyncedAt).not.toBeNull();
  });

  it('once read, opening the desk does not read Jira again by itself', async () => {
    const t = setup(two());
    unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('getDesk', { projectId: SPACE }));
    const before = t.jira.calls.filter((call) => call.path.includes('search/jql') && call.actor === 'app').length;
    unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(t.jira.calls.filter((call) => call.path.includes('search/jql') && call.actor === 'app').length).toBe(before);
  });

  it('when that first read fails, the desk still opens, marked as not read yet', async () => {
    const t = setup(two());
    unwrap(await t.call('createDesk', { projectId: SPACE }));
    t.jira.on('POST', /search\/jql$/, { status: 500 });
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(view.desk.lastSyncedAt).toBeNull();
    expect(view.requests).toEqual([]);
    // Said in plain words, so it doesn't look like a desk that was never tried (final review, section 4 #8).
    expect(view.desk.lastReadProblem).toMatch(/^Couldn't read the requests from Jira just now\./);
  });

  it('a desk whose first read worked carries no read problem', async () => {
    const t = setup(two());
    unwrap(await t.call('createDesk', { projectId: SPACE }));
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(view.desk.lastReadProblem).toBeUndefined();
  });
});

describe('a read of Jira on a later day moves the plan to that day first (second final review, 5.1 #6)', () => {
  /** One reviewer, Ana; DESK-1 planned for Monday and DESK-2 for Tuesday, one day each; read on Monday. */
  async function mondayAndTuesday(t: ReturnType<typeof setup>) {
    const deskId = await placedDesk(t);
    const [team] = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }] })).createdIds as string[];
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-reviewer', team, displayName: 'Ana', accountId: null }] }));
    unwrap(await t.call('editDesk', { deskId, edits: ['1001', '1002'].map((id) => ({ kind: 'set-steps', request: id, steps: [{ team, days: 1, reviewer: null }] })) }));
    const monday = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(monday.requests.map((row) => [row.key, row.earliestFinish])).toEqual([
      ['DESK-1', '2027-01-04'],
      ['DESK-2', '2027-01-05'],
    ]);
    return deskId;
  }

  it('on Tuesday DESK-1 is resolved: DESK-2 is still due Tuesday, not finished already', async () => {
    const t = setup(two());
    const deskId = await mondayAndTuesday(t);
    t.at('2027-01-05T09:00:00.000Z');
    t.inJira[0].resolved = true;
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests.map((row) => [row.key, row.earliestFinish])).toEqual([['DESK-2', '2027-01-05']]);
    // The move to Tuesday is saved with the change, so opening the desk again shows the same plan.
    const loaded = await loadDesk(t.db, { deskId });
    if (loaded.kind !== 'desk') throw new Error('no desk');
    expect(loaded.state.anchorDate).toBe('2027-01-05');
    const again = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(again.requests.map((row) => [row.key, row.earliestFinish])).toEqual([['DESK-2', '2027-01-05']]);
  });

  it('the desk rebuilt from its saved changes agrees', async () => {
    const t = setup(two());
    const deskId = await mondayAndTuesday(t);
    t.at('2027-01-05T09:00:00.000Z');
    t.inJira[0].resolved = true;
    unwrap(await t.call('syncDesk', { deskId }));
    const original = await loadDesk(t.db, { deskId });
    const fresh = createMemoryTables();
    await fresh.desks.insert({ ...(t.db.dump('desks')[0] as Row<'desks'>), projected_revision: 0 });
    for (const row of t.db.dump('desk_revisions')) await fresh.desk_revisions.insert(row as Row<'desk_revisions'>);
    const rebuilt = await loadDesk(fresh, { deskId });
    if (original.kind !== 'desk' || rebuilt.kind !== 'desk') throw new Error('no desk');
    expect(rebuilt.state.anchorDate).toBe('2027-01-05');
    expect(rebuilt.state.requests).toEqual(original.state.requests);
  });

  it('the in-memory desk the read-only comparison uses moves to Tuesday first too, and saves nothing', async () => {
    const t = setup(two());
    const deskId = await mondayAndTuesday(t);
    t.at('2027-01-05T09:00:00.000Z');
    t.inJira[0].resolved = true;
    const revisions = t.db.dump('desk_revisions').length;
    const snapshot = await snapshotOf({ tables: t.db, jira: t.client, now: t.now }, deskId);
    if (!snapshot.ok) throw new Error(snapshot.error.message);
    const plan = planOf(snapshot.data, '2027-01-05');
    expect(plan.results.map((result) => [result.id, result.finish])).toEqual([['1002', '2027-01-05']]);
    expect(t.db.dump('desk_revisions').length).toBe(revisions);
  });
});
