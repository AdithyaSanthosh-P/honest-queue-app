/**
 * Access rules (plan T-203). Verify: `npm test -- access`; a table of 6 user types × 3 checks.
 */
import { describe, expect, it } from 'vitest';
import { RESOLVERS, type Caller, type ResolverName } from '../../shared';
import { jiraClient } from '../../src/jira/client';
import {
  createAccessCheck,
  jiraRights,
  NOT_AGENT_WORDS,
  NOT_LEAD_WORDS,
  storeDesks,
  type DeskInfo,
  type DeskSource,
  type RightsSource,
  type SpaceRights,
} from '../../src/services/access';
import { createFakeJira } from '../mocks/fake-jira';
import { createMemoryTables, rowOf } from '../mocks/memory-tables';

const SPACE = '10000';
const OTHER_SPACE = '20000';
const DESK: DeskInfo = { deskId: 'desk-1', projectId: SPACE, leads: ['lead'] };
const NO_LEADS: DeskInfo = { deskId: 'desk-2', projectId: OTHER_SPACE, leads: [] };

interface Person {
  label: string;
  accountId: string;
  rights: Record<string, SpaceRights>;
  jiraAdmin: boolean;
  /** Request keys Jira shows this person in the portal. */
  sees: string[];
}

const none: SpaceRights = { browse: false, agent: false, spaceAdmin: false };
const agent: SpaceRights = { browse: true, agent: true, spaceAdmin: false };
const spaceAdmin: SpaceRights = { browse: true, agent: true, spaceAdmin: true };
const browseOnly: SpaceRights = { browse: true, agent: false, spaceAdmin: false };

const PEOPLE: Person[] = [
  { label: 'Jira admin (not a lead)', accountId: 'admin', rights: { [SPACE]: spaceAdmin, [OTHER_SPACE]: spaceAdmin }, jiraAdmin: true, sees: [] },
  { label: 'desk lead', accountId: 'lead', rights: { [SPACE]: agent, [OTHER_SPACE]: agent }, jiraAdmin: false, sees: [] },
  { label: 'space admin (not a lead)', accountId: 'space-admin', rights: { [SPACE]: spaceAdmin, [OTHER_SPACE]: spaceAdmin }, jiraAdmin: false, sees: [] },
  { label: 'agent', accountId: 'agent', rights: { [SPACE]: agent, [OTHER_SPACE]: agent }, jiraAdmin: false, sees: [] },
  { label: 'customer who raised DESK-102', accountId: 'customer', rights: { [SPACE]: browseOnly, [OTHER_SPACE]: browseOnly }, jiraAdmin: false, sees: ['DESK-102'] },
  { label: 'outsider', accountId: 'outsider', rights: {}, jiraAdmin: false, sees: [] },
];

function rightsFor(people: Person[]): RightsSource {
  const find = (who: Caller) => people.find((person) => person.accountId === who.accountId);
  return {
    inSpace: async (who, projectId) => find(who)?.rights[projectId] ?? none,
    isJiraAdmin: async (who) => find(who)?.jiraAdmin ?? false,
    canSeeRequest: async (who, key) => find(who)?.sees.includes(key) ?? false,
  };
}

const desks = (overrides: Partial<DeskSource> = {}): DeskSource => ({
  byId: async (id) => [DESK, NO_LEADS].find((desk) => desk.deskId === id) ?? null,
  byProject: async (projectId) => [DESK, NO_LEADS].find((desk) => desk.projectId === projectId) ?? null,
  ofRequest: async (id) => (id === '10102' ? DESK : null),
  ofProposal: async (id) => (id === 'proposal-1' ? DESK : null),
  ofPreview: async (id) => (id === 'preview-1' ? DESK : null),
  ofDecision: async (id) => (id === 'decision-1' ? DESK : null),
  ...overrides,
});

const caller = (accountId: string, extension: unknown = null): Caller => ({
  accountId,
  // The portal customer is what Forge reports for them (review 7); everyone else is licensed.
  accountType: accountId === 'customer' ? 'customer' : 'licensed',
  extension,
});
/** The queue page in the desk's space. */
const onDesk = { project: { id: SPACE } };
const onOtherDesk = { project: { id: OTHER_SPACE } };
const check = createAccessCheck({ rights: rightsFor(PEOPLE), desks: desks() });
const call = (name: ResolverName, request: unknown, who: Caller) => check(RESOLVERS[name], name, request, who);
const allowed = async (promise: Promise<{ ok: boolean }>) => (await promise).ok;

