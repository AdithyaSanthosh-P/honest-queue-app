/**
 * What a caller may see of each request on a desk (final review, section 4 #2). An agent of the
 * space can see the desk, but Jira can still keep one request from them. That request is counted
 * and keeps its place, but its key, title, the lead's written reason and anything quoted from it
 * never reach them: not in desk rows, the names directory, the day grid, decisions or impacts.
 * No internal note repeats the lead's written reason, and a moved request's note never the rush's title.
 */
import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import type { DecisionRecord } from '../../shared/offers';
import { jiraClient } from '../../src/jira/client';
import { HIDDEN_REASON_WORDS, HIDDEN_REQUEST_TITLE, jiraVisibility, maskDecision, withMaskedDashboard, withMaskedExplanations, withMaskedOfferAnswers, type RightsSource } from '../../src/services/access';
import { dashboardService } from '../../src/services/dashboard/service';
import { offersService } from '../../src/services/offers/service';
import { noteFor } from '../../src/services/decisions/mirror';
import { decisionsService } from '../../src/services/decisions/service';
import { deskService } from '../../src/services/desk/service';
import { appendRevision, loadDesk } from '../../src/services/desk/store';
import type { TextSpan } from '../../shared/intake';
import { createFakeJira } from '../mocks/fake-jira';
import { createMemoryTables } from '../mocks/memory-tables';

const SPACE = '10000';
const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };
const SECRET = 'Initech acquisition';

function setup() {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const issues = [
    { id: '1001', key: 'DESK-1', summary: 'Globex DPA' },
    { id: '1002', key: 'DESK-2', summary: SECRET },
  ];
  /** Issues the signed-in user can't open (issue security); the app sees everything. */
  const secured = new Set<string>();
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, (call) => ({
    status: 200,
    body: {
      issues: issues
        .filter((issue) => call.actor === 'app' || !secured.has(issue.id))
        // A search by ID finds only the IDs it names.
        .filter((issue) => !String((call.body as { jql?: string }).jql).startsWith('id in') || String((call.body as { jql?: string }).jql).includes(`"${issue.id}"`))
        .map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: '2027-01-04', project: { id: SPACE } } })),
      isLast: true,
    },
  }));
  jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: LEAD.accountId, displayName: 'Dana Lead' } });
  /** Comments on each request; `restricted` ones (shown to a group only) the signed-in user can't read. */
  const comments: Array<{ id: string; issueId: string; body: string; restricted: boolean }> = [];
  jira.on('GET', /\/rest\/api\/3\/issue\/\d+\?/, (call) => {
    const issue = issues.find((candidate) => candidate.id === /issue\/(\d+)\?/.exec(call.path)?.[1]);
    if (issue === undefined || (call.actor === 'user' && secured.has(issue.id))) return { status: 404 };
    return { status: 200, body: { id: issue.id, key: issue.key, fields: { summary: issue.summary, description: null } } };
  });
  jira.on('GET', /\/rest\/api\/3\/issue\/\d+\/comment\?/, (call) => {
    const id = /issue\/(\d+)\/comment/.exec(call.path)?.[1] ?? '';
    if (call.actor === 'user' && secured.has(id)) return { status: 404 };
    const shown = comments.filter((comment) => comment.issueId === id && (call.actor === 'app' || !comment.restricted));
    return { status: 200, body: { comments: shown.map((comment) => ({ id: comment.id, body: comment.body, author: { displayName: 'Sam' }, created: '2027-01-01T09:00:00.000Z' })) } };
  });
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => true };
  let clock = Date.parse('2027-01-04T09:00:00.000Z');
  let ids = 0;
  const deps = { tables: db, jira: jiraClient(jira, { sleep: async () => undefined }), now: () => new Date((clock += 1000)).toISOString(), newId: (prefix: string) => `${prefix}-${(ids += 1)}` };
  const visibility = async () => jiraVisibility(deps.jira);
  const services = {
    ...deskService({ ...deps, rights }),
    ...decisionsService(deps),
    ...withMaskedOfferAnswers(withMaskedExplanations(offersService(deps), visibility), visibility),
    ...withMaskedDashboard(dashboardService({ tables: db, rights, now: deps.now }), visibility),
  };
  const call = async <K extends ResolverName>(name: K, request: unknown, caller: Caller = LEAD): Promise<ResultOf<K>> => {
    const service = services[name] as (request: unknown, caller: Caller) => Promise<ResultOf<K>>;
    return service(request, caller);
  };
  return { db, secured, issues, comments, now: deps.now, call };
}

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

