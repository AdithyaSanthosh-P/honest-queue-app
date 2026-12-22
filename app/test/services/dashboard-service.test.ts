import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { dashboardService } from '../../src/services/dashboard/service';
import { deskService } from '../../src/services/desk/service';
import { createFakeJira } from '../mocks/fake-jira';
import { createMemoryTables, rowOf } from '../mocks/memory-tables';

/** The promise dashboard through its service (wave 2, D): one desk, the ledger, the plan and the grid. */

const SPACE = '10000';
const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };

function setup() {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const issues = [
    { id: '1001', key: 'DESK-1', summary: 'Globex DPA', duedate: '2027-01-04' },
    { id: '1002', key: 'DESK-2', summary: 'Initech SOW', duedate: '2027-01-06' },
    { id: '1009', key: 'DESK-9', summary: 'RUSH: Acquisition NDA', duedate: '2027-01-08' },
  ];
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, () => ({ status: 200, body: { issues: issues.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true } }));
  jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: LEAD.accountId, displayName: 'Dana Lead' } });
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [] } });
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => false };
  let clock = Date.parse('2027-01-04T09:00:00.000Z');
  let ids = 0;
  const deps = { tables: db, jira: jiraClient(jira, { sleep: async () => undefined }), now: () => new Date((clock += 1000)).toISOString(), newId: (prefix: string) => `${prefix}-${(ids += 1)}` };
  const services = { ...deskService({ ...deps, rights }), ...dashboardService({ ...deps, rights }) };
  const call = async <K extends ResolverName>(name: K, request: unknown): Promise<ResultOf<K>> =>
    (services[name] as (request: unknown, caller: Caller) => Promise<ResultOf<K>>)(request, LEAD);
  return { db, call };
}

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

/** Ana alone on Legal; DESK-1 (due Monday) and DESK-2 (due Wednesday) placed, two days each; DESK-9 waiting. */
async function desk(t: ReturnType<typeof setup>) {
  const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
  unwrap(await t.call('syncDesk', { deskId }));
  const made = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }, { kind: 'add-reviewer', team: 'team-2', displayName: 'Ana', accountId: null }] }));
  const [team] = made.createdIds as string[];
  unwrap(await t.call('editDesk', { deskId, edits: ['1001', '1002', '1009'].map((id) => ({ kind: 'set-steps', request: id, steps: [{ team, days: 2, reviewer: null }] })) }));
  for (const id of ['1001', '1002']) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
  return deskId;
}

describe('getDashboard', () => {
  it('a new desk: not enough history yet, but the load and the requests at risk are there already', async () => {
    const t = setup();
    const deskId = await desk(t);
    const board = unwrap(await t.call('getDashboard', { deskId }));
    expect(board.record).toEqual({ state: 'not-enough-history', resolved: 0, needed: 5 });
    expect(board.isSample).toBe(false);
    expect(board.trend).toHaveLength(12);
    expect(board.trend.every((week) => week.percent === null)).toBe(true);
    // Ana: DESK-1 Monday and Tuesday, DESK-2 Wednesday and Thursday: four of this week's five days.
    expect(board.load.weeks[0]).toEqual({ from: '2027-01-04', label: 'This week' });
    expect(board.load.rows).toHaveLength(1);
    expect(board.load.rows[0].cells[0]).toMatchObject({ booked: 4, available: 5, level: 'busy', label: '4 of 5 days' });
    expect(board.load.rows[0].cells[1]).toMatchObject({ booked: 0, available: 5, level: 'light' });
    // DESK-1 finishes Tuesday after its Monday promise; DESK-2 finishes Thursday after Wednesday; DESK-9 has no place.
    expect(board.atRisk.map((risk) => [risk.key, risk.reason])).toEqual([
      ['DESK-1', 'late'],
      ['DESK-2', 'late'],
      ['DESK-9', 'no-place'],
    ]);
    expect(board.names.reviewers[board.load.rows[0].reviewer]).toBe('Ana');
  });

  it('with five resolved requests in the ledger, the share kept against the first promise', async () => {
    const t = setup();
    const deskId = await desk(t);
    const rows: Array<[string, string, string]> = [
      ['2001', '2026-12-18', '2026-12-17'],
      ['2002', '2026-12-18', '2026-12-18'],
      ['2003', '2026-12-21', '2026-12-23'],
      ['2004', '2026-12-30', '2026-12-29'],
      ['2005', '2027-01-04', '2027-01-04'],
    ];
    for (const [issue, first, resolved] of rows) {
      expect(await t.db.promise_ledger.insert({ desk_id: deskId, issue_id: issue, first_promised: first, resolved_on: resolved, updated_at: '2027-01-04T09:00:00.000Z' })).toEqual({ ok: true });
    }
    // Another desk's ledger is not this desk's record.
    await t.db.promise_ledger.insert({ desk_id: 'other-desk', issue_id: '3001', first_promised: '2026-12-01', resolved_on: '2026-12-20', updated_at: '2027-01-04T09:00:00.000Z' });
    const board = unwrap(await t.call('getDashboard', { deskId }));
    expect(board.record).toMatchObject({ state: 'ready', kept: 4, missed: 1, percent: 80 });
    expect(board.trend[11]).toMatchObject({ weekOf: '2027-01-04', resolved: 1, kept: 1, percent: 100 });
  });

  it('a desk that is not there', async () => {
    const t = setup();
    expect(await t.call('getDashboard', { deskId: 'nope' })).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED' } });
  });
});

