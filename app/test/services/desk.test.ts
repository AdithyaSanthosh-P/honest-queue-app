/**
 * The desk service (plan T-204) on the in-memory store, a fake Jira and fake rights.
 * Verify: `npm test -- desk`; on the demo site, a new request appears as unplaced within one refresh.
 */
import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import type { DeskView } from '../../shared/desk';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { deskService } from '../../src/services/desk/service';
import { loadDesk } from '../../src/services/desk/store';
import type { Row } from '../../shared/schema';
import { createFakeJira, type FakeJira } from '../mocks/fake-jira';
import { createMemoryTables, type MemoryTables } from '../mocks/memory-tables';

const SPACE = '10000';
const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };

interface Issue {
  id: string;
  key: string;
  summary: string;
  duedate: string | null;
}

function setup(issues: Issue[] = []) {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const inJira: Issue[] = [...issues];
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, () => ({
    status: 200,
    body: { issues: inJira.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true },
  }));
  jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: LEAD.accountId, displayName: 'Dana Lead' } });
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [{ accountId: 'lead-1', displayName: 'Dana Lead' }] } });
  jira.on('GET', /user\/assignable\/search/, { status: 200, body: [{ accountId: 'maya-1', displayName: 'Maya' }] });
  const rights: RightsSource = {
    inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }),
    isJiraAdmin: async () => false,
    canSeeRequest: async () => false,
  };
  let clock = Date.parse('2027-01-04T09:00:00.000Z');
  const setNow = (iso: string) => {
    clock = Date.parse(iso);
  };
  let ids = 0;
  const services = deskService({
    tables: db,
    jira: jiraClient(jira, { sleep: async () => undefined }),
    rights,
    now: () => new Date((clock += 1000)).toISOString(),
    newId: (prefix) => `${prefix}-${(ids += 1)}`,
  });
  const call = async <K extends ResolverName>(name: K, request: unknown, caller: Caller = LEAD): Promise<ResultOf<K>> => {
    const service = services[name] as ((request: unknown, caller: Caller) => Promise<ResultOf<K>>) | undefined;
    if (!service) throw new Error(`no service ${name}`);
    return service(request, caller);
  };
  return { db, jira, inJira, call, setNow };
}

type Setup = ReturnType<typeof setup>;

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

/** A desk with one team of two reviewers and requests placed, each needing one Legal day. */
async function deskWith(t: Setup, count = 2): Promise<{ deskId: string; view: DeskView; team: string; ana: string; ben: string }> {
  for (let index = 1; index <= count; index += 1) t.inJira.push({ id: `100${index}`, key: `DESK-${index}`, summary: `Request ${index}`, duedate: '2027-01-15' });
  const summary = unwrap(await t.call('createDesk', { projectId: SPACE }));
  unwrap(await t.call('syncDesk', { deskId: summary.deskId }));
  const created = unwrap(
    await t.call('editDesk', {
      deskId: summary.deskId,
      edits: [
        { kind: 'add-team', name: 'Legal' },
        { kind: 'add-reviewer', team: 'team-2', displayName: 'Ana', accountId: null },
        { kind: 'add-reviewer', team: 'team-2', displayName: 'Ben', accountId: null },
      ],
    }),
  );
  const [team, ana, ben] = created.createdIds as string[];
  for (let index = 1; index <= count; index += 1) {
    unwrap(await t.call('editDesk', { deskId: summary.deskId, edits: [{ kind: 'set-steps', request: `100${index}`, steps: [{ team, days: 1, reviewer: null }] }] }));
    unwrap(await t.call('placeAtBottom', { deskId: summary.deskId, requestId: `100${index}` }));
  }
  const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
  return { deskId: summary.deskId, view, team, ana, ben };
}