describe('Verify: 6 user types × 3 checks', () => {
  it('canView (open the desk), canAct (reorder it), canSeePortal (their own request in the portal)', async () => {
    const table: Array<[string, boolean, boolean, boolean]> = [];
    for (const person of PEOPLE) {
      const view = await allowed(call('getDesk', { projectId: SPACE }, caller(person.accountId, { project: { id: SPACE } })));
      const act = await allowed(call('reorderRequests', { deskId: 'desk-1', expectedRevision: 1, order: [] }, caller(person.accountId, onDesk)));
      const portal = await allowed(call('getPortalPromise', { requestKey: 'DESK-102' }, caller(person.accountId, { request: { key: 'DESK-102' } })));
      table.push([person.label, view, act, portal]);
    }
    expect(table).toEqual([
      ['Jira admin (not a lead)', true, false, false],
      ['desk lead', true, true, false],
      ['space admin (not a lead)', true, false, false],
      ['agent', true, false, false],
      ['customer who raised DESK-102', false, false, true],
      ['outsider', false, false, false],
    ]);
  });

  it('a desk that lists no leads lets the space administrators act, and nobody else', async () => {
    const act = async (accountId: string) => allowed(call('editDesk', { deskId: 'desk-2', edits: [] }, caller(accountId, onOtherDesk)));
    expect(await act('space-admin')).toBe(true);
    expect(await act('admin')).toBe(true);
    expect(await act('lead')).toBe(false);
    expect(await act('agent')).toBe(false);
  });

  it('says why in plain words: not an agent, or not a lead', async () => {
    expect(await call('getDesk', { projectId: SPACE }, caller('outsider', onDesk))).toEqual({ ok: false, error: { code: 'NOT_VISIBLE', message: NOT_AGENT_WORDS } });
    expect(await call('reorderRequests', { deskId: 'desk-1', expectedRevision: 1, order: [] }, caller('agent', onDesk))).toEqual({
      ok: false,
      error: { code: 'NO_PERMISSION', message: NOT_LEAD_WORDS },
    });
  });
});

describe('the portal (security review B1, B4)', () => {
  const portal = (who: Caller, requestKey: unknown) => call('getPortalPromise', { requestKey }, who);

  it('only the request the panel is open on: a different payload key, or no panel context, is not visible', async () => {
    expect(await portal(caller('customer', { request: { key: 'DESK-119' } }), 'DESK-102')).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(await portal(caller('customer'), 'DESK-102')).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(await portal(caller('customer', { request: { key: 'DESK-102' } }), undefined)).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
  });

  it("someone else's request, a missing one, and a Jira failure all answer the same NOT_VISIBLE", async () => {
    const failing = createAccessCheck({ rights: { ...rightsFor(PEOPLE), canSeeRequest: async () => null }, desks: desks() });
    const answers = [
      await portal(caller('outsider', { request: { key: 'DESK-102' } }), 'DESK-102'),
      await portal(caller('customer', { request: { key: 'DESK-404' } }), 'DESK-404'),
      await failing('requester', 'getPortalPromise', { requestKey: 'DESK-102' }, caller('customer', { request: { key: 'DESK-102' } })),
    ];
    for (const answer of answers) expect(answer).toEqual({ ok: false, error: { code: 'NOT_VISIBLE', message: expect.any(String) } });
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
  });
});

