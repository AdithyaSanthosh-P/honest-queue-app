/**
 * Decisions, the mirror and the portal read model (plan T-206), on the in-memory store and a fake
 * Jira that keeps issue properties and comments. Verify: `npm test -- decisions`, including the four
 * mirror tests of T-005 rule 4.
 */
import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import { DECISION_PROPERTY_KEY, type ComparePreview, type DecisionProperty } from '../../shared/offers';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { deliverMirror, recoverMirrors, type MirrorJobBody } from '../../src/services/decisions/mirror';
import { MIRROR_QUEUE_KEY } from '../../src/services/decisions/queue';
import { decisionsService } from '../../src/services/decisions/service';
import { deskService } from '../../src/services/desk/service';
import { offersService } from '../../src/services/offers/service';
import { createFakeJira, type FakeReply } from '../mocks/fake-jira';
import { createMemoryTables } from '../mocks/memory-tables';
import type { Row } from '../../shared/schema';

const SPACE = '10000';
const APP = 'app-account-1';
const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };
const CUSTOMER: Caller = { accountId: 'cust-1', accountType: 'customer', extension: { request: { key: 'DESK-1' } } };

interface Issue {
  id: string;
  key: string;
  summary: string;
  duedate: string | null;
}

interface Note {
  id: string;
  text: string;
  jsdPublic: boolean;
  author: string;
}

function setup() {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const inJira: Issue[] = [];
  const properties = new Map<string, unknown>(); // by issue ID
  const notes = new Map<string, Note[]>(); // by issue key
  const visibleToCustomer = new Set<string>();
  /** Set to make the next property write answer this, once. */
  const failNext: { put: FakeReply | null } = { put: null };
  const idOf = (keyOrId: string) => inJira.find((issue) => issue.key === keyOrId || issue.id === keyOrId)?.id ?? null;
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, () => ({
    status: 200,
    body: { issues: inJira.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true },
  }));
  jira.on('GET', /\/rest\/api\/3\/myself$/, (call) => ({ status: 200, body: call.actor === 'app' ? { accountId: APP, displayName: 'Honest Queue' } : { accountId: 'lead-1', displayName: 'Dana Lead' } }));
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [] } });
  jira.on('GET', /properties\/honestQueue\.decision$/, (call) => {
    const id = idOf(call.path.split('/')[5]);
    if (id === null) return { status: 404 };
    return properties.has(id) ? { status: 200, body: { key: DECISION_PROPERTY_KEY, value: properties.get(id) } } : { status: 404 };
  });
  jira.on('PUT', /properties\/honestQueue\.decision$/, (call) => {
    if (failNext.put) {
      const reply = failNext.put;
      failNext.put = null;
      return reply;
    }
    const id = idOf(call.path.split('/')[5]);
    if (id === null) return { status: 404 };
    properties.set(id, call.body);
    return { status: 200 };
  });
  jira.on('GET', /\/comment\?/, (call) => {
    const key = call.path.split('/')[5];
    if (idOf(key) === null) return { status: 404 };
    const query = new URLSearchParams(call.path.split('?')[1]);
    const startAt = Number(query.get('startAt') ?? '0');
    const maxResults = Number(query.get('maxResults') ?? '50');
    const all = [...(notes.get(key) ?? [])].reverse();
    const list = all.slice(startAt, startAt + maxResults);
    return { status: 200, body: { startAt, maxResults, total: all.length, comments: list.map((note) => ({ id: note.id, jsdPublic: note.jsdPublic, author: { accountId: note.author }, body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: note.text }] }] } })) } };
  });
  jira.on('POST', /\/comment$/, (call) => {
    const key = call.path.split('/')[5];
    if (idOf(key) === null) return { status: 404 };
    const body = call.body as { body: { content: Array<{ content: Array<{ text: string }> }> }; properties?: Array<{ value: { internal: boolean } }> };
    const text = body.body.content.map((paragraph) => paragraph.content.map((piece) => piece.text).join('')).join('\n');
    const list = notes.get(key) ?? [];
    const note: Note = { id: `c${list.length + 1}`, text, jsdPublic: !(body.properties?.[0]?.value.internal ?? false), author: APP };
    notes.set(key, [...list, note]);
    return { status: 201, body: { id: note.id } };
  });
  jira.on('GET', /servicedeskapi\/request\//, (call) => {
    const key = call.path.split('/').pop() as string;
    const id = idOf(key);
    return id !== null && visibleToCustomer.has(key) ? { status: 200, body: { issueId: id, issueKey: key } } : { status: 404 };
  });
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => false };
  const clock = { now: Date.parse('2027-01-04T09:00:00.000Z') };
  let ids = 0;
  const queued: MirrorJobBody[] = [];
  const deps = {
    tables: db,
    jira: jiraClient(jira, { sleep: async () => undefined }),
    now: () => new Date((clock.now += 1000)).toISOString(),
    newId: (prefix: string) => `${prefix}-${(ids += 1)}`,
    enqueue: async (job: MirrorJobBody) => {
      queued.push(job);
    },
  };
  const services = { ...deskService({ ...deps, rights }), ...offersService(deps), ...decisionsService(deps) };
  const call = async <K extends ResolverName>(name: K, request: unknown, caller: Caller = LEAD): Promise<ResultOf<K>> => {
    const service = services[name] as ((request: unknown, caller: Caller) => Promise<ResultOf<K>>) | undefined;
    if (!service) throw new Error(`no service ${name}`);
    return service(request, caller);
  };
  const notesOn = (key: string) => (notes.get(key) ?? []).filter((note) => note.author === APP && !note.jsdPublic);
  const puts = () => jira.calls.filter((entry) => entry.method === 'PUT').length;
  const addOthersComment = (key: string, text: string) => notes.set(key, [...(notes.get(key) ?? []), { id: `o${(notes.get(key) ?? []).length + 1}`, text, jsdPublic: true, author: 'someone-else' }]);
  return { db, jira, inJira, properties, notesOn, addOthersComment, puts, failNext, visibleToCustomer, clock, queued, deps, call };
}

