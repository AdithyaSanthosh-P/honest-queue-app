/**
 * Intake proposals (plan T-207) on the in-memory store and a fake Jira.
 * Verify: `npm test -- intake-service`.
 */
import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import type { Proposal } from '../../shared/intake';
import type { Row } from '../../shared/schema';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { deskService } from '../../src/services/desk/service';
import { loadDesk } from '../../src/services/desk/store';
import { createProposal, intakeService } from '../../src/services/intake/service';
import { createFakeJira } from '../mocks/fake-jira';
import { createMemoryTables } from '../mocks/memory-tables';

const SPACE = '10000';
const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };

interface Issue {
  id: string;
  key: string;
  summary: string;
  duedate: string | null;
  description: string;
  comments: Array<{ id: string; body: string }>;
}

function setup() {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const inJira: Issue[] = [];
  /** Comments the person reading cannot see (restricted to a group they are not in). */
  const hidden = new Set<string>();
  /** Requests the person asking cannot open in Jira (work item security); the app still reads them. */
  const hiddenIssues = new Set<string>();
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, (call) => {
    const jql = String((call.body as { jql?: string }).jql);
    // A search by ID, as the user, is how the app asks whether they can open a request.
    const found = jql.startsWith('id in') ? inJira.filter((issue) => jql.includes(`"${issue.id}"`) && !(call.actor === 'user' && hiddenIssues.has(issue.id))) : inJira;
    return { status: 200, body: { issues: found.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true } };
  });
  jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: LEAD.accountId, displayName: 'Dana Lead' } });
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [] } });
  jira.on('GET', /\/rest\/api\/3\/issue\/\d+\?fields=/, (call) => {
    const issue = inJira.find((candidate) => call.path.includes(`/issue/${candidate.id}?`));
    return issue ? { status: 200, body: { id: issue.id, key: issue.key, fields: { summary: issue.summary, description: issue.description } } } : { status: 404 };
  });
  jira.on('GET', /\/rest\/api\/3\/issue\/\d+\/comment\?/, (call) => {
    const issue = inJira.find((candidate) => call.path.includes(`/issue/${candidate.id}/comment`));
    if (!issue) return { status: 404 };
    const newest = [...issue.comments].filter((comment) => !hidden.has(comment.id)).reverse();
    return { status: 200, body: { comments: newest.map((comment) => ({ id: comment.id, author: { displayName: 'Maya' }, created: '2027-01-04T08:00:00.000Z', body: comment.body })) } };
  });
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => false };
  let clock = Date.parse('2027-01-04T09:00:00.000Z');
  let ids = 0;
  const deps = { tables: db, jira: jiraClient(jira, { sleep: async () => undefined }), now: () => new Date((clock += 1000)).toISOString(), newId: (prefix: string) => `${prefix}-${(ids += 1)}` };
  const services = { ...deskService({ ...deps, rights }), ...intakeService(deps) };
  const call = async <K extends ResolverName>(name: K, request: unknown, caller: Caller = LEAD): Promise<ResultOf<K>> => {
    const service = services[name] as ((request: unknown, caller: Caller) => Promise<ResultOf<K>>) | undefined;
    if (!service) throw new Error(`no service ${name}`);
    return service(request, caller);
  };
  /** Moves the clock on by whole days. */
  const later = (days: number) => {
    clock += days * 24 * 60 * 60_000;
  };
  return { db, inJira, hidden, hiddenIssues, deps, call, later };
}

type Setup = ReturnType<typeof setup>;

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

/** A desk with two teams, Legal and Privacy, and DESK-1 asking for Legal then Privacy. */
async function desk(t: Setup) {
  t.inJira.push({ id: '1001', key: 'DESK-1', summary: 'Globex DPA', duedate: '2027-01-15', description: 'Legal 2 days, then Privacy 1 day.', comments: [] });
  const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
  unwrap(await t.call('syncDesk', { deskId }));
  const made = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }, { kind: 'add-team', name: 'Privacy' }] }));
  const [legal, privacy] = made.createdIds as string[];
  return { deskId, legal, privacy };
}