/** DESK-1 then DESK-2 placed, one Legal day each on Ana, then the lead swaps them with a written reason. */
async function deskWithDecision(t: ReturnType<typeof setup>) {
  const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
  unwrap(await t.call('syncDesk', { deskId }));
  const made = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }, { kind: 'add-reviewer', team: 'team-2', displayName: 'Ana', accountId: null }] }));
  const [team] = made.createdIds as string[];
  unwrap(await t.call('editDesk', { deskId, edits: ['1001', '1002'].map((id) => ({ kind: 'set-steps', request: id, steps: [{ team, days: 1, reviewer: null }] })) }));
  for (const id of ['1001', '1002']) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
  const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
  const swapped = unwrap(
    await t.call('reorderRequests', { deskId, expectedRevision: view.desk.revision, order: ['1002', '1001'], reason: `${SECRET} closes Friday`, reasonCategory: 'leadership-priority' }),
  );
  return { deskId, decision: swapped.decision as DecisionRecord };
}

const PANEL = (id: string): Caller => ({ ...LEAD, extension: { project: { id: SPACE }, issue: { id } } });
const fromComment = (commentId: string, text: string): TextSpan => ({ source: { kind: 'comment', commentId }, start: 0, end: text.length, text });
const fromDescription = (text: string): TextSpan => ({ source: { kind: 'description' }, start: 0, end: text.length, text });

/** A pending proposal for `issueId`, quoting the description and a comment. */
async function pendingProposal(t: ReturnType<typeof setup>, deskId: string, issueId: string, quotes: TextSpan[]) {
  await t.db.proposals.insert({
    proposal_id: `prop-${issueId}`,
    desk_id: deskId,
    issue_id: issueId,
    source: 'parser',
    status: 'pending',
    steps_json: quotes.map((quote) => ({ teamName: 'Legal', team: null, days: 1, reviewerName: null, reviewer: null, citations: [quote] })),
    confidence_pct: 90,
    unread_json: [],
    created_by: LEAD.accountId,
    created_at: t.now(),
    decided_by: null,
    decided_at: null,
  });
}

/** Steps confirmed for `issueId` from a proposal, each citing one quote (as a confirmed proposal records them). */
async function confirmedSteps(t: ReturnType<typeof setup>, deskId: string, issueId: string, quotes: TextSpan[]) {
  const loaded = await loadDesk(t.db, { deskId });
  if (loaded.kind === 'none') throw new Error('no desk');
  const team = loaded.state.teams[0].id;
  const saved = await appendRevision(t.db, {
    deskId,
    revision: loaded.state.revision + 1,
    change: { kind: 'confirm', proposalId: `prop-${issueId}-done`, requestId: issueId, source: 'parser', steps: quotes.map(() => ({ team, days: 1, reviewer: null })), citations: quotes.map((quote) => [quote]) },
    order: [...loaded.state.order],
    anchorDate: loaded.state.anchorDate,
    actor: LEAD.accountId,
    now: t.now(),
  });
  if (saved.kind !== 'saved') throw new Error(saved.kind);
}

describe('quotes from a request (second final review, 5.1 #3)', () => {
  it('a request the caller cannot open gets no proposal at all, not even its description quotes', async () => {
    const t = setup();
    const { deskId } = await deskWithDecision(t);
    await pendingProposal(t, deskId, '1002', [fromDescription('Initech wants Legal for 1 day')]);
    t.secured.add('1002');
    const panel = unwrap(await t.call('getRequestPanel', { requestId: '1002' }, PANEL('1002')));
    expect(panel.proposal).toBeNull();
    expect(JSON.stringify(panel)).not.toContain('Initech');
  });

  it('shared desk rows carry no quote from a comment, for anyone; the steps and quotes from the request itself stay', async () => {
    const t = setup();
    const { deskId } = await deskWithDecision(t);
    t.comments.push({ id: 'c7', issueId: '1001', body: 'Board only: Initech needs 1 Legal day', restricted: true });
    await confirmedSteps(t, deskId, '1001', [fromDescription('Legal for 1 day'), fromComment('c7', 'Board only: Initech needs 1 Legal day')]);
    for (const view of [unwrap(await t.call('getDesk', { projectId: SPACE })), unwrap(await t.call('syncDesk', { deskId }))]) {
      const row = [...view.requests, ...view.unplaced].find((candidate) => candidate.requestId === '1001');
      expect(row?.steps).toHaveLength(2);
      expect(row?.steps.flatMap((step) => step.citations)).toEqual([fromDescription('Legal for 1 day')]);
      expect(JSON.stringify(view)).not.toContain('Board only');
    }
  });

  it("the request's own panel shows a confirmed comment quote only while Jira shows that comment to the caller", async () => {
    const t = setup();
    const { deskId } = await deskWithDecision(t);
    t.comments.push({ id: 'c7', issueId: '1001', body: 'Board only: Initech needs 1 Legal day', restricted: true });
    t.comments.push({ id: 'c8', issueId: '1001', body: 'Legal, 1 day please', restricted: false });
    await confirmedSteps(t, deskId, '1001', [fromComment('c7', 'Board only: Initech needs 1 Legal day'), fromComment('c8', 'Legal, 1 day please')]);
    const panel = unwrap(await t.call('getRequestPanel', { requestId: '1001' }, PANEL('1001')));
    expect(panel.request?.steps).toHaveLength(2);
    expect(panel.request?.steps.flatMap((step) => step.citations)).toEqual([fromComment('c8', 'Legal, 1 day please')]);
    expect(JSON.stringify(panel)).not.toContain('Board only');
  });
});