type Setup = ReturnType<typeof setup>;

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

/** Ana's desk: DESK-1 and DESK-2 placed (one day each), rushes DESK-9 and DESK-8 waiting. */
async function desk(t: Setup) {
  t.inJira.push({ id: '1001', key: 'DESK-1', summary: 'Globex DPA', duedate: '2027-01-05' });
  t.inJira.push({ id: '1002', key: 'DESK-2', summary: 'Initech SOW', duedate: '2027-01-06' });
  t.inJira.push({ id: '1009', key: 'DESK-9', summary: 'RUSH: Acquisition NDA', duedate: '2027-01-05' });
  t.inJira.push({ id: '1008', key: 'DESK-8', summary: 'RUSH: Board pack', duedate: '2027-01-08' });
  const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
  unwrap(await t.call('syncDesk', { deskId }));
  const made = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }, { kind: 'add-reviewer', team: 'team-2', displayName: 'Ana', accountId: null }] }));
  const [team] = made.createdIds as string[];
  unwrap(await t.call('editDesk', { deskId, edits: ['1001', '1002', '1009', '1008'].map((id) => ({ kind: 'set-steps', request: id, steps: [{ team, days: 1, reviewer: null }] })) }));
  for (const id of ['1001', '1002']) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
  return { deskId };
}

/** Accepts `rush` at the top and answers the decision ID and its queue job. */
async function acceptAtTop(t: Setup, rush: string, retryId: string) {
  const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: rush, placements: [{ kind: 'top' }] }));
  const data = unwrap(
    await t.call('acceptOffer', { previewId: preview.previewId, offerId: preview.offers[0].offerId, position: 0, reason: 'The board meets on Friday', reasonCategory: 'leadership-priority', retryId }),
  );
  const job = t.queued.at(-1) as MirrorJobBody;
  expect(job).toEqual({ deskId: preview.deskId, revision: data.deskRevision });
  return { decisionId: data.decision.decisionId, job };
}