describe('proposing steps', () => {
  it("reads the request's text as the user, matches teams to the desk, and saves a pending proposal with its citations", async () => {
    const t = setup();
    const { legal, privacy } = await desk(t);
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    expect(proposal).toMatchObject({ request: '1001', source: 'parser', status: 'pending', createdBy: LEAD.accountId, decidedBy: null });
    expect(proposal.steps.map((step) => [step.teamName, step.team, step.days])).toEqual([
      ['Legal', legal, 2],
      ['Privacy', privacy, 1],
    ]);
    for (const step of proposal.steps) expect(step.citations.length).toBeGreaterThan(0);
    expect(proposal.confidence).toBeGreaterThan(0);
    const panel = unwrap(await t.call('getRequestPanel', { requestId: '1001' }));
    expect(panel.proposal?.id).toBe(proposal.id);
    expect(unwrap(await t.call('getDesk', { projectId: SPACE })).unplaced.find((row) => row.requestId === '1001')).toMatchObject({ hasPendingProposal: true });
  });

  it("a comment is read too, and the step cites the comment it came from", async () => {
    const t = setup();
    const { privacy } = await desk(t);
    t.inJira[0].description = 'Please review.';
    t.inJira[0].comments.push({ id: 'c1', body: 'Privacy 3 days.' });
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    expect(proposal.steps).toMatchObject([{ teamName: 'Privacy', team: privacy, days: 3 }]);
    expect(proposal.steps[0].citations[0].source).toEqual({ kind: 'comment', commentId: 'c1' });
  });

  it('AI suggestions are off (no Forge LLM on this app), in plain words; an unknown request is refused', async () => {
    const t = setup();
    await desk(t);
    expect(await t.call('proposeSteps', { requestId: '1001', source: 'ai' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: 'Suggestions by AI are switched off for this app. Use "Read the request" instead.' } });
    expect(await t.call('proposeSteps', { requestId: '9999', source: 'parser' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it("an agent's proposal keeps only steps that cite the request's text", async () => {
    const t = setup();
    const { deskId, legal } = await desk(t);
    const span = { source: { kind: 'description' as const }, start: 0, end: 5, text: 'Legal' };
    const proposal = await createProposal(t.deps, {
      deskId,
      requestId: '1001',
      source: 'agent',
      createdBy: 'agent-account',
      steps: [
        { teamName: 'Legal', team: legal, days: 2, reviewerName: null, reviewer: null, citations: [span] },
        { teamName: 'Finance', team: null, days: 1, reviewerName: null, reviewer: null, citations: [] },
      ],
    });
    expect(proposal.steps.map((step) => step.teamName)).toEqual(['Legal']);
    expect(proposal.confidence).toBeNull();
  });
});

describe('confirming and rejecting', () => {
  it("confirm turns the proposal into the request's steps, marked as read from the text, with their citations", async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    const done = unwrap(await t.call('confirmProposal', { proposalId: proposal.id }));
    expect(done.proposal).toMatchObject({ status: 'confirmed', decidedBy: LEAD.accountId });
    const loaded = await loadDesk(t.db, { deskId });
    if (loaded.kind !== 'desk') throw new Error('no desk');
    const steps = loaded.state.requests.find((request) => request.id === '1001')?.steps ?? [];
    expect(steps.map((step) => [step.daysTotal, step.source])).toEqual([
      [2, 'parser'],
      [1, 'parser'],
    ]);
    expect(steps[0].citations).toEqual(proposal.steps[0].citations);
    expect(loaded.state.revision).toBe(done.revision);
  });

  it('a lead can correct the steps while confirming; a step with no team or size is refused and the proposal stays pending', async () => {
    const t = setup();
    const { legal } = await desk(t);
    t.inJira[0].description = 'Legal 2 days, then Privacy.'; // Privacy has no size
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    expect(await t.call('confirmProposal', { proposalId: proposal.id })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(t.db.dump('proposals')[0]).toMatchObject({ status: 'pending' });
    const done = unwrap(await t.call('confirmProposal', { proposalId: proposal.id, steps: [{ team: legal, days: 3, reviewer: null }] }));
    expect(done.proposal.status).toBe('confirmed');
  });

  it('a decided proposal is not decided again; confirming at once from two screens saves the steps once', async () => {
    const t = setup();
    await desk(t);
    const proposal: Proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    const before = t.db.dump('desk_revisions').length;
    const [a, b] = await Promise.all([t.call('confirmProposal', { proposalId: proposal.id }), t.call('confirmProposal', { proposalId: proposal.id })]);
    // Both screens are told it is confirmed, with the same revision; the steps are saved once.
    expect(a.ok && b.ok && a.data.revision === b.data.revision).toBe(true);
    expect(t.db.dump('desk_revisions').length).toBe(before + 1);
    expect(await t.call('rejectProposal', { proposalId: proposal.id })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: 'This suggestion was already confirmed.' } });
  });

  it('reject keeps the record as rejected, and it can no longer be confirmed', async () => {
    const t = setup();
    await desk(t);
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    expect(unwrap(await t.call('rejectProposal', { proposalId: proposal.id }))).toMatchObject({ status: 'rejected', decidedBy: LEAD.accountId });
    expect(t.db.dump('proposals')).toHaveLength(1);
    expect(await t.call('confirmProposal', { proposalId: proposal.id })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: 'This suggestion was already rejected.' } });
    expect(unwrap(await t.call('getRequestPanel', { requestId: '1001' })).proposal).toBeNull();
  });

  it('rule 3: a desk rebuilt from its revisions keeps where confirmed steps came from', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    unwrap(await t.call('confirmProposal', { proposalId: proposal.id }));
    const original = await loadDesk(t.db, { deskId });
    const fresh = createMemoryTables();
    await fresh.desks.insert({ ...(t.db.dump('desks')[0] as Row<'desks'>), projected_revision: 0 });
    for (const row of t.db.dump('desk_revisions')) await fresh.desk_revisions.insert(row as Row<'desk_revisions'>);
    const rebuilt = await loadDesk(fresh, { deskId });
    if (original.kind !== 'desk' || rebuilt.kind !== 'desk') throw new Error('no desk');
    expect(rebuilt.state.requests).toEqual(original.state.requests);
  });
});