describe('listMyDesks, for the dashboard gadget picker', () => {
  it('lists only the desks whose space the caller can see as an agent; removed sample desks never', async () => {
    const db = createMemoryTables();
    const desk = (deskId: string, projectId: string, projectKey: string, isSample = false) =>
      db.desks.insert(rowOf('desks', { desk_id: deskId, project_id: projectId, project_key: projectKey, is_sample: isSample }));
    await desk('desk-a', '10000', 'LEGAL');
    await desk('desk-b', '20000', 'HR');
    await desk('desk-c', '30000', 'HQSA', true);
    await desk('desk-old', 'removed-desk-old', 'REMOVED', true);
    const rights: RightsSource = {
      inSpace: async (_who, projectId) => ({ browse: true, agent: projectId !== '20000', spaceAdmin: false }),
      isJiraAdmin: async () => false,
      canSeeRequest: async () => false,
    };
    const service = dashboardService({ tables: db, rights, now: () => '2027-01-04T09:00:00.000Z' });
    const listed = await service.listMyDesks!(undefined, LEAD);
    expect(listed).toEqual({
      ok: true,
      // By space key.
      data: [
        { deskId: 'desk-c', projectId: '30000', projectKey: 'HQSA', isSample: true },
        { deskId: 'desk-a', projectId: '10000', projectKey: 'LEGAL', isSample: false },
      ],
    });
  });

  it('a portal customer or an unlicensed account is shown no desk at all', async () => {
    const db = createMemoryTables();
    await db.desks.insert(rowOf('desks', { desk_id: 'desk-a', project_id: '10000', project_key: 'LEGAL' }));
    const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => false };
    const service = dashboardService({ tables: db, rights, now: () => '2027-01-04T09:00:00.000Z' });
    for (const accountType of ['customer', 'unlicensed'] as const) expect(await service.listMyDesks!(undefined, { ...LEAD, accountType })).toEqual({ ok: true, data: [] });
  });

  it("when Jira can't say for a space, that desk is left out rather than shown", async () => {
    const db = createMemoryTables();
    await db.desks.insert(rowOf('desks', { desk_id: 'desk-a', project_id: '10000', project_key: 'LEGAL' }));
    const rights: RightsSource = { inSpace: async () => null, isJiraAdmin: async () => null, canSeeRequest: async () => null };
    expect(await dashboardService({ tables: db, rights, now: () => '2027-01-04T09:00:00.000Z' }).listMyDesks!(undefined, LEAD)).toEqual({ ok: true, data: [] });
  });
});