describe('the mirror', () => {
  it('writes one property and one internal note on the rush request and on each moved request; the record shows it', async () => {
    const t = setup();
    await desk(t);
    const { decisionId, job } = await acceptAtTop(t, '1009', 'retry-1');
    expect(await deliverMirror(t.deps, job)).toEqual({ done: 3, failed: 0, pending: 0 });
    expect(t.properties.get('1009')).toMatchObject({ decisionId, role: 'rush' });
    expect(t.properties.get('1001')).toMatchObject({ decisionId, role: 'moved', reasonCategory: 'leadership-priority' });
    for (const key of ['DESK-9', 'DESK-1', 'DESK-2']) expect(t.notesOn(key)).toHaveLength(1);
    // The moved request's note names neither the rush nor the lead's words (final review, section 4 #2).
    expect(t.notesOn('DESK-1')[0].text).toContain('approved taking a rush request ahead of this request');
    expect(t.notesOn('DESK-1')[0].text).not.toContain('Acquisition NDA');
    expect(t.notesOn('DESK-1')[0].text).toContain(`Honest Queue record ${decisionId}`);
    const record = unwrap(await t.call('getDecision', { decisionId }));
    expect(record.mirror.map((entry) => [entry.requestId, entry.property, entry.note])).toEqual([
      ['1009', 'done', 'done'],
      ['1001', 'done', 'done'],
      ['1002', 'done', 'done'],
    ]);
  });

  it('rule 4: a lost queue push is recovered by the daily run, and a second run has nothing to do', async () => {
    const t = setup();
    await desk(t);
    const { decisionId } = await acceptAtTop(t, '1009', 'retry-1');
    t.queued.length = 0; // the push never reached the queue
    expect(unwrap(await t.call('getDecision', { decisionId })).mirror.every((entry) => entry.note === 'pending')).toBe(true);
    const writesBefore = t.jira.calls.filter((entry) => entry.method !== 'GET').length;
    // The daily run only puts the job back on the queue, under the desk's lock (security review, 2).
    expect(await recoverMirrors(t.deps)).toMatchObject({ requeued: 1 });
    expect(t.jira.calls.filter((entry) => entry.method !== 'GET').length).toBe(writesBefore);
    expect(t.queued).toHaveLength(1);
    await deliverMirror(t.deps, t.queued[0]);
    expect(t.notesOn('DESK-1')).toHaveLength(1);
    expect(t.properties.get('1002')).toMatchObject({ decisionId });
    expect(await recoverMirrors(t.deps)).toMatchObject({ requeued: 0 });
  });

  it('rule 4: the same job delivered twice writes one note and one property per request', async () => {
    const t = setup();
    await desk(t);
    const { job } = await acceptAtTop(t, '1009', 'retry-1');
    await deliverMirror(t.deps, job);
    const putsAfterFirst = t.puts();
    expect(await deliverMirror(t.deps, job)).toEqual({ done: 3, failed: 0, pending: 0 });
    // Even with the status rows lost, the marker and the revision stop a second write.
    for (const row of t.db.dump('mirror_status')) await t.db.mirror_status.update({ decision_id: row.decision_id as string, issue_id: row.issue_id as string }, { property_state: 'pending', note_state: 'pending' });
    await deliverMirror(t.deps, job);
    for (const key of ['DESK-9', 'DESK-1', 'DESK-2']) expect(t.notesOn(key)).toHaveLength(1);
    expect(t.puts()).toBe(putsAfterFirst);
  });

  it('rule 4: two decisions delivered in reverse order leave the newer property', async () => {
    const t = setup();
    await desk(t);
    const older = await acceptAtTop(t, '1009', 'retry-1');
    const newer = await acceptAtTop(t, '1008', 'retry-2');
    await deliverMirror(t.deps, newer.job);
    await deliverMirror(t.deps, older.job);
    expect(t.properties.get('1001')).toMatchObject({ decisionId: newer.decisionId });
    expect((t.properties.get('1001') as DecisionProperty).deskRevision).toBe(newer.job.revision);
    // Both notes are there: each decision is on record on the request.
    expect(t.notesOn('DESK-1')).toHaveLength(2);
  });

  it('rule 4: a crash after Jira accepted the writes but before the app recorded them does not write twice', async () => {
    const t = setup();
    await desk(t);
    const { job } = await acceptAtTop(t, '1009', 'retry-1');
    const realUpdate = t.db.mirror_status.update;
    t.db.mirror_status.update = async () => {
      throw new Error('the function stopped');
    };
    await expect(deliverMirror(t.deps, job)).rejects.toThrow('the function stopped');
    t.db.mirror_status.update = realUpdate;
    const putsBefore = t.puts();
    expect(await deliverMirror(t.deps, job)).toEqual({ done: 3, failed: 0, pending: 0 });
    for (const key of ['DESK-9', 'DESK-1', 'DESK-2']) expect(t.notesOn(key)).toHaveLength(1);
    // DESK-9's property was written before the crash; only the two not yet reached are written now.
    expect(t.puts() - putsBefore).toBe(2);
  });

  it('a passing Jira failure is tried again; a request gone from Jira is left as failed, in plain words', async () => {
    const t = setup();
    await desk(t);
    const { decisionId, job } = await acceptAtTop(t, '1009', 'retry-1');
    t.failNext.put = { status: 503, body: { errorMessages: ['busy'] } };
    t.inJira.splice(
      t.inJira.findIndex((issue) => issue.id === '1002'),
      1,
    );
    expect(await deliverMirror(t.deps, job)).toEqual({ done: 1, failed: 1, pending: 1 });
    let record = unwrap(await t.call('getDecision', { decisionId }));
    expect(record.mirror.find((entry) => entry.requestId === '1009')).toMatchObject({ property: 'pending', note: 'done', problem: "Jira couldn't be reached. It will be tried again." });
    expect(record.mirror.find((entry) => entry.requestId === '1002')).toMatchObject({ property: 'failed', problem: 'The request is no longer in Jira, or the app can no longer see it.' });
    expect(await deliverMirror(t.deps, job)).toEqual({ done: 2, failed: 1, pending: 0 });
    record = unwrap(await t.call('getDecision', { decisionId }));
    expect(record.mirror.find((entry) => entry.requestId === '1009')).toMatchObject({ property: 'done', note: 'done', problem: null });
  });
});