describe("the T-207 review", () => {
  it('HOLD 1: a confirm cut off before the steps are saved leaves the proposal pending, so a retry works', async () => {
    const t = setup();
    await desk(t);
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    const insert = t.db.desk_revisions.insert;
    t.db.desk_revisions.insert = async () => {
      throw new Error('the function stopped');
    };
    await expect(t.call('confirmProposal', { proposalId: proposal.id })).rejects.toThrow('the function stopped');
    t.db.desk_revisions.insert = insert;
    expect(t.db.dump('proposals')[0]).toMatchObject({ status: 'pending' });
    expect(unwrap(await t.call('confirmProposal', { proposalId: proposal.id })).proposal.status).toBe('confirmed');
  });

  it('HOLD 1: a confirm cut off after the steps are saved is finished by the retry, without saving them twice', async () => {
    const t = setup();
    await desk(t);
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    const before = t.db.dump('desk_revisions').length;
    const update = t.db.proposals.update;
    t.db.proposals.update = async () => {
      throw new Error('the function stopped');
    };
    await expect(t.call('confirmProposal', { proposalId: proposal.id })).rejects.toThrow('the function stopped');
    t.db.proposals.update = update;
    // The steps are saved, so rejecting it now would be wrong.
    expect(await t.call('rejectProposal', { proposalId: proposal.id })).toMatchObject({ ok: false, error: { message: 'This suggestion was already confirmed.' } });
    const retry = unwrap(await t.call('confirmProposal', { proposalId: proposal.id }));
    expect(retry.proposal.status).toBe('confirmed');
    expect(t.db.dump('desk_revisions').length).toBe(before + 1);
    expect(retry.revision).toBe(before + 1);
  });

  it('HOLD 2: the panel shows no step or quote taken from a comment the person looking cannot see', async () => {
    const t = setup();
    await desk(t);
    t.inJira[0].description = 'Please review.';
    t.inJira[0].comments.push({ id: 'c1', body: 'Privacy 3 days.' });
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    expect(proposal.steps).toHaveLength(1);
    t.hidden.add('c1'); // restricted: this viewer can no longer see it
    const panel = unwrap(await t.call('getRequestPanel', { requestId: '1001' }));
    expect(panel.proposal?.steps).toEqual([]);
    expect(JSON.stringify(panel.proposal)).not.toContain('Privacy 3 days');
  });

  it('HOLD 2 (second final review, W3-A follow-up): confirming a proposal never sends back a quote from a comment the confirming lead cannot see', async () => {
    const t = setup();
    const { legal } = await desk(t);
    t.inJira[0].description = 'Legal 2 days.';
    t.inJira[0].comments.push({ id: 'c7', body: 'Privacy 3 days.' });
    // Lead A, who can read c7, reads the request: the proposal quotes c7.
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    expect(proposal.steps).toHaveLength(2);
    // Lead B can open the request but not c7. They saw only the Legal step, and confirm it as shown.
    t.hidden.add('c7');
    const panel = unwrap(await t.call('getRequestPanel', { requestId: '1001' }));
    expect(panel.proposal?.steps.map((step) => step.team)).toEqual([legal]);
    const drafts = panel.proposal!.steps.map((step) => ({ team: step.team, days: step.days, reviewer: step.reviewer }));
    const answer = await t.call('confirmProposal', { proposalId: panel.proposal!.id, steps: drafts });
    expect(answer.ok).toBe(true);
    expect(JSON.stringify(answer)).not.toContain('Privacy 3 days');
    // The steps saved are the ones B was shown, with the quotes B could see.
    const after = unwrap(await t.call('getRequestPanel', { requestId: '1001' }));
    expect(after.request?.steps.map((step) => step.team)).toEqual([legal]);
    expect(JSON.stringify(t.db.dump('desk_revisions'))).not.toContain('Privacy 3 days');
  });

  it("HOLD 2 (W3-A follow-up): plain Confirm on a proposal with steps the lead can't see confirms nothing and says why", async () => {
    const t = setup();
    await desk(t);
    t.inJira[0].description = 'Legal 2 days.';
    t.inJira[0].comments.push({ id: 'c7', body: 'Privacy 3 days.' });
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    t.hidden.add('c7');
    const revisionsBefore = t.db.dump('desk_revisions').length;
    const answer = await t.call('confirmProposal', { proposalId: proposal.id });
    expect(answer).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(JSON.stringify(answer)).not.toContain('Privacy 3 days');
    expect(t.db.dump('desk_revisions')).toHaveLength(revisionsBefore);
    expect(t.db.dump('proposals')[0].status).toBe('pending');
  });

  it('HOLD 2 (W3-A follow-up): rejecting a proposal sends back no quote from a comment the lead cannot see', async () => {
    const t = setup();
    await desk(t);
    t.inJira[0].description = 'Legal 2 days.';
    t.inJira[0].comments.push({ id: 'c7', body: 'Privacy 3 days.' });
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    t.hidden.add('c7');
    const answer = await t.call('rejectProposal', { proposalId: proposal.id });
    expect(answer).toMatchObject({ ok: true, data: { status: 'rejected' } });
    expect(JSON.stringify(answer)).not.toContain('Privacy 3 days');
  });

  it("W3-A follow-up: confirm or reject on a request the lead can't open in Jira is refused, in neutral words, and changes nothing", async () => {
    const t = setup();
    await desk(t);
    t.inJira[0].comments.push({ id: 'c7', body: 'Privacy 3 days.' });
    const proposal = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    t.hiddenIssues.add('1001');
    const revisionsBefore = t.db.dump('desk_revisions').length;
    for (const answer of [await t.call('confirmProposal', { proposalId: proposal.id }), await t.call('rejectProposal', { proposalId: proposal.id })]) {
      expect(answer).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
      const words = JSON.stringify(answer);
      for (const secret of ['DESK-1', 'Globex', 'Privacy 3 days', 'Legal 2 days']) expect(words).not.toContain(secret);
    }
    expect(t.db.dump('desk_revisions')).toHaveLength(revisionsBefore);
    expect(t.db.dump('proposals')[0]).toMatchObject({ status: 'pending', decided_by: null });
  });

  it('SHOULD 3: a proposal too big to save is refused, and nothing is saved', async () => {
    const t = setup();
    const { deskId, legal } = await desk(t);
    const span = { source: { kind: 'description' as const }, start: 0, end: 70_000, text: 'x'.repeat(70_000) };
    await expect(
      createProposal(t.deps, { deskId, requestId: '1001', source: 'agent', createdBy: 'a', steps: [{ teamName: 'Legal', team: legal, days: 1, reviewerName: null, reviewer: null, citations: [span] }] }),
    ).rejects.toThrow('too big');
    expect(t.db.dump('proposals')).toHaveLength(0);
  });
});