describe('what a call is about, and failing closed', () => {
  it('finds the desk from each kind of ID in the payload', async () => {
    const asLead = caller('lead', onDesk);
    expect(await allowed(call('explainDate', { requestId: '10102' }, asLead))).toBe(true);
    expect(await allowed(call('confirmProposal', { proposalId: 'proposal-1' }, asLead))).toBe(true);
    expect(
      await allowed(call('acceptOffer', { previewId: 'preview-1', offerId: 'o', position: 0, reason: 'r', reasonCategory: 'other', retryId: 'x' }, asLead)),
    ).toBe(true);
    expect(await allowed(call('getDecision', { decisionId: 'decision-1' }, asLead))).toBe(true);
    for (const [name, request] of [
      ['getDayGrid', { deskId: 'nope' }],
      ['confirmProposal', { proposalId: 'nope' }],
      ['acceptOffer', { previewId: 'nope' }],
      ['getDecision', { decisionId: 'nope' }],
      ['getDesk', {}],
    ] as const) {
      expect(await call(name, request, asLead), name).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    }
  });

  it("a request the desk has not read yet is judged by the issue panel's own space; a space with no desk still needs an agent", async () => {
    const panel = { project: { id: SPACE }, issue: { id: '99999', key: 'DESK-999' } };
    expect(await allowed(call('getRequestPanel', { requestId: '99999' }, caller('agent', panel)))).toBe(true);
    expect(await call('getRequestPanel', { requestId: '99999' }, caller('agent'))).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    const noDeskYet = createAccessCheck({ rights: rightsFor(PEOPLE), desks: desks({ byProject: async () => null }) });
    expect((await noDeskYet('viewer', 'getDesk', { projectId: SPACE }, caller('agent', onDesk))).ok).toBe(true);
    expect(await noDeskYet('viewer', 'getDesk', { projectId: SPACE }, caller('outsider', onDesk))).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
  });

  it('a screen in one space cannot reach a desk in another', async () => {
    expect(await call('getDayGrid', { deskId: 'desk-1' }, caller('agent', { project: { id: OTHER_SPACE } }))).toMatchObject({
      ok: false,
      error: { code: 'NOT_VISIBLE' },
    });
  });

  it('admin calls need Administer Jira; ping is open to anyone signed in', async () => {
    expect(await allowed(call('getStartState', undefined, caller('admin')))).toBe(true);
    expect(await call('seedSampleDesk', { runId: 'r', space: { kind: 'create' } }, caller('space-admin'))).toMatchObject({ ok: false, error: { code: 'NO_PERMISSION' } });
    expect(await allowed(call('ping', undefined, caller('outsider')))).toBe(true);
  });

  it('refuses when Jira or storage fails, or when the handler passes the wrong rule', async () => {
    const jiraDown = createAccessCheck({ rights: { inSpace: async () => null, isJiraAdmin: async () => null, canSeeRequest: async () => null }, desks: desks() });
    expect(await jiraDown('viewer', 'getDesk', { projectId: SPACE }, caller('agent', onDesk))).toMatchObject({ ok: false, error: { code: 'FAILED' } });
    expect(await jiraDown('admin', 'getStartState', undefined, caller('admin'))).toMatchObject({ ok: false, error: { code: 'FAILED' } });
    const storageDown = createAccessCheck({ rights: rightsFor(PEOPLE), desks: desks({ byId: () => Promise.reject(new Error('db')) }) });
    expect(await storageDown('lead', 'syncDesk', { deskId: 'desk-1' }, caller('lead', onDesk))).toMatchObject({ ok: false, error: { code: 'FAILED' } });
    expect(await check('anyone', 'reorderRequests', { deskId: 'desk-1' }, caller('outsider'))).toMatchObject({ ok: false, error: { code: 'FAILED' } });
  });
});

// ---------------------------------------------------------------- coord's security review of T-203

