/**
 * One typed example of every request, response, error payload, tool input and
 * tool reply in `shared/`. If a contract changes shape, this file stops
 * compiling (`npm run typecheck`), which is the point. The run-time checks
 * cover what types can't: the name lists and the platform's limits.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ACTIONS,
  ACTION_DESCRIPTION_MAX,
  ACTION_KEYS,
  DEFAULT_PLACEMENTS,
  ERROR_CODES,
  ERROR_MEANINGS,
  MCP_TOOL_KEYS,
  REASON_CATEGORIES,
  REASON_CATEGORY_LABELS,
  RESOLVERS,
  SIMULATION_WORDS,
  RESOLVER_NAMES,
  ROVO_AGENT_NAME,
  SCHEMA,
  SEED_STEPS,
  SEED_STEP_LABELS,
  TABLE_NAMES,
  WHAT_IF_KINDS,
  describeMissing,
  describePlacement,
  describeWait,
  err,
  fairestDetail,
  fairestHeadline,
  formatDay,
  isIsoDate,
  isResult,
  isToolError,
  ok,
  ordinal,
  parseOfferList,
  parseProposedSteps,
  weekdayOf,
  type ActionData,
  type FairestPlace,
  type ActionKey,
  type ActionPayloads,
  type ActionReply,
  type DecisionProperty,
  type DeskEdit,
  type DeskInput,
  type ErrorOf,
  type IncompleteDetails,
  type MirrorWork,
  type NameDirectory,
  type ParseInput,
  type ParseResult,
  type ParseSteps,
  type Placement,
  type RequestOf,
  type ResolverName,
  type ResponseOf,
  type ResultOf,
  type Row,
  type Scheduler,
  type SchedulerErrorCode,
  type SettingUpDetails,
  type StaleChange,
  type StaleComparison,
  type StaleDesk,
  type ToolError,
  type Wait,
} from '../../shared';
import { SAMPLE, createFakeBackend, toyScheduler } from '../../shared/fakes';

const MONDAY = '2027-01-04';

// ---------------------------------------------------------------- one request per resolver

const requests: { [K in ResolverName]: RequestOf<K> } = {
  ping: undefined,
  getStartState: undefined,
  seedSampleDesk: { runId: 'run-1', space: { kind: 'existing', projectId: SAMPLE.projectId } },
  removeSampleData: undefined,
  createDesk: { projectId: SAMPLE.projectId, queueJql: 'project = DESK AND resolution = Unresolved' },
  getDesk: { projectId: SAMPLE.projectId },
  syncDesk: { deskId: SAMPLE.deskId },
  reorderRequests: { deskId: SAMPLE.deskId, expectedRevision: 1, order: ['10102', '10101'] },
  placeAtBottom: { deskId: SAMPLE.deskId, requestId: '10120' },
  getPlanInput: { deskId: SAMPLE.deskId },
  getDayGrid: { deskId: SAMPLE.deskId, from: MONDAY, days: 15 },
  getDashboard: { deskId: SAMPLE.deskId },
  listMyDesks: undefined,
  explainDate: { requestId: '10102', preview: { previewId: 'preview-1', offerId: 'offer-1' } },
  getDeskSettings: { deskId: SAMPLE.deskId },
  editDesk: { deskId: SAMPLE.deskId, expectedRevision: 1, edits: [{ kind: 'add-holiday', date: '2027-01-26', name: 'Offsite' }] },
  searchUsers: { deskId: SAMPLE.deskId, query: 'dana' },
  getRequestPanel: { requestId: '10102' },
  proposeSteps: { requestId: '10120', source: 'parser' },
  confirmProposal: { proposalId: 'proposal-1', steps: [{ team: 'team-legal', days: 2, reviewer: 'rev-ana' }] },
  rejectProposal: { proposalId: 'proposal-1' },
  compareOffers: {
    requestId: '10119',
    placements: [{ kind: 'top' }, { kind: 'after', request: '10102' }, { kind: 'no-new-missed-promises' }, { kind: 'defer' }],
    whatIf: [{ kind: 'move-absence', absence: 'abs-1', from: '2027-01-08', to: '2027-01-08' }],
  },
  acceptOffer: {
    previewId: 'preview-1',
    offerId: 'offer-1',
    position: 0,
    reason: "The CEO's office can't wait.",
    reasonCategory: 'leadership-priority',
    retryId: '0c8a7f5e-1f0b-4a57-9f2e-6f0d9c1a2b3c',
  },
  getDecision: { decisionId: 'decision-1' },
  listDecisions: { deskId: SAMPLE.deskId, requestId: '10102' },
  getSlotOffers: { requestKey: 'DESK-102' },
  pickSlot: { requestKey: 'DESK-102', token: 'slot-token-wed' },
  getSlotPick: { requestId: '10102' },
  decideSlotPick: { requestId: '10102', decision: 'confirm', expectedRevision: 1, pickId: 'stand-in-pick-1' },
  getPortalPromise: { requestKey: 'DESK-102' },
  getCustomerMessage: { requestId: '10102', decisionId: 'decision-1' },
  saveCustomerMessage: { requestId: '10102', decisionId: 'decision-1', text: 'Hello, your request DESK-102 is now expected on Thu 7 Jan.' },
  sendCustomerMessage: { requestId: '10102', decisionId: 'decision-1', text: 'Hello, your request DESK-102 is now expected on Thu 7 Jan.' },
};

// ---------------------------------------------------------------- every kind of edit

const edits: { [K in DeskEdit['kind']]: Extract<DeskEdit, { kind: K }> } = {
  'add-team': { kind: 'add-team', name: 'Tax' },
  'rename-team': { kind: 'rename-team', team: 'team-legal', name: 'Legal and compliance' },
  'remove-team': { kind: 'remove-team', team: 'team-finance' },
  'add-reviewer': { kind: 'add-reviewer', team: 'team-legal', displayName: 'Cal', accountId: null },
  'update-reviewer': { kind: 'update-reviewer', reviewer: 'rev-ana', displayName: 'Ana M.' },
  'remove-reviewer': { kind: 'remove-reviewer', reviewer: 'rev-fay' },
  'order-reviewers': { kind: 'order-reviewers', team: 'team-legal', reviewers: ['rev-ana', 'rev-ben'] },
  'add-absence': { kind: 'add-absence', reviewer: 'rev-maya', from: '2027-01-08', to: '2027-01-08', note: 'Day off' },
  'move-absence': { kind: 'move-absence', absence: 'abs-1', from: '2027-01-08', to: '2027-01-08' },
  'remove-absence': { kind: 'remove-absence', absence: 'abs-1' },
  'add-holiday': { kind: 'add-holiday', date: '2027-01-26', name: 'Offsite' },
  'remove-holiday': { kind: 'remove-holiday', holiday: 'hol-1' },
  'set-steps': { kind: 'set-steps', request: '10120', steps: [{ team: 'team-security', days: 2, reviewer: null }] },
  'set-days-remaining': { kind: 'set-days-remaining', request: '10101', step: 0, days: 1 },
  'set-promised-date': { kind: 'set-promised-date', request: '10101', promisedDate: null },
  'set-leads': { kind: 'set-leads', accountIds: ['acct-lead'] },
  'set-queue-jql': { kind: 'set-queue-jql', jql: 'project = DESK' },
  'set-time-zone': { kind: 'set-time-zone', timeZone: 'Asia/Kolkata' },
};

const placements: { [K in Placement['kind']]: Extract<Placement, { kind: K }> } = {
  top: { kind: 'top' },
  before: { kind: 'before', request: '10102' },
  after: { kind: 'after', request: '10102' },
  position: { kind: 'position', index: 3 },
  bottom: { kind: 'bottom' },
  'no-new-missed-promises': { kind: 'no-new-missed-promises' },
  fairest: { kind: 'fairest' },
  defer: { kind: 'defer' },
};

const staleChanges: { [K in StaleChange['kind']]: Extract<StaleChange, { kind: K }> } = {
  'desk-changed': { kind: 'desk-changed', fromRevision: 1, toRevision: 2 },
  'request-left': { kind: 'request-left', request: '10102' },
  'request-arrived': { kind: 'request-arrived', request: '10121' },
  'request-changed': { kind: 'request-changed', request: '10103' },
  'date-moved': { kind: 'date-moved', from: MONDAY, to: '2027-01-05' },
  'preview-expired': { kind: 'preview-expired' },
};

// ---------------------------------------------------------------- tools

const toolInputs: { [K in ActionKey]: ActionPayloads[K] } = {
  'compare-offers': { requestKey: 'DESK-119', offers: 'top, after:DESK-102, no-new-missed-promises, defer' },
  'explain-date': { requestKey: 'DESK-102' },
  'get-decision': { requestKey: 'DESK-102' },
  'list-desk': { spaceKey: 'DESK' },
  'promise-stats': { spaceKey: 'DESK' },
  'propose-steps': {
    requestKey: 'DESK-120',
    steps: '[{"team":"Security","days":2,"quote":"Security to review the questionnaire (2 days)"}]',
  },
  'save-customer-draft': {
    requestKey: 'DESK-102',
    decisionId: 'decision-1',
    message: 'Hello, the review of your request DESK-102 is now expected to finish on Thu 7 Jan. We are sorry for the change.',
  },
};

const toolError: ToolError = { error: { code: 'NOT_VISIBLE', message: "You can't view that desk." } };

// ---------------------------------------------------------------- engine, parser, storage

const names: NameDirectory = {
  teams: { 'team-privacy': 'Privacy', 'team-legal': 'Legal' },
  reviewers: { 'rev-maya': 'Maya', 'rev-ana': 'Ana', 'rev-ben': 'Ben' },
  requests: { '10102': { key: 'DESK-102', title: 'Globex - Data sharing agreement' }, '10119': { key: 'DESK-119', title: 'RUSH' } },
};

const deskInput: DeskInput = {
  today: MONDAY,
  lastDay: '2027-03-31',
  policy: { stickyOwner: true, reviewerOrder: 'listed', workingWeekdays: [1, 2, 3, 4, 5] },
  teams: [{ id: 'team-legal', name: 'Legal' }, { id: 'team-privacy', name: 'Privacy' }],
  reviewers: [{ id: 'rev-ana', team: 'team-legal', name: 'Ana' }, { id: 'rev-maya', team: 'team-privacy', name: 'Maya' }],
  absences: [{ reviewer: 'rev-maya', date: '2027-01-06' }],
  holidays: ['2027-01-18'],
  requests: [
    {
      id: '10102',
      promisedDate: '2027-01-06',
      steps: [
        { team: 'team-legal', days: 1, reviewer: null, owner: null },
        { team: 'team-privacy', days: 1, reviewer: 'rev-maya', owner: null },
      ],
    },
  ],
};

const parseInput: ParseInput = {
  summary: 'Umbrella DPA renewal',
  description: 'Legal 2 days, then Privacy 1 day.',
  comments: [{ id: '10042', author: 'Ben', created: '2026-12-31T10:00:00.000Z', body: 'has to be Ana for the legal part' }],
  teamNames: ['Legal', 'Privacy'],
  reviewerNames: ['Ana', 'Ben', 'Maya'],
};

const parseResult: ParseResult = {
  steps: [
    {
      team: 'Legal',
      days: 2,
      reviewer: 'Ana',
      spans: [
        { source: { kind: 'description' }, start: 0, end: 12, text: 'Legal 2 days' },
        { source: { kind: 'comment', commentId: '10042' }, start: 0, end: 32, text: 'has to be Ana for the legal part' },
      ],
    },
    { team: 'Privacy', days: 1, reviewer: null, spans: [{ source: { kind: 'description' }, start: 19, end: 32, text: 'Privacy 1 day' }] },
  ],
  confidence: 0.95,
  unread: [],
};

const parser: ParseSteps = () => parseResult;

const mirrorWork: MirrorWork = { requestId: '10102', role: 'moved' };

const revisionRow: Row<'desk_revisions'> = {
  desk_id: SAMPLE.deskId,
  revision: 2,
  kind: 'accept',
  order_json: ['10119', '10101', '10102'],
  decision_json: null,
  impacts_json: null,
  mirror_pending_json: [mirrorWork],
  retry_hash: '9f1c',
  edits_json: [edits['move-absence']],
  retry_id: '0c8a7f5e-1f0b-4a57-9f2e-6f0d9c1a2b3c',
  anchor_date: MONDAY,
  actor_account_id: 'acct-lead',
  created_at: '2027-01-04T09:01:00.000Z',
};

const deskRow: Row<'desks'> = {
  desk_id: SAMPLE.deskId,
  project_id: '10000',
  project_key: 'DESK',
  queue_jql: 'project = DESK AND resolution = Unresolved',
  clock_mode: 'frozen',
  frozen_today: MONDAY,
  policy_json: { stickyOwner: true, reviewerOrder: 'listed', workingWeekdays: [1, 2, 3, 4, 5] },
  projected_revision: 2,
  anchor_date: MONDAY,
  needs_sync: false,
  is_sample: true,
  leads_json: [],
  last_synced_at: null,
  created_at: '2027-01-04T09:00:00.000Z',
};

const decisionProperty: DecisionProperty = {
  decisionId: 'decision-1',
  deskRevision: 2,
  role: 'moved',
  approvedAt: '2027-01-04T09:01:00.000Z',
  reasonCategory: 'leadership-priority',
};

const settingUp: SettingUpDetails = { retryAfterSeconds: 30 };
const staleDesk: StaleDesk = { currentRevision: 2 };
const incomplete: IncompleteDetails = { missing: [{ request: '10120', step: null, what: 'steps' }] };

describe('resolver contract', () => {
  it('lists every resolver once, with who may call it', () => {
    expect(RESOLVER_NAMES.slice().sort()).toEqual(Object.keys(requests).sort());
    expect(new Set(RESOLVER_NAMES).size).toBe(RESOLVER_NAMES.length);
    for (const name of RESOLVER_NAMES) expect(['anyone', 'admin', 'viewer', 'lead', 'requester']).toContain(RESOLVERS[name]);
    // Anything that changes a desk needs a lead or an admin.
    for (const name of ['getPlanInput', 'reorderRequests', 'placeAtBottom', 'editDesk', 'confirmProposal', 'compareOffers', 'acceptOffer', 'getCustomerMessage', 'saveCustomerMessage', 'sendCustomerMessage'] as const) {
      expect(RESOLVERS[name]).toBe('lead');
    }
  });

  it('every example request gets an envelope back from the stand-in, typed as its response', async () => {
    const fake = createFakeBackend({ role: 'admin' });
    const call = <K extends ResolverName>(name: K): Promise<ResultOf<K>> =>
      (fake.invoke as (name: K, payload: RequestOf<K>) => Promise<ResultOf<K>>)(name, requests[name]);

    // The calls a lead makes, in order, each assigned to its declared response type.
    const desk: ResponseOf<'getDesk'> = unwrap(await call('getDesk'));
    const settings: ResponseOf<'getDeskSettings'> = unwrap(await call('getDeskSettings'));
    const grid: ResponseOf<'getDayGrid'> = unwrap(await call('getDayGrid'));
    const panel: ResponseOf<'getRequestPanel'> = unwrap(await call('getRequestPanel'));
    const preview: ResponseOf<'compareOffers'> = unwrap(await call('compareOffers'));
    const explained: ResponseOf<'explainDate'> = unwrap(await call('explainDate'));
    // The example comparison tries a calendar change, so it is a simulation only: accept refuses it
    // (Astra final review, A1). Compared again on the recorded calendar, the top offer is accepted.
    expect(await call('acceptOffer')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: SIMULATION_WORDS } });
    const recorded = unwrap(await fake.invoke('compareOffers', { ...requests.compareOffers, whatIf: [] }));
    const accepted: ResponseOf<'acceptOffer'> = unwrap(
      await fake.invoke('acceptOffer', { ...requests.acceptOffer, previewId: recorded.previewId, offerId: recorded.offers[0].offerId, position: recorded.offers[0].position }),
    );
    // IDs made by the server come from the earlier replies, not from the examples.
    const decision: ResponseOf<'getDecision'> = unwrap(await fake.invoke('getDecision', { decisionId: accepted.decision.decisionId }));
    const moved = accepted.decision.impacts[0];
    const messageAbout = { requestId: moved.requestId, decisionId: accepted.decision.decisionId };
    const message: ResponseOf<'getCustomerMessage'> = unwrap(await fake.invoke('getCustomerMessage', messageAbout));
    const saved: ResponseOf<'saveCustomerMessage'> = unwrap(await fake.invoke('saveCustomerMessage', { ...messageAbout, text: message.template }));
    const sent: ResponseOf<'sendCustomerMessage'> = unwrap(await fake.invoke('sendCustomerMessage', { ...messageAbout, text: message.template }));
    const list: ResponseOf<'listDecisions'> = unwrap(await call('listDecisions'));
    const proposal: ResponseOf<'proposeSteps'> = unwrap(await call('proposeSteps'));
    const confirmed: ResponseOf<'confirmProposal'> = unwrap(
      await fake.invoke('confirmProposal', { ...requests.confirmProposal, proposalId: proposal.id }),
    );
    const start: ResponseOf<'getStartState'> = unwrap(await call('getStartState'));

    expect(desk.requests).toHaveLength(18);
    expect(settings.teams.map((team) => team.name)).toEqual(['Legal', 'Privacy', 'Security', 'Finance']);
    expect(grid.days.filter((day) => day.working)).toHaveLength(15);
    expect(grid.rows).toHaveLength(7);
    expect(panel.agent.name).toBe(ROVO_AGENT_NAME);
    expect(preview.offers.map((offer) => offer.placement.kind)).toEqual(['top', 'after', 'no-new-missed-promises', 'defer']);
    expect(explained.explanation.id).toBe('10102');
    expect(accepted.decision.inputEdits).toEqual([]);
    expect(decision.decisionId).toBe(accepted.decision.decisionId);
    expect(message).toMatchObject({ facts: { requestKey: moved.key }, problems: [], send: { state: 'not-sent' }, current: true, draft: { source: 'template', savedAt: null } });
    expect(saved.draft).toMatchObject({ source: 'lead', text: message.template });
    expect(sent.send).toMatchObject({ state: 'sent', sentByName: 'Alex Admin' });
    expect(list).toHaveLength(1);
    expect(proposal.status).toBe('pending');
    expect(confirmed.proposal.status).toBe('confirmed');
    expect(start.spaces[0].projectKey).toBe('DESK');

    for (const name of RESOLVER_NAMES) expect(isResult(await call(name)), name).toBe(true);
  });

  it('errors with details are typed per resolver', () => {
    const stale: ErrorOf<'reorderRequests'> = { code: 'STALE', message: ERROR_MEANINGS.STALE, details: staleDesk };
    const missing: ErrorOf<'compareOffers'> = { code: 'INCOMPLETE', message: ERROR_MEANINGS.INCOMPLETE, details: incomplete };
    const starting: ErrorOf<'ping'> = { code: 'SETTING_UP', message: ERROR_MEANINGS.SETTING_UP, details: settingUp };
    expect([stale.code, missing.code, starting.code]).toEqual(['STALE', 'INCOMPLETE', 'SETTING_UP']);

    const acceptStale = (comparison: StaleComparison): ErrorOf<'acceptOffer'> => ({
      code: 'STALE',
      message: ERROR_MEANINGS.STALE,
      details: comparison,
    });
    expect(acceptStale).toBeTypeOf('function');
    expect(Object.keys(staleChanges)).toHaveLength(6);
  });

  it('has the error codes the plan names, each with plain words', () => {
    for (const code of ['NOT_VISIBLE', 'NOT_FOUND', 'INCOMPLETE', 'STALE', 'NO_PERMISSION', 'NOT_CONFIGURED', 'SETTING_UP'] as const) {
      expect(ERROR_CODES).toContain(code);
    }
    for (const code of ERROR_CODES) expect(ERROR_MEANINGS[code].length).toBeGreaterThan(5);
    expect(err('NOT_FOUND')).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: ERROR_MEANINGS.NOT_FOUND } });
    expect(err('SETTING_UP', undefined, settingUp).error.details).toEqual(settingUp);
    expect(isResult(ok(1))).toBe(true);
    expect(isResult({ ok: false, error: { code: 'NOPE', message: 'x' } })).toBe(false);
  });
});

describe('edits, placements and reasons', () => {
  it('has an example of every edit, and the stand-in accepts each what-if kind', () => {
    expect(Object.keys(edits)).toHaveLength(18);
    for (const kind of WHAT_IF_KINDS) expect(edits[kind].kind).toBe(kind);
    expect(Object.keys(placements)).toHaveLength(8);
    expect(DEFAULT_PLACEMENTS.map((placement) => placement.kind)).toEqual(['top', 'no-new-missed-promises', 'fairest', 'defer']);
  });

  it('labels every reason category and seed step', () => {
    for (const category of REASON_CATEGORIES) expect(REASON_CATEGORY_LABELS[category]).toBeTruthy();
    for (const step of SEED_STEPS) expect(SEED_STEP_LABELS[step]).toBeTruthy();
  });
});

describe('tool contract', () => {
  it('declares seven tools within the platform limits', () => {
    expect(ACTION_KEYS).toEqual(['compare-offers', 'explain-date', 'get-decision', 'list-desk', 'promise-stats', 'propose-steps', 'save-customer-draft']);
    expect(MCP_TOOL_KEYS).toEqual(['compare-offers', 'explain-date', 'get-decision', 'list-desk', 'promise-stats']);
    expect(ROVO_AGENT_NAME.length).toBeLessThanOrEqual(30);
    for (const key of ACTION_KEYS) {
      const action = ACTIONS[key];
      expect(action.key).toBe(key);
      expect(key.length).toBeLessThan(64);
      expect(action.description.length, key).toBeLessThanOrEqual(ACTION_DESCRIPTION_MAX);
      // Read-only tools use GET so agents started by automation can still call them.
      expect(action.verb).toBe(action.mcp ? 'GET' : 'UPDATE');
      expect(Object.keys(action.inputs).sort()).toEqual(Object.keys(toolInputs[key]).sort());
      for (const input of Object.values(action.inputs)) expect(['string', 'integer', 'number', 'boolean']).toContain(input.type);
    }
  });

  it('every example input gets a typed reply from the stand-in', async () => {
    const fake = createFakeBackend();
    const replies: { [K in ActionKey]?: ActionReply<K> } = {};
    replies['compare-offers'] = await fake.action('compare-offers', toolInputs['compare-offers']);
    replies['explain-date'] = await fake.action('explain-date', toolInputs['explain-date']);
    replies['get-decision'] = await fake.action('get-decision', toolInputs['get-decision']);
    replies['list-desk'] = await fake.action('list-desk', toolInputs['list-desk']);
    replies['promise-stats'] = await fake.action('promise-stats', toolInputs['promise-stats']);
    replies['propose-steps'] = await fake.action('propose-steps', toolInputs['propose-steps']);
    // A draft is saved against a real decision that moved the request: accept one first.
    const preview = unwrap(await fake.invoke('compareOffers', { requestId: '10119', placements: [{ kind: 'top' }] }));
    const accepted = unwrap(
      await fake.invoke('acceptOffer', { ...requests.acceptOffer, previewId: preview.previewId, offerId: preview.offers[0].offerId, retryId: 'draft-retry-1' }),
    );
    const moved = accepted.decision.impacts.find((impact) => impact.key === 'DESK-102');
    expect(moved).toBeDefined();
    replies['save-customer-draft'] = await fake.action('save-customer-draft', { ...toolInputs['save-customer-draft'], decisionId: accepted.decision.decisionId });
    for (const key of ACTION_KEYS) {
      const reply = replies[key];
      expect(reply && !isToolError(reply), key).toBe(true);
      // The draft is saved after the accept, which made revision 2.
      expect(reply).toMatchObject({ summary: expect.any(String), deskRevision: key === 'save-customer-draft' ? 2 : 1, basis: 'Computed by fixed rules from recorded inputs.' });
    }
    const proposed = replies['propose-steps'] as ActionData['propose-steps'];
    expect(proposed.next).toMatch(/desk lead must confirm/);
    const drafted = replies['save-customer-draft'] as ActionData['save-customer-draft'];
    expect(drafted).toMatchObject({ requestKey: 'DESK-102', saved: true, problems: [] });
    expect(drafted.next).toMatch(/nothing was sent/i);
    expect(isToolError(toolError)).toBe(true);
  });

  it('reads the text inputs strictly', () => {
    expect(parseOfferList(undefined)).toEqual({ ok: true, value: [] });
    expect(parseOfferList('Top, no-new-missed-promises , before:desk-12, after:DESK-7,defer,bottom')).toEqual({
      ok: true,
      value: [
        { kind: 'top' },
        { kind: 'no-new-missed-promises' },
        { kind: 'before', requestKey: 'DESK-12' },
        { kind: 'after', requestKey: 'DESK-7' },
        { kind: 'defer' },
        { kind: 'bottom' },
      ],
    });
    expect(parseOfferList('Fairest, defer')).toEqual({ ok: true, value: [{ kind: 'fairest' }, { kind: 'defer' }] });
    expect(parseOfferList('after:Globex').ok).toBe(false);
    expect(parseOfferList('first').ok).toBe(false);

    expect(parseProposedSteps('[{"team":" Legal ","days":2,"reviewer":"Ana","quote":"has to be Ana","commentId":10042}]')).toEqual({
      ok: true,
      value: [{ team: 'Legal', days: 2, reviewer: 'Ana', quote: 'has to be Ana', commentId: '10042' }],
    });
    // No size is allowed (the lead fills it in); no quote, a bad size or bad JSON is not.
    expect(parseProposedSteps('[{"team":"Legal","quote":"Legal to sign"}]')).toMatchObject({ ok: true, value: [{ days: null }] });
    for (const bad of ['not json', '[]', '{}', '[{"team":"Legal","days":1}]', '[{"team":"Legal","days":0.5,"quote":"x"}]', '[{"days":1,"quote":"x"}]']) {
      expect(parseProposedSteps(bad).ok, bad).toBe(false);
    }
  });
});

describe('engine, parser and storage contracts', () => {
  it('the stand-in planner satisfies the engine contract on the example input', () => {
    const engine: Scheduler = toyScheduler;
    const plan = engine.schedule(deskInput);
    expect(plan.results[0]).toMatchObject({ id: '10102', status: 'firm', finish: '2027-01-05', late: false });
    expect(plan.slots).toEqual([
      { date: MONDAY, reviewer: 'rev-ana', request: '10102', step: 0 },
      { date: '2027-01-05', reviewer: 'rev-maya', request: '10102', step: 1 },
    ]);
    expect(engine.explain(plan, '10102')?.steps[1].timeline).toHaveLength(1);
    expect(engine.explain(plan, 'nope')).toBeNull();
    expect(engine.firstPlaceWithNoNewMissedPromises(deskInput, { id: 'rush', promisedDate: null, steps: [] })).toBe(0);
    expect(engine.rollForward(deskInput, MONDAY)).toBe(deskInput);
    expect(parser(parseInput).steps.every((step) => step.spans.length > 0)).toBe(true);
  });

  it('says the same thing about a wait everywhere', () => {
    const wait: Wait = {
      date: '2027-01-06',
      request: '10102',
      step: 1,
      reason: 'away',
      detail: { team: 'team-privacy', limitedTo: 'named', blockers: [{ reviewer: 'rev-maya', why: 'away' }] },
    };
    expect(describeWait(wait, names)).toBe('Privacy: Maya only. Maya is away.');
    const busy: Wait = {
      ...wait,
      reason: 'away-and-busy',
      detail: {
        team: 'team-legal',
        limitedTo: 'team',
        blockers: [{ reviewer: 'rev-ana', why: 'busy', request: '10119', step: 0 }, { reviewer: 'rev-ben', why: 'away' }],
      },
    };
    expect(describeWait(busy, names)).toBe('Legal: Ana is working on DESK-119 and Ben is away.');
    expect(describePlacement(placements.after, names)).toBe('Just after DESK-102');
    expect(describePlacement(placements.fairest, names)).toBe('At the fairest place');
    expect(describeMissing({ request: '10120', step: 1, what: 'size' })).toBe('Step 2 has no size');
    expect(formatDay('2027-01-06')).toBe('Wed 6 Jan');
    expect(weekdayOf(MONDAY)).toBe(1);
    expect([isIsoDate(MONDAY), isIsoDate('2027-02-30'), isIsoDate('4 Jan')]).toEqual([true, false, false]);
  });

  it('words the fairest place the same way everywhere (wave 2, F)', () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 101, 111, 112].map(ordinal)).toEqual([
      '1st', '2nd', '3rd', '4th', '11th', '12th', '13th', '21st', '22nd', '23rd', '101st', '111th', '112th',
    ]);
    expect(fairestHeadline(2, 0)).toBe('Fairest place: 3rd. Nobody newly late.');
    expect(fairestHeadline(0, 1)).toBe('Fairest place: 1st. 1 request newly late.');
    expect(fairestHeadline(10, 2)).toBe('Fairest place: 11th. 2 requests newly late.');
    // Codex's review of F, MUST 1: a winner that rests on a request with no size yet says so.
    expect(fairestHeadline(2, 0, 1)).toBe('Fairest place: 3rd, but it depends on a request with no size yet. Nobody newly late.');
    expect(fairestHeadline(0, 1, 2)).toBe('Fairest place: 1st, but it depends on 2 requests with no size yet. 1 request newly late.');
    // Last round, 2: a scan cut off by its time limit says how many places it checked.
    expect(fairestHeadline(0, 0, 0, { checked: 4, total: 9 })).toBe('Fairest of the 4 places checked: 1st. Nobody newly late.');
    expect(fairestHeadline(2, 0, 1, { checked: 9, total: 9 })).toBe('Fairest place: 3rd, but it depends on a request with no size yet. Nobody newly late.');

    const score = (position: number, missedPromises: number, overdueDays: number) => ({ position, missedPromises, newlyLate: 0, possibleMisses: 0, overdueDays });
    const place = (winner: ReturnType<typeof score>, more: Partial<FairestPlace> = {}): FairestPlace => ({
      ...winner,
      missed: [],
      uncertain: [],
      unknown: [],
      dependsOn: [],
      overdueAtLeast: false,
      checked: 3,
      total: 3,
      rushPromised: true,
      rushDaysLate: null,
      scores: [score(0, 1, 2), score(1, 0, 0), score(2, 1, 1)],
      ...more,
    });
    expect(fairestDetail(place(score(1, 0, 0)), names)).toBe("All 3 places tried. Here every promise is kept, the rush request's own included.");
    // Coord's tie-break: when the only sure miss is the rush itself, the detail says by how much.
    expect(fairestDetail(place(score(2, 1, 1), { missed: ['10119'], rushDaysLate: 1 }), names)).toBe(
      "All 3 places tried; none has fewer sure misses. Here 1 promise is sure to be missed, the rush request's own included, 1 working day late in all. The rush request itself would finish a working day after it was wanted.",
    );
    expect(fairestDetail(place(score(2, 1, 3), { missed: ['10119'], rushDaysLate: 3 }), names)).toMatch(/The rush request itself would finish 3 working days after it was wanted\.$/);
    // Last round, 4: a rush request with no promise of its own isn't said to be included.
    expect(fairestDetail(place(score(1, 0, 0), { rushPromised: false }), names)).toBe('All 3 places tried. Here every promise is kept.');
    // Review, SHOULD 3: never "every promise is kept" while a promised date could still change.
    expect(fairestDetail(place(score(1, 0, 0), { uncertain: ['10102'], dependsOn: ['10119'] }), names)).toBe(
      "All 3 places tried. Here no promise is sure to be missed, the rush request's own included. Can't tell yet: DESK-102 could change. That depends on DESK-119 getting its steps and sizes.",
    );
    expect(fairestDetail(place(score(2, 2, 3), { missed: ['10119', 'x'], unknown: ['10102'], dependsOn: ['10102'], overdueAtLeast: true }), names)).toBe(
      "All 3 places tried; none has fewer sure misses. Here 2 promises are sure to be missed, the rush request's own included, at least 3 working days late in all. Can't tell yet: DESK-102 has no date yet.",
    );
    expect(fairestDetail(place(score(7, 1, 1), { missed: ['10119'], checked: 120, total: 200 }), names)).toBe(
      "Checked 120 of 200 places before the time ran out; this is the fairest of those. Here 1 promise is sure to be missed, the rush request's own included, 1 working day late in all.",
    );
    expect(fairestDetail(place(score(0, 1, 1), { missed: ['x'], unknown: ['10119', '10102'], checked: 1, total: 1, scores: [score(0, 1, 1)] }), names)).toBe(
      "The queue is empty, so the top is the only place. Here 1 promise is sure to be missed, the rush request's own included, 1 working day late in all. Can't tell yet: DESK-119 and DESK-102 have no date yet.",
    );
  });

  it('describes every table in the architecture, and the one write that must not happen twice', () => {
    for (const table of ['desks', 'teams', 'reviewers', 'absences', 'holidays', 'requests', 'steps', 'proposals', 'desk_revisions', 'decisions', 'decision_impacts', 'audit_log', 'seed_registry'] as const) {
      expect(TABLE_NAMES).toContain(table);
    }
    for (const name of TABLE_NAMES) {
      const table = SCHEMA[name];
      for (const column of table.primaryKey) expect(Object.keys(table.columns), `${name}.${column}`).toContain(column);
    }
    expect(SCHEMA.desk_revisions.primaryKey).toEqual(['desk_id', 'revision']);
    expect(SCHEMA.desk_revisions.unique).toEqual([['desk_id', 'retry_id']]);
    expect(SCHEMA.desk_revisions.appendOnly).toBe(true);
    expect(revisionRow.mirror_pending_json).toEqual([mirrorWork]);
    expect(deskRow.clock_mode).toBe('frozen');
    expect(JSON.stringify(decisionProperty).length).toBeLessThan(32_768);
  });
});

describe('shared stays plain code', () => {
  it('imports nothing from @forge, so the UI, the functions and the tests can all use it', () => {
    const root = fileURLToPath(new URL('../../shared', import.meta.url));
    const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) => file.endsWith('.ts'));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      expect(readFileSync(`${root}/${file}`, 'utf8'), file).not.toMatch(/from\s+['"]@forge\//);
    }
  });
});

function unwrap<T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
}

describe('scheduler error codes', () => {
  it('has a code for an unusable value such as a non-finite position (review L1-13)', () => {
    const code: SchedulerErrorCode = 'BAD_INPUT';
    expect(code).toBe('BAD_INPUT');
  });
});
