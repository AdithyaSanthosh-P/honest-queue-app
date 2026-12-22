import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { dashboardService } from '../../src/services/dashboard/service';
import { recordPromiseEvent } from '../../src/services/dashboard/ledger';
import { deskService } from '../../src/services/desk/service';
import { createFakeJira, type FakeCall } from '../mocks/fake-jira';
import { createMemoryTables } from '../mocks/memory-tables';

/**
 * Coord's review of D, MUST 1: the first promise can't be rewritten. The ledger row is written,
 * if it isn't there yet, the moment a request first has a promise on a desk: when it arrives with
 * one, when a sync or an edit in the app first gives it one, and with the old promise just before
 * any promise edit in the app. A row with no first promise is filled once; a first promise is
 * never overwritten.
 */

const SPACE = '10000';
const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };

function setup() {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const issues = [{ id: '1001', key: 'DESK-1', summary: 'Globex DPA', duedate: '2027-01-05' as string | null, resolved: null as string | null }];
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, () => ({ status: 200, body: { issues: issues.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true } }));
  jira.on('GET', /\/rest\/api\/3\/issue\/\d+\?/, (call: FakeCall) => {
    const issue = issues.find((candidate) => call.path.includes(`/issue/${candidate.id}?`));
    return issue ? { status: 200, body: { id: issue.id, fields: { resolutiondate: issue.resolved } } } : { status: 404 };
  });
  jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: LEAD.accountId, displayName: 'Dana Lead' } });
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [] } });
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => false };
  let clock = Date.parse('2027-01-04T09:00:00.000Z');
  let ids = 0;
  const deps = { tables: db, jira: jiraClient(jira, { sleep: async () => undefined }), now: () => new Date((clock += 1000)).toISOString(), newId: (prefix: string) => `${prefix}-${(ids += 1)}` };
  const services = { ...deskService({ ...deps, rights }), ...dashboardService({ ...deps, rights }) };
  const call = async <K extends ResolverName>(name: K, request: unknown): Promise<ResultOf<K>> =>
    (services[name] as (request: unknown, caller: Caller) => Promise<ResultOf<K>>)(request, LEAD);
  const first = async (deskId: string) => (await db.promise_ledger.find({ desk_id: deskId, issue_id: '1001' }))[0]?.first_promised;
  return { db, deps, issues, call, first };
}

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

const resolved = { eventType: 'avi:jira:updated:issue', issue: { id: '1001' }, changelog: { items: [{ field: 'resolution', to: '10000' }] } };

describe('the first promise is written when a request first has one, and never rewritten', () => {
  it("coord's case: due Monday 5th, the lead moves the promise to Friday 9th in the app, resolved Wednesday 7th: a miss", async () => {
    const t = setup();
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('syncDesk', { deskId }));
    // Arriving with a promise writes it.
    expect(await t.first(deskId)).toBe('2027-01-05');
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-promised-date', request: '1001', promisedDate: '2027-01-09' }] }));
    expect(await t.first(deskId)).toBe('2027-01-05');
    t.issues[0].resolved = '2027-01-07T10:00:00.000+0000';
    await recordPromiseEvent(t.deps, resolved);
    const [row] = await t.db.promise_ledger.find({ desk_id: deskId, issue_id: '1001' });
    expect(row).toMatchObject({ first_promised: '2027-01-05', resolved_on: '2027-01-07' });
  });

  it('a request that arrives with no promise: its first promise is the first one an edit in the app gives it', async () => {
    const t = setup();
    t.issues[0].duedate = null;
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('syncDesk', { deskId }));
    expect(await t.first(deskId)).toBeUndefined();
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-promised-date', request: '1001', promisedDate: '2027-01-08' }] }));
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-promised-date', request: '1001', promisedDate: '2027-01-12' }] }));
    expect(await t.first(deskId)).toBe('2027-01-08');
  });

  it('a request that first gets a due date in Jira: the next sync writes it; a later change does not', async () => {
    const t = setup();
    t.issues[0].duedate = null;
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('syncDesk', { deskId }));
    t.issues[0].duedate = '2027-01-06';
    unwrap(await t.call('syncDesk', { deskId }));
    t.issues[0].duedate = '2027-01-15';
    unwrap(await t.call('syncDesk', { deskId }));
    expect(await t.first(deskId)).toBe('2027-01-06');
  });

  it('a row written with no promise (resolved without one) is filled once when a promise appears, then never again', async () => {
    const t = setup();
    t.issues[0].duedate = null;
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('syncDesk', { deskId }));
    t.issues[0].resolved = '2027-01-04T10:00:00.000+0000';
    await recordPromiseEvent(t.deps, resolved);
    expect(await t.db.promise_ledger.find({ desk_id: deskId, issue_id: '1001' })).toMatchObject([{ first_promised: null, resolved_on: '2027-01-04' }]);
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-promised-date', request: '1001', promisedDate: '2027-01-08' }] }));
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-promised-date', request: '1001', promisedDate: '2027-01-11' }] }));
    expect(await t.first(deskId)).toBe('2027-01-08');
  });

  it("a created event for a request already on a desk writes the desk's promise if none is recorded", async () => {
    const t = setup();
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('syncDesk', { deskId }));
    await t.db.promise_ledger.removeBefore({ desk_id: deskId }, { column: 'updated_at', value: '9999-12-31T23:59:59.999Z' });
    expect(await recordPromiseEvent(t.deps, { eventType: 'avi:jira:created:issue', issue: { id: '1001' } })).toBe('recorded');
    expect(await t.first(deskId)).toBe('2027-01-05');
  });
});