describe("a settings change refused because of a request (second final review, 5.1, validation errors)", () => {
  /** Ana does a DESK-2 step, and DESK-2 has a Finance step: removing either is refused because of DESK-2. */
  async function anaOnDesk2(t: ReturnType<typeof setup>, deskId: string) {
    const loaded = await loadDesk(t.db, { deskId });
    if (loaded.kind === 'none') throw new Error('no desk');
    const [team] = loaded.state.teams;
    const [ana] = loaded.state.reviewers;
    const other = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Finance' }] })).createdIds[0] as string;
    const steps = [{ team: team.id, days: 1, reviewer: ana.id }, { team: other, days: 1, reviewer: null }];
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-steps', request: '1002', steps }] }));
    return { ana: ana.id, other };
  }

  it("names the request only to someone who can open it", async () => {
    const t = setup();
    const { deskId } = await deskWithDecision(t);
    const { ana, other } = await anaOnDesk2(t, deskId);
    const tries = [[{ kind: 'remove-reviewer', reviewer: ana }], [{ kind: 'update-reviewer', reviewer: ana, team: other }], [{ kind: 'remove-team', team: other }]];
    for (const edits of tries) {
      const open = await t.call('editDesk', { deskId, edits });
      expect(open).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining('DESK-2') } });
    }
    t.secured.add('1002');
    for (const edits of tries) {
      const answer = await t.call('editDesk', { deskId, edits });
      expect(answer).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      expect(JSON.stringify(answer)).not.toMatch(/DESK-2|1002|Initech/);
    }
  });
});