describe('coord follow-up 3: an agent replacing its proposal while a lead confirms it', () => {
  it('when the pending proposal was decided meanwhile, a new pending one is saved and returned, never a false "saved"', async () => {
    const t = setup();
    const { deskId, legal } = await desk(t);
    const span = { source: { kind: 'description' as const }, start: 0, end: 5, text: 'Legal' };
    const step = (days: number) => ({ teamName: 'Legal', team: legal, days, reviewerName: null, reviewer: null, citations: [span] });
    const first = await createProposal(t.deps, { deskId, requestId: '1001', source: 'agent', createdBy: 'agent-1', steps: [step(2)] });
    // The lead confirms between the agent's read and its update: the update matches nothing.
    const update = t.db.proposals.update;
    t.db.proposals.update = async (where, set) => {
      t.db.proposals.update = update;
      await update({ proposal_id: first.id }, { status: 'confirmed', decided_by: 'lead-1', decided_at: '2027-01-04T10:00:00.000Z' });
      return update(where, set);
    };
    const second = await createProposal(t.deps, { deskId, requestId: '1001', source: 'agent', createdBy: 'agent-1', steps: [step(3)] });
    expect(second.id).not.toBe(first.id);
    const rows = t.db.dump('proposals');
    expect(rows.find((row) => row.proposal_id === first.id)).toMatchObject({ status: 'confirmed' });
    expect(rows.find((row) => row.proposal_id === second.id)).toMatchObject({ status: 'pending' });
    expect(second).toMatchObject({ status: 'pending', steps: [{ days: 3 }] });
  });
});