describe('reading decisions', () => {
  it('lists a desk\'s decisions newest first, and only those a request was in', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const first = await acceptAtTop(t, '1009', 'retry-1');
    const second = await acceptAtTop(t, '1008', 'retry-2');
    const all = unwrap(await t.call('listDecisions', { deskId }));
    expect(all.map((summary) => summary.decisionId)).toEqual([second.decisionId, first.decisionId]);
    expect(all[1]).toMatchObject({ kind: 'accept', rushKey: 'DESK-9', rushTitle: 'RUSH: Acquisition NDA', outcome: 'placed', approvedByName: 'Dana Lead', movedCount: 2, newlyLateCount: 0 });
    expect(unwrap(await t.call('listDecisions', { deskId, requestId: '1009' })).map((summary) => summary.decisionId)).toEqual([second.decisionId, first.decisionId]);
    expect(unwrap(await t.call('listDecisions', { deskId, requestId: '1008' })).map((summary) => summary.decisionId)).toEqual([second.decisionId]);
    expect(await t.call('getDecision', { decisionId: 'nope' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe('the portal', () => {
  it('shows a requester only their promise, the expected finish from today\'s plan, and when and why it moved', async () => {
    const t = setup();
    await desk(t);
    t.visibleToCustomer.add('DESK-1');
    expect(unwrap(await t.call('getPortalPromise', { requestKey: 'DESK-1' }, CUSTOMER))).toEqual({
      state: 'promised',
      promisedDate: '2027-01-05',
      expectedFinish: '2027-01-04',
      expected: 'on-time',
      moved: null,
    });
    const { job } = await acceptAtTop(t, '1009', 'retry-1');
    await deliverMirror(t.deps, job);
    const after = unwrap(await t.call('getPortalPromise', { requestKey: 'DESK-1' }, CUSTOMER));
    expect(after).toEqual({ state: 'promised', promisedDate: '2027-01-05', expectedFinish: '2027-01-05', expected: 'on-time', moved: { on: '2027-01-04', reasonCategory: 'leadership-priority' } });
    // Nothing about anyone else, and not the lead's own words.
    expect(JSON.stringify(after)).not.toMatch(/DESK-9|Acquisition|Dana|board meets|lead-1/i);
  });

  it('reads nothing when Jira does not show the request to this person', async () => {
    const t = setup();
    await desk(t);
    const before = t.jira.calls.length;
    expect(await t.call('getPortalPromise', { requestKey: 'DESK-2' }, CUSTOMER)).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(t.jira.calls.slice(before).map((entry) => entry.path)).toEqual(['/rest/servicedeskapi/request/DESK-2']);
    expect(await t.call('getPortalPromise', { requestKey: 'not a key' }, CUSTOMER)).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
  });

  it('a request with no promised date, or on no desk, shows nothing', async () => {
    const t = setup();
    await desk(t);
    t.inJira.push({ id: '3001', key: 'OTHER-1', summary: 'Elsewhere', duedate: '2027-01-05' });
    t.visibleToCustomer.add('OTHER-1');
    expect(unwrap(await t.call('getPortalPromise', { requestKey: 'OTHER-1' }, CUSTOMER))).toEqual({ state: 'none' });
  });
});

describe('the daily run', () => {
  it('clears comparisons older than a day and keeps newer ones', async () => {
    const t = setup();
    await desk(t);
    unwrap(await t.call('compareOffers', { requestId: '1009' }));
    t.clock.now += 25 * 3_600_000;
    unwrap(await t.call('compareOffers', { requestId: '1009' }));
    expect(await recoverMirrors(t.deps)).toMatchObject({ previewsCleared: 1 });
    expect(t.db.dump('previews')).toHaveLength(1);
  });
});

describe("the security review of T-206", () => {
  it('MUST 1: the property a customer can read holds only what the portal shows: no other request, no account', async () => {
    const t = setup();
    await desk(t);
    const { job } = await acceptAtTop(t, '1009', 'retry-1');
    await deliverMirror(t.deps, job);
    for (const id of ['1009', '1001', '1002']) {
      expect(Object.keys(t.properties.get(id) as object).sort()).toEqual(['approvedAt', 'decisionId', 'deskRevision', 'reasonCategory', 'role']);
    }
    expect(JSON.stringify(t.properties.get('1001'))).not.toMatch(/DESK-9|lead-1/);
  });

  it('MUST 2: recovery puts owed jobs on the hq-mirror queue under the desk lock and writes nothing to Jira itself', async () => {
    const t = setup();
    await desk(t);
    await acceptAtTop(t, '1009', 'retry-1');
    t.queued.length = 0;
    const before = t.jira.calls.length;
    await recoverMirrors(t.deps);
    expect(t.jira.calls.slice(before).filter((entry) => entry.method !== 'GET')).toEqual([]);
    expect(t.queued).toHaveLength(1);
    expect(MIRROR_QUEUE_KEY).toBe('hq-mirror');
  });

  it('MUST 3: recovery filters decisions by date in the query and visits at most a set number of desks', async () => {
    const t = setup();
    await desk(t);
    const original = t.db.dump('desks')[0];
    for (const n of [2, 3]) await t.db.desks.insert({ ...(original as Row<'desks'>), desk_id: `desk-extra-${n}`, project_id: `2000${n}` });
    const queries: Array<Record<string, unknown> | undefined> = [];
    const find = t.db.decisions.find;
    t.db.decisions.find = async (where, options) => {
      queries.push(options as Record<string, unknown> | undefined);
      return find(where, options);
    };
    await recoverMirrors(t.deps, { maxDesks: 2 });
    t.db.decisions.find = find;
    expect(queries).toHaveLength(2);
    for (const options of queries) expect(options?.above).toMatchObject({ column: 'approved_at' });
  });

  it('SHOULD 5: one job writes to at most a set number of requests; the rest go in the next delivery', async () => {
    const t = setup();
    await desk(t);
    const { job } = await acceptAtTop(t, '1009', 'retry-1');
    expect(await deliverMirror(t.deps, job, { maxRequests: 2 })).toEqual({ done: 2, failed: 0, pending: 1 });
    expect(await deliverMirror(t.deps, job, { maxRequests: 2 })).toEqual({ done: 3, failed: 0, pending: 0 });
  });

  it('SHOULD 6: a reason kind the app does not know is never shown in the portal', async () => {
    const t = setup();
    await desk(t);
    t.visibleToCustomer.add('DESK-1');
    t.properties.set('1001', { decisionId: 'd', deskRevision: 99, role: 'moved', approvedAt: '2027-01-04T09:00:00.000Z', reasonCategory: 'Ask Dana about Acquisition' });
    const promise = unwrap(await t.call('getPortalPromise', { requestKey: 'DESK-1' }, CUSTOMER));
    expect(promise).toMatchObject({ moved: { on: '2027-01-04', reasonCategory: null } });
  });

  it('SHOULD 7: the app finds its own note even behind more than 100 newer comments', async () => {
    const t = setup();
    await desk(t);
    const { job } = await acceptAtTop(t, '1009', 'retry-1');
    await deliverMirror(t.deps, job);
    for (let index = 0; index < 120; index += 1) t.addOthersComment('DESK-1', `comment ${index}`);
    for (const row of t.db.dump('mirror_status')) await t.db.mirror_status.update({ decision_id: row.decision_id as string, issue_id: row.issue_id as string }, { note_state: 'pending' });
    await deliverMirror(t.deps, job);
    expect(t.notesOn('DESK-1')).toHaveLength(1);
  });
});

describe('final review R-D: what the portal promises', () => {
  it('(#7) a date the plan is not sure of is never shown as on time: the team needs more information', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    t.visibleToCustomer.add('DESK-2');
    // DESK-1, ahead of DESK-2, has no size any more: DESK-2's date rests on work nobody has sized.
    const team = String(t.db.dump('teams')[0].team_id);
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-steps', request: '1001', steps: [{ team, days: null, reviewer: null }] }] }));
    const promise = unwrap(await t.call('getPortalPromise', { requestKey: 'DESK-2' }, CUSTOMER));
    expect(promise).toMatchObject({ state: 'promised', promisedDate: '2027-01-06' });
    if (promise.state !== 'promised') return;
    expect(promise.expected).not.toBe('on-time');
    expect(promise.expected).toBe('needs-info');
  });

  it('(frozen clock) a sample desk says so, and the day it moved is the sample day, not the day of the visit', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    await t.db.desks.update({ desk_id: deskId }, { clock_mode: 'frozen', frozen_today: '2027-01-04', is_sample: true });
    t.visibleToCustomer.add('DESK-1');
    t.clock.now = Date.parse('2027-01-24T20:00:00.000Z');
    const { job } = await acceptAtTop(t, '1009', 'retry-1');
    await deliverMirror(t.deps, job);
    const promise = unwrap(await t.call('getPortalPromise', { requestKey: 'DESK-1' }, CUSTOMER));
    expect(promise).toMatchObject({ state: 'promised', sample: true, moved: { on: '2027-01-04' } });
    // The note on the request says it is a sample too.
    expect(JSON.stringify(t.notesOn('DESK-1'))).toMatch(/Sample desk: this plan is pinned to Mon 4 Jan/);
  });
});