describe('a request the caller cannot open in Jira is shown masked, never dropped', () => {
  it('desk rows and the names directory: still counted and placed, without its key or title', async () => {
    const t = setup();
    const { deskId } = await deskWithDecision(t);
    t.secured.add('1002');
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(view.requests.map((row) => row.requestId)).toEqual(['1002', '1001']);
    expect(view.requests[0]).toMatchObject({ key: '', title: HIDDEN_REQUEST_TITLE, position: 0 });
    expect(view.requests[1]).toMatchObject({ key: 'DESK-1', title: 'Globex DPA' });
    expect(view.names.requests['1002']).toEqual({ key: '', title: HIDDEN_REQUEST_TITLE });
    expect(JSON.stringify(view)).not.toContain('Initech');
    const grid = unwrap(await t.call('getDayGrid', { deskId }));
    expect(JSON.stringify(grid)).not.toContain('Initech');
    expect(JSON.stringify(unwrap(await t.call('syncDesk', { deskId })))).not.toContain('Initech');
  });

  it('decisions and their impacts: no title and no written reason for a request the caller cannot open', async () => {
    const t = setup();
    const { decision } = await deskWithDecision(t);
    t.secured.add('1002');
    const panel = unwrap(await t.call('getRequestPanel', { requestId: '1001' }, { ...LEAD, extension: { project: { id: SPACE }, issue: { id: '1001' } } }));
    expect(panel.decisions).toHaveLength(1);
    expect(JSON.stringify(panel)).not.toContain('Initech');
    expect(panel.decisions[0].reasonCategory).toBe('leadership-priority');
    const record = unwrap(await t.call('getDecision', { decisionId: decision.decisionId }));
    expect(JSON.stringify(record)).not.toContain('Initech');
    expect(record.impacts.map((impact) => impact.requestId).sort()).toEqual(['1001', '1002']);
    const listed = unwrap(await t.call('listDecisions', { deskId: decision.deskId }));
    expect(JSON.stringify(listed)).not.toContain('Initech');
  });

  it("a date's explanation: the requests around it are named only if the caller can open them", async () => {
    const t = setup();
    await deskWithDecision(t);
    t.secured.add('1002');
    const answer = unwrap(await t.call('explainDate', { requestId: '1001' }));
    expect(answer.names.requests['1002']).toEqual({ key: '', title: HIDDEN_REQUEST_TITLE });
    expect(answer.names.requests['1001']).toMatchObject({ key: 'DESK-1' });
    expect(JSON.stringify(answer)).not.toContain('Initech');
  });

  it('the dashboard (tab and gadget): an at-risk request is still listed, without its key or title', async () => {
    const t = setup();
    const { deskId } = await deskWithDecision(t);
    const open = unwrap(await t.call('getDashboard', { deskId }));
    expect(open.atRisk.some((risk) => risk.requestId === '1002' && risk.title === SECRET)).toBe(true);
    t.secured.add('1002');
    const board = unwrap(await t.call('getDashboard', { deskId }));
    expect(board.atRisk.map((risk) => risk.requestId)).toEqual(open.atRisk.map((risk) => risk.requestId));
    expect(board.atRisk.find((risk) => risk.requestId === '1002')).toMatchObject({ key: '', title: HIDDEN_REQUEST_TITLE });
    expect(board.names.requests['1002']).toEqual({ key: '', title: HIDDEN_REQUEST_TITLE });
    expect(board.record).toEqual(open.record);
    expect(JSON.stringify(board)).not.toContain('Initech');
  });

  it("comparing and accepting offers: the lead's answers name only requests they can open", async () => {
    const t = setup();
    const { deskId } = await deskWithDecision(t);
    t.issues.push({ id: '1003', key: 'DESK-3', summary: 'Rush contract' });
    unwrap(await t.call('syncDesk', { deskId }));
    const team = unwrap(await t.call('getDesk', { projectId: SPACE })).names.teams;
    const teamId = Object.keys(team)[0];
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-steps', request: '1003', steps: [{ team: teamId, days: 1, reviewer: null }] }] }));
    t.secured.add('1002');
    const preview = unwrap(await t.call('compareOffers', { requestId: '1003', placements: [{ kind: 'top' }] }));
    expect(preview.offers[0].impacts.map((impact) => impact.request)).toContain('1002');
    expect(preview.names.requests['1002']).toEqual({ key: '', title: HIDDEN_REQUEST_TITLE });
    expect(preview.names.requests['1003']).toMatchObject({ key: 'DESK-3' });
    expect(JSON.stringify(preview)).not.toContain('Initech');
    const accepted = unwrap(
      await t.call('acceptOffer', { previewId: preview.previewId, offerId: preview.offers[0].offerId, position: 0, reason: 'Board call', reasonCategory: 'leadership-priority', retryId: 'retry-1' }),
    );
    expect(JSON.stringify(accepted)).not.toContain('Initech');
    expect(accepted.decision.impacts.find((impact) => impact.requestId === '1002')).toMatchObject({ key: '', title: HIDDEN_REQUEST_TITLE });
    // The lead who just wrote the reason gets it back.
    expect(accepted.decision.reason).toBe('Board call');
  });

  it('a caller who can open everything still sees every title and the reason', async () => {
    const t = setup();
    const { decision } = await deskWithDecision(t);
    const record = unwrap(await t.call('getDecision', { decisionId: decision.decisionId }));
    expect(record.reason).toBe(`${SECRET} closes Friday`);
    expect(unwrap(await t.call('getDesk', { projectId: SPACE })).requests[0].title).toBe(SECRET);
  });
});