describe('T-203 security review fixes', () => {
  const ids = createAccessCheck({
    rights: rightsFor(PEOPLE),
    desks: desks({
      ofRequest: async (id) => (id === '10102' ? DESK : id === '20202' ? NO_LEADS : null),
      ofPreview: async (id) => (id === 'preview-1' ? DESK : id === 'preview-2' ? NO_LEADS : null),
    }),
  });

  it('1. every ID in the payload, nested ones too, must name the same desk', async () => {
    // A lead of both desks, on desk 1's screen, mixing in an ID from desk 2.
    const both = caller('space-admin', onDesk);
    for (const [name, request] of [
      ['placeAtBottom', { deskId: 'desk-1', requestId: '20202' }],
      ['explainDate', { requestId: '10102', preview: { previewId: 'preview-2', offerId: 'o' } }],
      ['getDesk', { projectId: SPACE, deskId: 'desk-2' }],
      ['acceptOffer', { previewId: 'preview-1', requestId: '20202' }],
    ] as const) {
      expect(await ids(RESOLVERS[name], name, request, both), name).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    }
    expect((await ids('viewer', 'explainDate', { requestId: '10102', preview: { previewId: 'preview-1', offerId: 'o' } }, caller('agent', onDesk))).ok).toBe(true);
  });

  it("2. a request the desk hasn't read is allowed only when it is the issue panel's own issue", async () => {
    const otherIssue = { project: { id: SPACE }, issue: { id: '88888' } };
    expect(await ids('viewer', 'getRequestPanel', { requestId: '99999' }, caller('agent', otherIssue))).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(await ids('lead', 'proposeSteps', { requestId: '99999', source: 'parser' }, caller('space-admin', { project: { id: SPACE } }))).toMatchObject({
      ok: false,
      error: { code: 'NOT_VISIBLE' },
    });
  });

  it('4. non-licensed callers, and licensed non-agents, get the same answer for a real desk as for a made-up one', async () => {
    let looked = 0;
    const counting = createAccessCheck({ rights: rightsFor(PEOPLE), desks: desks({ byId: async (id) => ((looked += 1), id === 'desk-1' ? DESK : null) }) });
    expect(await counting('viewer', 'getDayGrid', { deskId: 'desk-1' }, caller('customer', onDesk))).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(looked).toBe(0);
    const real = await counting('viewer', 'getDayGrid', { deskId: 'desk-1' }, caller('outsider', onDesk));
    const madeUp = await counting('viewer', 'getDayGrid', { deskId: 'desk-9' }, caller('outsider', onDesk));
    expect(real).toEqual(madeUp);
    expect(real).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
  });

  it('5. viewer and lead calls from a screen that names no space are refused', async () => {
    expect(await call('getDayGrid', { deskId: 'desk-1' }, caller('agent'))).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(await call('reorderRequests', { deskId: 'desk-1', expectedRevision: 1, order: [] }, caller('lead'))).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
  });

  it('6. a transport failure on the portal check answers NOT_VISIBLE, never FAILED', async () => {
    const throwing = createAccessCheck({ rights: { ...rightsFor(PEOPLE), canSeeRequest: () => Promise.reject(new Error('network')) }, desks: desks() });
    expect(await throwing('requester', 'getPortalPromise', { requestKey: 'DESK-102' }, caller('customer', { request: { key: 'DESK-102' } }))).toMatchObject({
      ok: false,
      error: { code: 'NOT_VISIBLE' },
    });
  });

  it('8. an issue on two desks is not visible from either', async () => {
    const db = createMemoryTables();
    await db.desks.insert(rowOf('desks', { desk_id: 'desk-1', project_id: SPACE }));
    await db.desks.insert(rowOf('desks', { desk_id: 'desk-2', project_id: OTHER_SPACE }));
    await db.requests.applyAt(1, rowOf('requests', { desk_id: 'desk-1', issue_id: '10102' }));
    await db.requests.applyAt(1, rowOf('requests', { desk_id: 'desk-2', issue_id: '10102' }));
    expect(await storeDesks(db).ofRequest('10102')).toBeNull();
  });
});