describe('across midnight (final review, 4 #4: confirming is measured on today\'s plan)', () => {
  it('a 1-day proposal confirmed a day after the desk was made, for a placed request, finishes that day after a reload', async () => {
    const t = setup();
    const { deskId, legal, privacy } = await desk(t);
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-reviewer', team: legal, displayName: 'Ana', accountId: null }, { kind: 'add-reviewer', team: privacy, displayName: 'Ben', accountId: null }] }));
    // Monday: DESK-1 gets Legal 2 days then Privacy 1 day, and goes in the queue.
    const first = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    unwrap(await t.call('confirmProposal', { proposalId: first.id }));
    unwrap(await t.call('placeAtBottom', { deskId, requestId: '1001' }));
    const monday = unwrap(await t.call('getDesk', { projectId: SPACE })).requests.find((row) => row.requestId === '1001');
    expect(monday?.earliestFinish).toBe('2027-01-06');

    // Tuesday: an agent proposes one day of Legal from now on, and the lead confirms it.
    t.later(1);
    const span = { source: { kind: 'description' as const }, start: 0, end: 5, text: 'Legal' };
    const agent = await createProposal(t.deps, {
      deskId,
      requestId: '1001',
      source: 'agent',
      createdBy: 'agent-account',
      steps: [{ teamName: 'Legal', team: legal, days: 1, reviewerName: null, reviewer: null, citations: [span] }],
    });
    unwrap(await t.call('confirmProposal', { proposalId: agent.id }));

    // A reload plans from Tuesday: the request finishes today, not "done" with no date.
    const row = unwrap(await t.call('getDesk', { projectId: SPACE })).requests.find((candidate) => candidate.requestId === '1001');
    expect(row?.status).not.toBe('done');
    expect(row?.earliestFinish).toBe('2027-01-05');
    expect(t.db.dump('desks')[0].anchor_date).toBe('2027-01-05');
    expect(t.db.dump('desk_revisions').at(-1)?.anchor_date).toBe('2027-01-05');
  });

  it("a day later, the request panel shows the work left as of today, the same figure an edit is measured against", async () => {
    const t = setup();
    const { deskId, legal, privacy } = await desk(t);
    const made = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-reviewer', team: legal, displayName: 'Ana', accountId: null }, { kind: 'add-reviewer', team: privacy, displayName: 'Ben', accountId: null }] }));
    const [ana] = made.createdIds as string[];
    const first = unwrap(await t.call('proposeSteps', { requestId: '1001', source: 'parser' }));
    unwrap(await t.call('confirmProposal', { proposalId: first.id }));
    unwrap(await t.call('placeAtBottom', { deskId, requestId: '1001' }));
    // Monday: Legal 2 days, nobody started yet.
    let panel = unwrap(await t.call('getRequestPanel', { requestId: '1001' }));
    expect(panel.request?.steps.map((step) => [step.daysTotal, step.daysRemaining, step.owner])).toEqual([
      [2, 2, null],
      [1, 1, null],
    ]);
    // Tuesday, nothing saved since Monday: Ana did Monday's day, so 1 of 2 days left, started by Ana.
    t.later(1);
    panel = unwrap(await t.call('getRequestPanel', { requestId: '1001' }));
    expect(panel.request?.steps.map((step) => [step.daysTotal, step.daysRemaining, step.owner])).toEqual([
      [2, 1, ana],
      [1, 1, null],
    ]);
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(view.requests.find((row) => row.requestId === '1001')?.steps[0]).toMatchObject({ daysRemaining: 1, owner: ana });
  });
});