describe('the internal note on a moved request', () => {
  it("never repeats the rush's title nor the lead's written reason: who, when, the kind of reason and the dates", () => {
    const decision = {
      decisionId: 'decision-1',
      kind: 'accept',
      rush: { requestId: '1009', key: 'DESK-9', title: `RUSH: ${SECRET}`, promisedDate: '2027-01-05', earliestFinish: '2027-01-05', late: false },
      chosen: { placement: { kind: 'top' }, outcome: 'placed', position: 0 },
      reason: `${SECRET} board call`,
      reasonCategory: 'leadership-priority',
      approvedBy: { accountId: 'lead-1', displayName: 'Dana Lead' },
      approvedAt: '2027-01-04T09:00:00.000Z',
      clock: { mode: 'real', today: '2027-01-04', timeZone: 'UTC' },
      impacts: [{ requestId: '1001', key: 'DESK-1', title: 'Globex DPA', finishBefore: '2027-01-04', finishAfter: '2027-01-05', promisedDate: '2027-01-06', newlyLate: false }],
      names: { teams: {}, reviewers: {}, requests: {} },
    } as unknown as DecisionRecord;
    const note = noteFor(decision, { requestId: '1001', role: 'moved' }).join('\n');
    expect(note).not.toContain('Initech');
    expect(note).not.toContain('RUSH');
    expect(note).toContain('Dana Lead');
    expect(note).toMatch(/Mon 4 Jan|4 Jan/);
    expect(note).toMatch(/Tue 5 Jan|5 Jan/);
    expect(note.toLowerCase()).toContain('leadership');
    // Nor does the rush's own note (second final review, 5.1 #4): its agents can open the rush, but
    // the written reason may name any request on the desk. The kind of reason is there.
    const rushNote = noteFor(decision, { requestId: '1009', role: 'rush' }).join('\n');
    expect(rushNote).not.toContain('board call');
    expect(rushNote).not.toContain('Initech acquisition board');
    expect(rushNote.toLowerCase()).toContain('leadership');
    expect(rushNote).toContain("The desk lead's full reason is on the decision in Honest Queue.");
    // It counts only promises this decision newly breaks, and says so (Astra's second review, 5.3).
    expect(rushNote).toContain('1 other request moves; none of them newly misses its promised date.');
    const late = noteFor({ ...decision, impacts: decision.impacts.map((impact) => ({ ...impact, newlyLate: true })) }, { requestId: '1009', role: 'rush' }).join('\n');
    expect(late).toContain('1 other request moves; 1 of them newly misses its promised date.');
    // A date that could still change says so, on both notes.
    const unsure = { ...decision, rush: { ...decision.rush!, status: 'uncertain' as const }, impacts: decision.impacts.map((impact) => ({ ...impact, statusAfter: 'uncertain' as const })) };
    expect(noteFor(unsure, { requestId: '1009', role: 'rush' }).join('\n')).toContain('Expected finish: Tue 5 Jan, a date that could still change. Promised: Tue 5 Jan.');
    expect(noteFor(unsure, { requestId: '1001', role: 'moved' }).join('\n')).toContain('Expected finish moves from Mon 4 Jan to Tue 5 Jan, a date that could still change. Promised: Wed 6 Jan.');
    expect(rushNote).toContain('Expected finish: Tue 5 Jan. Promised: Tue 5 Jan.');
  });

  it("the app's own record keeps the written reason only for someone who can open every request on the desk then", () => {
    const decision = {
      decisionId: 'decision-1',
      kind: 'accept',
      rush: { requestId: '1009', key: 'DESK-9', title: 'RUSH: NDA', promisedDate: '2027-01-05', earliestFinish: '2027-01-05', late: false },
      chosen: { placement: { kind: 'top' }, outcome: 'placed', position: 0 },
      reason: `Keeps ${SECRET} on time`,
      reasonCategory: 'deal-deadline',
      approvedBy: { accountId: 'lead-1', displayName: 'Dana Lead' },
      approvedAt: '2027-01-04T09:00:00.000Z',
      clock: { mode: 'real', today: '2027-01-04', timeZone: 'UTC' },
      impacts: [{ requestId: '1001', key: 'DESK-1', title: 'Globex DPA', finishBefore: '2027-01-04', finishAfter: '2027-01-05', promisedDate: '2027-01-06', newlyLate: false }],
      // DESK-2 didn't move, but was on the desk, so the reason may name it.
      names: { teams: {}, reviewers: {}, requests: { '1001': { key: 'DESK-1', title: 'Globex DPA' }, '1002': { key: 'DESK-2', title: SECRET }, '1009': { key: 'DESK-9', title: 'RUSH: NDA' } } },
    } as unknown as DecisionRecord;
    const partly = maskDecision(decision, new Set(['1001', '1009']));
    expect(JSON.stringify(partly)).not.toContain('Initech');
    expect(partly.reason).toBe(HIDDEN_REASON_WORDS);
    expect(maskDecision(decision, new Set(['1001', '1002', '1009'])).reason).toBe(decision.reason);
  });
});