describe('the real sources', () => {
  it('rights come from mypermissions as the user, by space ID, and Administer Jira globally', async () => {
    const jira = createFakeJira();
    jira.on('GET', /mypermissions\?projectId=10000/, {
      status: 200,
      body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, SERVICEDESK_AGENT: { havePermission: true }, ADMINISTER_PROJECTS: { havePermission: false } } },
    });
    jira.on('GET', /mypermissions\?permissions=ADMINISTER$/, { status: 200, body: { permissions: { ADMINISTER: { havePermission: false } } } });
    const rights = jiraRights(jiraClient(jira, { sleep: async () => undefined }));
    expect(await rights.inSpace(caller('agent'), SPACE)).toEqual({ browse: true, agent: true, spaceAdmin: false });
    expect(await rights.isJiraAdmin(caller('agent'))).toBe(false);
    expect(jira.calls.every((entry) => entry.actor === 'user')).toBe(true);
    jira.on('GET', /mypermissions\?projectId=20000/, { status: 500 });
    expect(await rights.inSpace(caller('agent'), OTHER_SPACE)).toBeNull();
  });

  it('desks come from storage, found by any of the IDs a payload carries', async () => {
    const db = createMemoryTables();
    await db.desks.insert(rowOf('desks', { desk_id: 'desk-1', project_id: SPACE, leads_json: ['lead'] }));
    await db.requests.applyAt(1, rowOf('requests', { desk_id: 'desk-1', issue_id: '10102' }));
    await db.proposals.insert(rowOf('proposals', { proposal_id: 'p1', desk_id: 'desk-1' }));
    await db.previews.insert(rowOf('previews', { preview_id: 'v1', desk_id: 'desk-1' }));
    await db.decisions.applyAt(1, rowOf('decisions', { decision_id: 'd1', desk_id: 'desk-1' }));
    const source = storeDesks(db);
    const expected = { deskId: 'desk-1', projectId: SPACE, leads: ['lead'] };
    expect(await source.byId('desk-1')).toEqual(expected);
    expect(await source.byProject(SPACE)).toEqual(expected);
    expect(await source.ofRequest('10102')).toEqual(expected);
    expect(await source.ofProposal('p1')).toEqual(expected);
    expect(await source.ofPreview('v1')).toEqual(expected);
    expect(await source.ofDecision('d1')).toEqual(expected);
    expect(await source.ofRequest('nope')).toBeNull();
    // A request the desk has removed is no longer on it.
    await db.requests.removeAt(2, { desk_id: 'desk-1', issue_id: '10102' });
    expect(await source.ofRequest('10102')).toBeNull();
  });
});

describe('the dashboard gadget (wave 2, D): no space on screen, so the desk decides', () => {
  /** What Forge sends for a call from a Jira dashboard gadget: the module type, a gadget, no project. */
  const onGadget = { type: 'jira:dashboardGadget', gadget: { id: 'g-1' }, dashboard: { id: 'd-1' } };

  it('an agent of the desk\'s space may read its dashboard from a gadget', async () => {
    expect(await allowed(call('getDashboard', { deskId: 'desk-1' }, caller('agent', onGadget)))).toBe(true);
    expect(await allowed(call('getDashboard', { deskId: 'desk-1' }, caller('lead', onGadget)))).toBe(true);
  });

  it('someone who is not an agent there, a customer, or a desk that is not there gets the same "not visible"', async () => {
    for (const who of ['outsider', 'customer']) {
      expect(await call('getDashboard', { deskId: 'desk-1' }, caller(who, onGadget))).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE', message: NOT_AGENT_WORDS } });
    }
    expect(await call('getDashboard', { deskId: 'nope' }, caller('agent', onGadget))).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
  });

  it('a gadget reaches only the dashboard: every other desk call still needs the space on screen', async () => {
    for (const name of ['getDesk', 'getDayGrid', 'syncDesk', 'getDeskSettings', 'explainDate', 'listDecisions'] as ResolverName[]) {
      expect(await allowed(call(name, { deskId: 'desk-1', projectId: SPACE, requestId: '10102' }, caller('agent', onGadget))), name).toBe(false);
    }
    for (const name of ['reorderRequests', 'editDesk', 'compareOffers', 'acceptOffer'] as ResolverName[]) {
      expect(await allowed(call(name, { deskId: 'desk-1', requestId: '10102' }, caller('lead', onGadget))), name).toBe(false);
    }
  });

  it('a call that only claims to be a gadget in its payload, or comes from another module with no space, is refused', async () => {
    expect(await allowed(call('getDashboard', { deskId: 'desk-1', type: 'jira:dashboardGadget' }, caller('agent', null)))).toBe(false);
    expect(await allowed(call('getDashboard', { deskId: 'desk-1' }, caller('agent', { type: 'jira:issuePanel' })))).toBe(false);
  });

  it('the list of desks for the gadget\'s picker is open to anyone signed in; the service shows each only its own', async () => {
    expect(RESOLVERS.listMyDesks).toBe('anyone');
    expect(await allowed(call('listMyDesks', undefined, caller('outsider', onGadget)))).toBe(true);
  });
});