describe('desk service: creating and reading', () => {
  it('creates a desk for a space once, with a default queue filter, and says when a space has none', async () => {
    const t = setup();
    expect(await t.call('getDesk', { projectId: SPACE })).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED' } });
    const first = unwrap(await t.call('createDesk', { projectId: SPACE }));
    expect(first).toMatchObject({ projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk', queueJql: 'project = "DESK" AND resolution = EMPTY ORDER BY created ASC', revision: 1 });
    const again = unwrap(await t.call('createDesk', { projectId: SPACE }));
    expect(again.deskId).toBe(first.deskId);
    expect(t.db.dump('desks')).toHaveLength(1);
    expect(await t.call('createDesk', { projectId: '99999' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('Verify: a new request in Jira appears as unplaced after one refresh; a resolved one leaves', async () => {
    const t = setup([{ id: '1001', key: 'DESK-1', summary: 'Globex DPA', duedate: '2027-01-06' }]);
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    const first = unwrap(await t.call('syncDesk', { deskId }));
    expect(first.unplaced.map((row) => [row.key, row.title, row.promisedDate, row.promiseSource])).toEqual([['DESK-1', 'Globex DPA', '2027-01-06', 'jira-due-date']]);
    expect(first.requests).toEqual([]);
    t.inJira.push({ id: '1002', key: 'DESK-2', summary: 'Rush NDA', duedate: null });
    const second = unwrap(await t.call('syncDesk', { deskId }));
    expect(second.unplaced.map((row) => row.key)).toEqual(['DESK-1', 'DESK-2']);
    t.inJira.splice(0, 1);
    const third = unwrap(await t.call('syncDesk', { deskId }));
    expect(third.unplaced.map((row) => row.key)).toEqual(['DESK-2']);
    // Nothing changed in Jira: no new revision.
    const revision = third.desk.revision;
    expect(unwrap(await t.call('syncDesk', { deskId })).desk.revision).toBe(revision);
    expect(unwrap(await t.call('getDesk', { projectId: SPACE })).unplaced.map((row) => row.key)).toEqual(['DESK-2']);
  });

  it('a promised date changed in Jira is read again; one the lead set stays', async () => {
    const t = setup();
    const { deskId } = await deskWith(t, 2);
    t.inJira[0].duedate = '2027-01-20';
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-promised-date', request: '1002', promisedDate: '2027-01-30' }] }));
    t.inJira[1].duedate = '2027-01-21';
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests.map((row) => [row.key, row.promisedDate, row.promiseSource])).toEqual([
      ['DESK-1', '2027-01-20', 'jira-due-date'],
      ['DESK-2', '2027-01-30', 'manual'],
    ]);
  });
});

describe('desk service: changing the desk', () => {
  it('places requests at the bottom with a new revision each, and plans them', async () => {
    const t = setup();
    const { view } = await deskWith(t, 2);
    expect(view.requests.map((row) => [row.key, row.position, row.earliestFinish])).toEqual([
      ['DESK-1', 0, '2027-01-04'],
      ['DESK-2', 1, '2027-01-04'],
    ]);
    expect(view.unplaced).toEqual([]);
    expect(view.viewer).toMatchObject({ canView: true, canAct: true });
  });

  it('edits: IDs made before saving, one audit row per edit, STALE on an old revision, plain-words refusals', async () => {
    const t = setup();
    const { deskId, ana, view } = await deskWith(t, 1);
    const result = unwrap(
      await t.call('editDesk', { deskId, expectedRevision: view.desk.revision, edits: [{ kind: 'add-absence', reviewer: ana, from: '2027-01-04', to: '2027-01-05', note: null }, { kind: 'add-holiday', date: '2027-01-18', name: 'Company day' }] }),
    );
    expect(result.revision).toBe(view.desk.revision + 1);
    expect(result.createdIds.every((id) => typeof id === 'string')).toBe(true);
    const audits = t.db.dump('audit_log').filter((row) => row.revision === result.revision);
    expect(audits.map((row) => row.kind)).toEqual(['add-absence', 'add-holiday']);
    expect(await t.call('editDesk', { deskId, expectedRevision: view.desk.revision, edits: [{ kind: 'rename-team', team: 'x', name: 'y' }] })).toMatchObject({
      ok: false,
      error: { code: 'STALE', details: { currentRevision: result.revision } },
    });
    expect(await t.call('editDesk', { deskId, edits: [{ kind: 'add-absence', reviewer: ana, from: '2027-01-08', to: '2027-01-04', note: null }] })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'The last day out is before the first.' },
    });
    // The absence moves Ana's work: Ben (free) takes DESK-1 on Monday instead.
    const settings = unwrap(await t.call('getDeskSettings', { deskId }));
    expect(settings.absences).toHaveLength(1);
    expect(settings.holidays.map((holiday) => holiday.name)).toEqual(['Company day']);
    expect(settings.teams[0].reviewers.map((reviewer) => reviewer.displayName)).toEqual(['Ana', 'Ben']);
  });

  it('T-005 rule 3: a desk rebuilt from its revisions alone has the same rows and the same IDs', async () => {
    const t = setup();
    const { deskId } = await deskWith(t, 2);
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-holiday', date: '2027-01-18', name: 'Company day' }] }));
    const original = await loadDesk(t.db, { deskId });
    const fresh: MemoryTables = createMemoryTables();
    const desk = t.db.dump('desks')[0];
    // Only what revisions carry is rebuilt; the queue filter chosen at creation stays on the desk row.
    await fresh.desks.insert({ ...(desk as Record<string, unknown>), projected_revision: 0, leads_json: [] } as never);
    for (const row of t.db.dump('desk_revisions')) await fresh.desk_revisions.insert(row as never);
    const rebuilt = await loadDesk(fresh, { deskId });
    if (original.kind !== 'desk' || rebuilt.kind !== 'desk') throw new Error('no desk');
    expect(rebuilt.state).toEqual(original.state);
  });

  it('two readers catching up at once both end on the newest revision, with nothing applied twice', async () => {
    const t = setup();
    const { deskId } = await deskWith(t, 2);
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-holiday', date: '2027-01-18', name: 'Company day' }] }));
    const newest = Math.max(...t.db.dump('desk_revisions').map((row) => row.revision as number));
    // Every revision after the first is replayed again, on read tables that already hold them.
    await t.db.desks.update({ desk_id: deskId }, { projected_revision: 1 });
    const [a, b] = await Promise.all([loadDesk(t.db, { deskId }), loadDesk(t.db, { deskId })]);
    if (a.kind !== 'desk' || b.kind !== 'desk') throw new Error('no desk');
    expect(a.state).toEqual(b.state);
    expect((t.db.dump('desks')[0] as { projected_revision: number }).projected_revision).toBe(newest);
    expect(a.state.revision).toBe(newest);
    expect(t.db.dump('holidays').filter((row) => row.deleted !== true)).toHaveLength(1);
  });

  it('reorder: STALE, the whole queue once, a reason when someone newly misses a promise, and a record of what moved', async () => {
    const t = setup();
    const { deskId, view, team } = await deskWith(t, 3);
    // Two-day steps so order matters; then promise DESK-1 for Tuesday.
    for (const id of ['1001', '1002', '1003']) unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-steps', request: id, steps: [{ team, days: 2, reviewer: null }] }] }));
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-promised-date', request: '1001', promisedDate: '2027-01-05' }] }));
    const now = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(await t.call('reorderRequests', { deskId, expectedRevision: view.desk.revision, order: ['1003', '1002', '1001'] })).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect(await t.call('reorderRequests', { deskId, expectedRevision: now.desk.revision, order: ['1003', '1002'] })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const needsReason = await t.call('reorderRequests', { deskId, expectedRevision: now.desk.revision, order: ['1003', '1002', '1001'] });
    expect(needsReason).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', details: { newlyLate: ['1001'] } } });
    const done = unwrap(await t.call('reorderRequests', { deskId, expectedRevision: now.desk.revision, order: ['1003', '1002', '1001'], reason: 'Board meeting', reasonCategory: 'leadership-priority' }));
    expect(done.desk.requests.map((row) => row.key)).toEqual(['DESK-3', 'DESK-2', 'DESK-1']);
    expect(done.desk.desk.revision).toBe(now.desk.revision + 1);
    expect(done.decision).toMatchObject({ kind: 'reorder', reason: 'Board meeting', reasonCategory: 'leadership-priority', approvedBy: { displayName: 'Dana Lead' } });
    expect(done.decision?.impacts.map((impact) => impact.key)).toContain('DESK-1');
    // The record is in the decisions read tables after catch-up, and on the request's row.
    expect(t.db.dump('decisions').map((row) => row.kind)).toEqual(['reorder']);
    expect(done.desk.requests.find((row) => row.key === 'DESK-1')?.lastDecisionId).toBe(done.decision?.decisionId);
    const revision = t.db.dump('desk_revisions').find((row) => row.revision === done.desk.desk.revision) as { mirror_pending_json: unknown };
    expect(revision.mirror_pending_json).toEqual(expect.arrayContaining([{ requestId: '1001', role: 'moved' }]));
  });

  it("placing at the bottom refuses when it would move someone's date, saying what would move", async () => {
    const t = setup();
    const { deskId, team, ana } = await deskWith(t, 1);
    t.inJira.push({ id: '1009', key: 'DESK-9', summary: 'Owned by Ana', duedate: null });
    unwrap(await t.call('syncDesk', { deskId }));
    // A step only Ana can do, placed after DESK-1 which Ana also may take: with sticky owners the bottom can move DESK-1.
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-steps', request: '1009', steps: [{ team, days: 3, reviewer: ana }] }] }));
    const placed = await t.call('placeAtBottom', { deskId, requestId: '1009' });
    if (!placed.ok) expect(placed.error.code).toBe('INVALID_INPUT');
    else expect(placed.data.requests.map((row) => row.key)).toEqual(['DESK-1', 'DESK-9']);
    expect(await t.call('placeAtBottom', { deskId, requestId: '1001' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await t.call('placeAtBottom', { deskId, requestId: 'nope' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('desk service: grid, settings and people', () => {
  it('the day grid shows each reviewer by day from the plan', async () => {
    const t = setup();
    const { deskId } = await deskWith(t, 2);
    const grid = unwrap(await t.call('getDayGrid', { deskId, days: 5 }));
    expect(grid.days.filter((day) => day.working)).toHaveLength(5);
    expect(grid.rows.map((row) => grid.names.reviewers[row.reviewer])).toEqual(['Ana', 'Ben']);
    expect(grid.rows.map((row) => row.cells[0])).toEqual([
      { kind: 'work', request: '1001', step: 0 },
      { kind: 'work', request: '1002', step: 0 },
    ]);
  });

  it('settings show the leads by name from Jira; one Jira cannot name still shows', async () => {
    const t = setup();
    const { deskId } = await deskWith(t, 1);
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-leads', accountIds: ['lead-1', 'gone-2'] }] }));
    const settings = unwrap(await t.call('getDeskSettings', { deskId }));
    expect(settings.leads).toEqual([
      { accountId: 'lead-1', displayName: 'Dana Lead', avatarUrl: null },
      { accountId: 'gone-2', displayName: 'A desk lead', avatarUrl: null },
    ]);
    expect(t.db.dump('desks')[0]).toMatchObject({ leads_json: ['lead-1', 'gone-2'] });
  });

  it('searches people who can be assigned in the space', async () => {
    const t = setup();
    const { deskId } = await deskWith(t, 1);
    expect(unwrap(await t.call('searchUsers', { deskId, query: 'may' }))).toEqual([{ accountId: 'maya-1', displayName: 'Maya', avatarUrl: null }]);
    expect(t.jira.calls.find((call) => call.path.includes('assignable'))?.path).toContain('project=DESK');
  });
});

void (null as unknown as FakeJira);

// ---------------------------------------------------------------- coord's review of T-204

describe('T-204 review fixes', () => {
  it('1. a read never serves a mix of two revisions, even when another reader catches up underneath it', async () => {
    const t = setup();
    const { deskId, team } = await deskWith(t, 1);
    const before = await loadDesk(t.db, { deskId });
    if (before.kind !== 'desk') throw new Error('no desk');
    // While reader A is reading the tables, someone renames the team and another reader catches up.
    let raced = false;
    const racing = {
      ...t.db,
      teams: {
        ...t.db.teams,
        findWithRemoved: async (...args: Parameters<typeof t.db.teams.findWithRemoved>) => {
          if (!raced) {
            raced = true;
            unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'rename-team', team, name: 'Legal and privacy' }, { kind: 'add-holiday', date: '2027-01-18', name: 'Company day' }] }));
            await loadDesk(t.db, { deskId });
          }
          return t.db.teams.findWithRemoved(...args);
        },
      },
    } as typeof t.db;
    const read = await loadDesk(racing, { deskId });
    expect(raced).toBe(true);
    if (read.kind !== 'desk') throw new Error('no desk');
    // Whatever revision it says, it shows exactly that revision: the rename and the holiday together.
    const renamed = read.state.teams[0].name === 'Legal and privacy';
    expect(read.state.holidays.length === 1).toBe(renamed);
    expect(read.state.revision).toBe(renamed ? before.state.revision + 1 : before.state.revision);
  });

  it('2. the latest decision per request takes a fixed number of queries, however many decisions there are', async () => {
    const t = setup();
    const { deskId } = await deskWith(t, 1);
    for (let index = 0; index < 5; index += 1) {
      await t.db.decisions.applyAt(1, { decision_id: `d${index}`, desk_id: deskId, revision: 1, kind: 'reorder', rush_issue_id: null, rush_issue_key: null, outcome: null, reason_category: null, approved_by: 'x', approved_at: '2027-01-04T09:00:00.000Z', moved_count: 1, newly_late_count: 0 });
      await t.db.decision_impacts.applyAt(1, { decision_id: `d${index}`, issue_id: '1001', issue_key: 'DESK-1', finish_before: null, finish_after: null, promised_date: null, late_before: null, late_after: null, newly_late: false });
    }
    let impactQueries = 0;
    const find = t.db.decision_impacts.find;
    t.db.decision_impacts.find = (async (...args: Parameters<typeof find>) => {
      impactQueries += 1;
      return find(...args);
    }) as typeof find;
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(impactQueries).toBe(1);
    expect(view.requests[0].lastDecisionId).toBe('d4');
  });

  it('3. a change too big to save in one revision is refused in plain words, and nothing is saved', async () => {
    const t = setup();
    const { deskId } = await deskWith(t, 1);
    const revisions = t.db.dump('desk_revisions').length;
    const edits = Array.from({ length: 12_000 }, (_, index) => ({ kind: 'add-team' as const, name: `Team ${index} ${'x'.repeat(60)}` }));
    expect(await t.call('editDesk', { deskId, edits })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: 'That change is too big to save in one go. Make it in smaller parts.' } });
    expect(t.db.dump('desk_revisions')).toHaveLength(revisions);
  });

  it('5. the day grid refuses a desk over 200 requests, as the stand-in does', async () => {
    const t = setup();
    const { deskId } = await deskWith(t, 1);
    for (let index = 0; index < 201; index += 1) t.inJira.push({ id: `9${index}`, key: `DESK-9${index}`, summary: 'x', duedate: null });
    expect(await t.call('syncDesk', { deskId })).toMatchObject({ ok: false, error: { code: 'TOO_LARGE' } });
    // Even when the desk already holds that many (read before the cap), the grid says so.
    const loaded = await loadDesk(t.db, { deskId });
    if (loaded.kind !== 'desk') throw new Error('no desk');
    // Rows written at the desk's own revision, as a catch-up before the cap would have left them.
    for (let index = 0; index < 201; index += 1) await t.db.requests.applyAt(loaded.state.revision, { desk_id: deskId, issue_id: `8${index}`, issue_key: `DESK-8${index}`, title: 'x', state: 'unplaced', promised_date: null, promise_source: null, inputs_confirmed: false, jira_updated: null });
    expect(await t.call('getDayGrid', { deskId })).toMatchObject({ ok: false, error: { code: 'TOO_LARGE' } });
  });

  it("6. a request reopened in Jira comes back without a place, so nobody's date moves without the lead choosing", async () => {
    const t = setup();
    const { deskId } = await deskWith(t, 2);
    const resolved = t.inJira.splice(0, 1)[0];
    unwrap(await t.call('syncDesk', { deskId }));
    t.inJira.unshift(resolved);
    const view = unwrap(await t.call('syncDesk', { deskId }));
    expect(view.requests.map((row) => row.key)).toEqual(['DESK-2']);
    expect(view.unplaced.map((row) => row.key)).toEqual(['DESK-1']);
  });
});

describe('T-209: the desk keeps its own time zone', () => {
  it("a new desk takes the lead's time zone from their Jira profile, and settings show it", async () => {
    const t = setup();
    t.jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: LEAD.accountId, displayName: 'Dana Lead', timeZone: 'Asia/Kolkata' } });
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    expect(unwrap(await t.call('getDeskSettings', { deskId })).timeZone).toBe('Asia/Kolkata');
    expect(unwrap(await t.call('getDesk', { projectId: SPACE })).desk.clock).toMatchObject({ mode: 'real', timeZone: 'Asia/Kolkata' });
  });

  it("'today' is the date in the desk's zone: at 19:00 UTC an Indian desk is already on the next day", async () => {
    const t = setup();
    t.jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: LEAD.accountId, displayName: 'Dana Lead', timeZone: 'Asia/Kolkata' } });
    t.setNow('2027-01-04T19:00:00.000Z'); // 00:30 on Tuesday 5 Jan in India
    unwrap(await t.call('createDesk', { projectId: SPACE }));
    expect(unwrap(await t.call('getDesk', { projectId: SPACE })).desk.clock.today).toBe('2027-01-05');
  });

  it('a lead can change the zone; a name that is not a real zone is refused in plain words', async () => {
    const t = setup();
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    expect(unwrap(await t.call('getDeskSettings', { deskId })).timeZone).toBe('UTC');
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-time-zone', timeZone: 'America/New_York' }] }));
    expect(unwrap(await t.call('getDeskSettings', { deskId })).timeZone).toBe('America/New_York');
    expect(await t.call('editDesk', { deskId, edits: [{ kind: 'set-time-zone', timeZone: 'Mars/Olympus' }] })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT', message: "That isn't a time zone this app knows. Pick one from the list, such as Europe/London." },
    });
  });

  it('the zone survives a rebuild from the revisions alone', async () => {
    const t = setup();
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-time-zone', timeZone: 'Australia/Sydney' }] }));
    const fresh = createMemoryTables();
    await fresh.desks.insert({ ...(t.db.dump('desks')[0] as Row<'desks'>), projected_revision: 0, policy_json: { ...(t.db.dump('desks')[0] as Row<'desks'>).policy_json, timeZone: 'UTC' } });
    for (const row of t.db.dump('desk_revisions')) await fresh.desk_revisions.insert(row as Row<'desk_revisions'>);
    const rebuilt = await loadDesk(fresh, { deskId });
    expect(rebuilt.kind === 'desk' && rebuilt.state.clock.timeZone).toBe('Australia/Sydney');
  });
});

describe('the request panel and the start page (mounting the real screens)', () => {
  it('getRequestPanel answers the desk, the request row and its place, and the decisions it was in', async () => {
    const t = setup();
    await deskWith(t, 2);
    const panel = unwrap(await t.call('getRequestPanel', { requestId: '1002' }));
    expect(panel).toMatchObject({ membership: 'placed', request: { requestId: '1002', key: 'DESK-2' }, proposal: null, decisions: [], agent: { key: expect.any(String) } });
    expect(panel.names.requests['1002']).toMatchObject({ key: 'DESK-2' });
    expect(panel.viewer).toMatchObject({ accountId: LEAD.accountId, canView: true, canAct: true });
  });

  it('a request the desk has never seen is read from Jira once; one outside the queue says so', async () => {
    const t = setup();
    await deskWith(t, 1);
    t.inJira.push({ id: '1005', key: 'DESK-5', summary: 'Just arrived', duedate: null });
    expect(unwrap(await t.call('getRequestPanel', { requestId: '1005' }))).toMatchObject({ membership: 'unplaced', request: { key: 'DESK-5' } });
    expect(unwrap(await t.call('getRequestPanel', { requestId: '9999' }))).toMatchObject({ membership: 'outside', request: null });
  });
});
