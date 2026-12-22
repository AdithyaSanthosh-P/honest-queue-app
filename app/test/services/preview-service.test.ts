/**
 * getPlanInput (wave 2, C): the queue's scheduler input for the live drag preview, for desk leads.
 * It holds only IDs, steps, days off, holidays and the policy: no titles and no names, so the
 * queue page's Frame never gets more than the page already shows. A preview worked out from it
 * equals what `reorderRequests` then records. Verify: `npm test -- preview-service`.
 */
import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import { previewOrder } from '../../src/frame/drag-preview/preview';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { deskService } from '../../src/services/desk/service';
import { previewService } from '../../src/services/preview/service';
import { createFakeJira } from '../mocks/fake-jira';
import { createMemoryTables } from '../mocks/memory-tables';

const SPACE = '10000';
const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };

function setup() {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const inJira = [
    { id: '1001', key: 'DESK-1', summary: 'Globex DPA', duedate: '2027-01-04' },
    { id: '1002', key: 'DESK-2', summary: 'Initech SOW', duedate: '2027-01-06' },
    { id: '1003', key: 'DESK-3', summary: 'Hooli NDA', duedate: null },
  ];
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, () => ({
    status: 200,
    body: { issues: inJira.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true },
  }));
  jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: 'lead-1', displayName: 'Dana Lead' } });
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [] } });
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => true };
  let clock = Date.parse('2027-01-04T09:00:00.000Z');
  let ids = 0;
  const deps = {
    tables: db,
    jira: jiraClient(jira, { sleep: async () => undefined }),
    now: () => new Date((clock += 1000)).toISOString(),
    newId: (prefix: string) => `${prefix}-${(ids += 1)}`,
    enqueue: async () => undefined,
  };
  const services = { ...deskService({ ...deps, rights }), ...previewService(deps) };
  const call = async <K extends ResolverName>(name: K, request: unknown): Promise<ResultOf<K>> => {
    const service = services[name] as ((request: unknown, caller: Caller) => Promise<ResultOf<K>>) | undefined;
    if (!service) throw new Error(`no service ${name}`);
    return service(request, LEAD);
  };
  /** Moves the clock to `iso`. */
  const at = (iso: string) => {
    clock = Date.parse(iso);
  };
  return { call, at };
}

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

/** Ana Ruiz does Legal, one request a day, all three placed. */
async function desk(t: ReturnType<typeof setup>) {
  const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
  unwrap(await t.call('syncDesk', { deskId }));
  const made = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }, { kind: 'add-reviewer', team: 'team-2', displayName: 'Ana Ruiz', accountId: null }] }));
  const [team] = made.createdIds as string[];
  unwrap(await t.call('editDesk', { deskId, edits: ['1001', '1002', '1003'].map((id) => ({ kind: 'set-steps', request: id, steps: [{ team, days: 1, reviewer: null }] })) }));
  for (const id of ['1001', '1002', '1003']) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
  return { deskId };
}

describe('getPlanInput', () => {
  it('holds the queue in order with steps and the calendar, and no titles or names', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const view = unwrap(await t.call('getPlanInput', { deskId }));
    expect(view.input.requests.map((request) => request.id)).toEqual(['1001', '1002', '1003']);
    expect(view.input.requests[0]).toMatchObject({ promisedDate: '2027-01-04', steps: [{ days: 1 }] });
    expect(view.input.teams.every((team) => team.name === '')).toBe(true);
    expect(view.input.reviewers.every((reviewer) => reviewer.name === '')).toBe(true);
    const text = JSON.stringify(view);
    for (const secret of ['Globex', 'Initech', 'Hooli', 'Ana', 'Legal', 'DESK-1']) expect(text).not.toContain(secret);
    expect(view.deskRevision).toBeGreaterThan(0);
  });

  it('a preview from it equals what reorderRequests records for that order', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const view = unwrap(await t.call('getPlanInput', { deskId }));
    const order = ['1003', '1002', '1001'];
    const preview = previewOrder(view.input, order);
    expect(preview.newlyLate.has('1001')).toBe(true);
    // Someone newly misses a promise, so the server asks for a reason and says what would move.
    const refused = await t.call('reorderRequests', { deskId, expectedRevision: view.deskRevision, order });
    if (refused.ok || refused.error.code !== 'INVALID_INPUT') throw new Error('expected the server to ask for a reason');
    const would = refused.error.details as { impacts: unknown[]; newlyLate: string[] };
    expect(preview.impacts).toEqual(would.impacts);
    expect([...preview.newlyLate].sort()).toEqual([...would.newlyLate].sort());
  });

  it('the next morning it is the input of today, already moved on, so the preview matches what saving records (second final review, 5.2)', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    // Tuesday: nothing saved since Monday, when Ana was planned to do DESK-1.
    t.at('2027-01-05T09:00:00.000Z');
    const view = unwrap(await t.call('getPlanInput', { deskId }));
    expect(view.input.today).toBe('2027-01-05');
    expect(view.input.requests[0]).toMatchObject({ id: '1001', steps: [{ days: 0 }] });
    const order = ['1003', '1002', '1001'];
    const preview = previewOrder(view.input, order);
    // DESK-1 was done on Monday, so putting it last makes nobody late; saving needs no reason.
    expect([...preview.newlyLate]).toEqual([]);
    const saved = unwrap(await t.call('reorderRequests', { deskId, expectedRevision: view.deskRevision, order }));
    const recorded = (saved.decision?.impacts ?? []).map((impact) => [impact.requestId, impact.finishBefore, impact.finishAfter, impact.newlyLate]);
    expect(preview.impacts.map((impact) => [impact.request, impact.finishBefore, impact.finishAfter, impact.newlyLate])).toEqual(recorded);
    expect(recorded.length).toBeGreaterThan(0);
  });

  it('says so for a desk that does not exist', async () => {
    const t = setup();
    expect(await t.call('getPlanInput', { deskId: 'desk-nope' })).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED' } });
  });
});
