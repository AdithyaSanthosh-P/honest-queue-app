/**
 * The customer message service (wave 2, feature B) on the in-memory store and a fake Jira: the
 * draft for a moved request, saving it, and sending it once as a public comment, as the lead.
 * Verify: `npm test -- messages-service`.
 */
import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import type { ComparePreview } from '../../shared/offers';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { decisionsService } from '../../src/services/decisions/service';
import { deskService } from '../../src/services/desk/service';
import { messagesService, saveDraft, SENDING_HOLD_MS } from '../../src/services/messages/service';
import { referenceFor } from '../../src/services/messages/words';
import { offersService } from '../../src/services/offers/service';
import { createFakeJira, type FakeReply } from '../mocks/fake-jira';
import { createMemoryTables } from '../mocks/memory-tables';

const SPACE = '10000';
const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };

interface Issue {
  id: string;
  key: string;
  summary: string;
  duedate: string | null;
}

interface Comment {
  id: string;
  body: string;
  public: boolean;
  author: string;
}

function setup() {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const inJira: Issue[] = [];
  const comments = new Map<string, Comment[]>(); // by key
  const hiddenFromLead = new Set<string>();
  /** Requests resolved in Jira (by ID): the desk's search leaves them out; a search by ID still finds them. */
  const resolvedInJira = new Set<string>();
  /** Jira answering with another issue's ID for a key (a renamed or moved key). */
  const misreported = new Map<string, string>();
  /** Runs while Jira handles the comment POST, before it answers. */
  const during: { post: (() => Promise<void>) | null } = { post: null };
  /** Set to make the next comment POST answer this; `saved` says whether Jira kept it anyway. */
  const nextPost: { reply: FakeReply | null; saved: boolean } = { reply: null, saved: false };
  const idOf = (keyOrId: string) => inJira.find((issue) => issue.key === keyOrId || issue.id === keyOrId)?.id ?? null;
  const keyOf = (keyOrId: string) => inJira.find((issue) => issue.key === keyOrId || issue.id === keyOrId)?.key ?? null;
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, (call) => ({
    status: 200,
    body: {
      issues: inJira
        .filter((issue) => {
          const jql = String((call.body as { jql?: string }).jql);
          // A search by ID finds those named; as the lead (which requests they can open), not one Jira hides from them.
          if (jql.startsWith('id in')) return jql.includes(`"${issue.id}"`) && !(call.actor === 'user' && hiddenFromLead.has(issue.key));
          // The desk's own search leaves out a request resolved in Jira.
          return !resolvedInJira.has(issue.id);
        })
        .map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })),
      isLast: true,
    },
  }));
  jira.on('GET', /\/rest\/api\/3\/myself$/, (call) => ({ status: 200, body: call.actor === 'app' ? { accountId: 'app-1', displayName: 'Honest Queue' } : { accountId: 'lead-1', displayName: 'Dana Lead' } }));
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [] } });
  // The request as the lead sees it.
  jira.on('GET', /^\/rest\/servicedeskapi\/request\/[^/?]+$/, (call) => {
    const key = call.path.split('/').pop() as string;
    const id = idOf(key);
    return id !== null && !hiddenFromLead.has(key) ? { status: 200, body: { issueId: misreported.get(key) ?? id, issueKey: keyOf(key) } } : { status: 404 };
  });
  jira.on('GET', /^\/rest\/servicedeskapi\/request\/[^/]+\/comment\?/, (call) => {
    const key = keyOf(call.path.split('/')[4]);
    if (key === null) return { status: 404 };
    const query = new URLSearchParams(call.path.split('?')[1]);
    const start = Number(query.get('start') ?? '0');
    const limit = Number(query.get('limit') ?? '50');
    const all = (comments.get(key) ?? []).filter((comment) => comment.public || query.get('internal') !== 'false');
    const page = all.slice(start, start + limit);
    return {
      status: 200,
      body: { start, limit, size: page.length, isLastPage: start + page.length >= all.length, values: page.map((comment) => ({ id: comment.id, body: comment.body, public: comment.public, author: { accountId: comment.author } })) },
    };
  });
  jira.on('POST', /^\/rest\/servicedeskapi\/request\/[^/]+\/comment$/, async (call) => {
    if (during.post) await during.post();
    const key = keyOf(call.path.split('/')[4]);
    if (key === null) return { status: 404 };
    const body = call.body as { body: string; public: boolean };
    const add = () => {
      const list = comments.get(key) ?? [];
      const comment: Comment = { id: `c${list.length + 1}`, body: body.body, public: body.public, author: 'lead-1' };
      comments.set(key, [...list, comment]);
      return comment;
    };
    if (nextPost.reply) {
      const reply = nextPost.reply;
      nextPost.reply = null;
      if (nextPost.saved) add();
      return reply;
    }
    return { status: 201, body: { id: add().id, public: body.public } };
  });
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => true };
  const clock = { now: Date.parse('2027-01-04T09:00:00.000Z') };
  let ids = 0;
  const deps = {
    tables: db,
    jira: jiraClient(jira, { sleep: async () => undefined }),
    now: () => new Date((clock.now += 1000)).toISOString(),
    newId: (prefix: string) => `${prefix}-${(ids += 1)}`,
    enqueue: async () => undefined,
  };
  const services = { ...deskService({ ...deps, rights }), ...offersService(deps), ...decisionsService(deps), ...messagesService(deps) };
  const call = async <K extends ResolverName>(name: K, request: unknown, caller: Caller = LEAD): Promise<ResultOf<K>> => {
    const service = services[name] as ((request: unknown, caller: Caller) => Promise<ResultOf<K>>) | undefined;
    if (!service) throw new Error(`no service ${name}`);
    return service(request, caller);
  };
  const posts = () => jira.calls.filter((entry) => entry.method === 'POST' && /servicedeskapi\/request\/.+\/comment$/.test(entry.path));
  return { db, jira, inJira, comments, hiddenFromLead, resolvedInJira, misreported, during, nextPost, clock, deps, call, posts };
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
  const made = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }, { kind: 'add-reviewer', team: 'team-2', displayName: 'Ana Ruiz', accountId: null }] }));
  const [team] = made.createdIds as string[];
  unwrap(await t.call('editDesk', { deskId, edits: ['1001', '1002', '1009', '1008'].map((id) => ({ kind: 'set-steps', request: id, steps: [{ team, days: 1, reviewer: null }] })) }));
  for (const id of ['1001', '1002']) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
  return { deskId };
}

const REASON = 'The acquisition closes before the quarterly board review';

async function acceptAtTop(t: Setup, rush: string, retryId: string) {
  const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: rush, placements: [{ kind: 'top' }] }));
  const data = unwrap(
    await t.call('acceptOffer', { previewId: preview.previewId, offerId: preview.offers[0].offerId, position: 0, reason: REASON, reasonCategory: 'deal-deadline', retryId }),
  );
  return data.decision;
}

/** A desk with DESK-9 accepted at the top: DESK-1 moves from Mon 4 to Tue 5 (promised Tue 5). */
async function decided(t: Setup) {
  await desk(t);
  const decision = await acceptAtTop(t, '1009', 'retry-1');
  return { decisionId: decision.decisionId, about: { requestId: '1001', decisionId: decision.decisionId } };
}

const CLEAN = 'Hello, your request DESK-1 is now expected to finish on Tue 5 Jan, not Mon 4 Jan. We still expect to meet the date we promised.';

describe('a request the lead can no longer open in Jira (second final review, 5.1 #2)', () => {
  const SECRET = 'Hello, about DESK-1: our private note says the board pack slipped. It now finishes Tue 5 Jan.';

  /** A decided desk with a lead's own draft saved for DESK-1, then DESK-1 hidden from the lead. */
  async function hiddenWithDraft(t: Setup) {
    const { decisionId, about } = await decided(t);
    const view = unwrap(await t.call('getCustomerMessage', about));
    unwrap(await t.call('saveCustomerMessage', { ...about, text: SECRET, factsKey: view.factsKey }));
    t.hiddenFromLead.add('DESK-1');
    const row = async () => (await t.db.customer_messages.find({ decision_id: decisionId, issue_id: '1001' }, { limit: 1 }))[0];
    return { decisionId, about, factsKey: view.factsKey, row };
  }

  it('viewing returns no text and no facts', async () => {
    const t = setup();
    const { about } = await hiddenWithDraft(t);
    const answer = await t.call('getCustomerMessage', about);
    expect(answer).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(JSON.stringify(answer)).not.toMatch(/private note|2027-01-0|DESK-1/);
  });

  it('saving changes nothing and returns nothing, even with facts that are out of date', async () => {
    const t = setup();
    const { decisionId, about, factsKey, row } = await hiddenWithDraft(t);
    const before = await row();
    for (const key of [factsKey, 'not-todays-key']) {
      const answer = await t.call('saveCustomerMessage', { ...about, text: 'Overwritten', factsKey: key });
      expect(answer).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
      expect(JSON.stringify(answer)).not.toMatch(/private note|2027-01-0|DESK-1/);
    }
    expect(await row()).toEqual(before);
    expect(await t.db.customer_message_drafts.find({ decision_id: decisionId, issue_id: '1001' })).toEqual([]);
  });

  it('sending posts nothing and returns nothing, stale or already sent', async () => {
    const t = setup();
    const { about, row } = await hiddenWithDraft(t);
    const before = await row();
    const stale = await t.call('sendCustomerMessage', { ...about, text: SECRET, factsKey: 'not-todays-key' });
    expect(stale).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(JSON.stringify(stale)).not.toMatch(/private note|2027-01-0|DESK-1/);
    expect(await row()).toEqual(before);
    expect(t.posts()).toHaveLength(0);
  });

  it('a message already sent is not shown again once the lead can no longer open the request', async () => {
    const t = setup();
    const { about } = await decided(t);
    const view = unwrap(await t.call('getCustomerMessage', about));
    unwrap(await t.call('sendCustomerMessage', { ...about, text: CLEAN, factsKey: view.factsKey }));
    t.hiddenFromLead.add('DESK-1');
    for (const name of ['getCustomerMessage', 'sendCustomerMessage'] as const) {
      const answer = await t.call(name, { ...about, text: CLEAN, factsKey: view.factsKey });
      expect(answer).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
      expect(JSON.stringify(answer)).not.toContain('Tue 5 Jan');
    }
    expect(t.posts()).toHaveLength(1);
  });

  it('when Jira cannot be asked, nothing is shown or changed (fails closed)', async () => {
    const t = setup();
    const { about, factsKey, row } = await hiddenWithDraft(t);
    t.hiddenFromLead.delete('DESK-1');
    const before = await row();
    t.jira.on('POST', /search\/jql$/, (call) => (call.actor === 'user' ? { status: 500 } : { status: 200, body: { issues: t.inJira.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true } }));
    expect(await t.call('getCustomerMessage', about)).toMatchObject({ ok: false });
    expect(await t.call('saveCustomerMessage', { ...about, text: 'Overwritten', factsKey })).toMatchObject({ ok: false });
    expect(await row()).toEqual(before);
  });
});

describe('the draft', () => {
  it("starts as the plain template, from that customer's facts only, and is current", async () => {
    const t = setup();
    const { decisionId, about } = await decided(t);
    const view = unwrap(await t.call('getCustomerMessage', about));
    expect(view.facts).toEqual({
      requestKey: 'DESK-1',
      promisedDate: '2027-01-05',
      finishBefore: '2027-01-04',
      finishAfter: '2027-01-05',
      workingDaysLater: 1,
      lateAfter: false,
      movedOn: '2027-01-04',
      reasonCategory: 'deal-deadline',
    });
    expect(view.draft).toEqual({ text: view.template, source: 'template', savedAt: null });
    expect(view.problems).toEqual([]);
    expect(view.current).toBe(true);
    expect(view.send).toEqual({ state: 'not-sent', sentAt: null, sentByName: null, sentText: null, problem: null });
    expect(view.rovoPrompt).toContain(decisionId);
    // Nothing the customer may not see is anywhere in what the panel or Rovo get.
    const all = JSON.stringify({ facts: view.facts, template: view.template, prompt: view.rovoPrompt });
    for (const secret of ['DESK-9', 'DESK-2', 'Acquisition', 'Initech', 'Ana', 'quarterly board']) expect(all).not.toContain(secret);
  });

  it("is not there for a request the decision didn't move, or a decision that doesn't exist", async () => {
    const t = setup();
    const { decisionId } = await decided(t);
    expect(await t.call('getCustomerMessage', { requestId: '1009', decisionId })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await t.call('getCustomerMessage', { requestId: '1001', decisionId: 'dec-nope' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('saves the lead\'s edit, and lists its problems without saying what was found', async () => {
    const t = setup();
    const { about } = await decided(t);
    const saved = unwrap(await t.call('saveCustomerMessage', { ...about, text: `${CLEAN} DESK-9 came first; Ana Ruiz is busy.` }));
    expect(saved.draft).toMatchObject({ source: 'lead', savedAt: expect.any(String) });
    expect(saved.problems).toHaveLength(2);
    expect(saved.problems.join(' ')).not.toMatch(/DESK-9|Ana/);
    const again = unwrap(await t.call('getCustomerMessage', about));
    expect(again.draft.text).toContain('DESK-9 came first');
    const fixed = unwrap(await t.call('saveCustomerMessage', { ...about, text: CLEAN }));
    expect(fixed.problems).toEqual([]);
  });

  it('refuses a draft over the limit', async () => {
    const t = setup();
    const { about } = await decided(t);
    expect(await t.call('saveCustomerMessage', { ...about, text: 'a'.repeat(2001) })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await t.call('saveCustomerMessage', { ...about, text: 42 })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });
});

describe('sending', () => {
  it('posts one public comment as the lead, with the reference line, and records who sent it', async () => {
    const t = setup();
    const { decisionId, about } = await decided(t);
    const view = unwrap(await t.call('sendCustomerMessage', { ...about, text: CLEAN }));
    const reference = referenceFor(decisionId, '1001');
    expect(t.posts()).toHaveLength(1);
    // Posted by the issue ID Jira confirmed, not by a key (coord's review).
    expect(t.posts()[0]).toMatchObject({ actor: 'user', path: '/rest/servicedeskapi/request/1001/comment', body: { public: true, body: `${CLEAN}\n\nReference: ${reference}` } });
    expect(view.send).toMatchObject({ state: 'sent', sentByName: 'Dana Lead', sentText: `${CLEAN}\n\nReference: ${reference}`, problem: null });
    expect(t.comments.get('DESK-1')).toHaveLength(1);
  });

  it('never posts twice: a second send, even with other words, returns the first', async () => {
    const t = setup();
    const { about } = await decided(t);
    unwrap(await t.call('sendCustomerMessage', { ...about, text: CLEAN }));
    const again = unwrap(await t.call('sendCustomerMessage', { ...about, text: `${CLEAN} Sorry again.` }));
    expect(again.send.state).toBe('sent');
    expect(t.posts()).toHaveLength(1);
    // And a sent message can't be edited any more.
    expect(await t.call('saveCustomerMessage', { ...about, text: 'New words' })).toMatchObject({ ok: false, error: { code: 'STALE', details: { kind: 'message-stale' } } });
  });

  it('refuses a draft with problems, listing them, and posts nothing', async () => {
    const t = setup();
    const { about } = await decided(t);
    const refused = await t.call('sendCustomerMessage', { ...about, text: `${CLEAN} It will be done on Fri 8 Jan.` });
    expect(refused).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', details: { kind: 'message-problems', problems: [expect.stringMatching(/date/)] } } });
    expect(t.posts()).toHaveLength(0);
  });

  it("refuses once a newer decision has moved the request, with the view as it is now; saving too", async () => {
    const t = setup();
    const { about } = await decided(t);
    await acceptAtTop(t, '1008', 'retry-2'); // DESK-8 at the top moves DESK-1 again
    const refused = await t.call('sendCustomerMessage', { ...about, text: CLEAN });
    expect(refused).toMatchObject({ ok: false, error: { code: 'STALE', details: { kind: 'message-stale', view: { current: false } } } });
    expect(await t.call('saveCustomerMessage', { ...about, text: CLEAN })).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect(unwrap(await t.call('getCustomerMessage', about)).current).toBe(false);
    expect(t.posts()).toHaveLength(0);
  });

  it('refuses when the lead can no longer see the request in Jira', async () => {
    const t = setup();
    const { about } = await decided(t);
    t.hiddenFromLead.add('DESK-1');
    expect(await t.call('sendCustomerMessage', { ...about, text: CLEAN })).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(t.posts()).toHaveLength(0);
  });

  it('a lost reply after Jira saved the comment: found by its reference, recorded as sent, never posted again', async () => {
    const t = setup();
    const { about } = await decided(t);
    t.nextPost.reply = { status: 500, body: { errorMessage: 'lost' } };
    t.nextPost.saved = true;
    const view = unwrap(await t.call('sendCustomerMessage', { ...about, text: CLEAN }));
    expect(view.send.state).toBe('sent');
    expect(t.comments.get('DESK-1')).toHaveLength(1);
    unwrap(await t.call('sendCustomerMessage', { ...about, text: CLEAN }));
    expect(t.posts()).toHaveLength(1);
  });

  it('a failed post that Jira did not keep is recorded as failed with plain words; trying again posts once', async () => {
    const t = setup();
    const { about } = await decided(t);
    t.nextPost.reply = { status: 403, body: { errorMessage: 'no' } };
    t.nextPost.saved = false;
    expect(await t.call('sendCustomerMessage', { ...about, text: CLEAN })).toMatchObject({ ok: false, error: { code: 'FAILED' } });
    const failed = unwrap(await t.call('getCustomerMessage', about));
    expect(failed.send).toMatchObject({ state: 'failed', problem: expect.stringMatching(/didn't allow/) });
    const sent = unwrap(await t.call('sendCustomerMessage', { ...about, text: CLEAN }));
    expect(sent.send.state).toBe('sent');
    expect(t.comments.get('DESK-1')).toHaveLength(1);
  });

  it('a send cut off after it posted: the next send finds the comment and posts nothing', async () => {
    const t = setup();
    const { decisionId, about } = await decided(t);
    const reference = referenceFor(decisionId, '1001');
    // The comment exists and the row says "sending", from a run that stopped before it recorded the send.
    t.comments.set('DESK-1', [{ id: 'c1', body: `${CLEAN}\n\nReference: ${reference}`, public: true, author: 'lead-1' }]);
    unwrap(await t.call('saveCustomerMessage', { ...about, text: CLEAN }));
    await t.db.customer_messages.update({ decision_id: decisionId, issue_id: '1001' }, { send_state: 'sending', send_attempts: 1, send_marker: reference, updated_at: '2027-01-04T08:00:00.000Z' });
    const view = unwrap(await t.call('sendCustomerMessage', { ...about, text: CLEAN }));
    expect(view.send.state).toBe('sent');
    expect(t.posts()).toHaveLength(0);
  });

  it('a send still in progress elsewhere is left alone for a moment, not posted beside', async () => {
    const t = setup();
    const { decisionId, about } = await decided(t);
    unwrap(await t.call('saveCustomerMessage', { ...about, text: CLEAN }));
    const justNow = new Date(t.clock.now - SENDING_HOLD_MS / 2).toISOString();
    await t.db.customer_messages.update({ decision_id: decisionId, issue_id: '1001' }, { send_state: 'sending', send_attempts: 1, updated_at: justNow });
    const view = unwrap(await t.call('sendCustomerMessage', { ...about, text: CLEAN }));
    expect(view.send.state).toBe('sending');
    expect(t.posts()).toHaveLength(0);
  });

  it("the customer quoting the reference in their own reply doesn't count as sent", async () => {
    const t = setup();
    const { decisionId, about } = await decided(t);
    const reference = referenceFor(decisionId, '1001');
    t.comments.set('DESK-1', [{ id: 'c1', body: `About Reference: ${reference}?`, public: true, author: 'customer-1' }]);
    unwrap(await t.call('saveCustomerMessage', { ...about, text: CLEAN }));
    await t.db.customer_messages.update({ decision_id: decisionId, issue_id: '1001' }, { send_state: 'failed', send_attempts: 1, send_marker: reference });
    unwrap(await t.call('sendCustomerMessage', { ...about, text: CLEAN }));
    expect(t.posts()).toHaveLength(1);
  });

  it('two sends at once post one comment', async () => {
    const t = setup();
    const { about } = await decided(t);
    const [first, second] = await Promise.all([t.call('sendCustomerMessage', { ...about, text: CLEAN }), t.call('sendCustomerMessage', { ...about, text: CLEAN })]);
    expect(first.ok && second.ok).toBe(true);
    expect(t.posts()).toHaveLength(1);
    expect(unwrap(await t.call('getCustomerMessage', about)).send.state).toBe('sent');
  });
});

describe("coord's review follow-up: sending", () => {
  it("refuses when Jira's request for that key is another issue, and posts nothing", async () => {
    const t = setup();
    const { about } = await decided(t);
    t.misreported.set('DESK-1', '1002');
    expect(await t.call('sendCustomerMessage', { ...about, text: CLEAN })).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(t.posts()).toHaveLength(0);
  });

  it('a send taken over while it was posting never overwrites the newer attempt', async () => {
    const t = setup();
    const { decisionId, about } = await decided(t);
    // While our post is in Jira, another send takes the row over (attempt 5).
    t.during.post = async () => {
      t.during.post = null;
      await t.db.customer_messages.update({ decision_id: decisionId, issue_id: '1001' }, { send_state: 'sending', send_attempts: 5 });
    };
    const view = unwrap(await t.call('sendCustomerMessage', { ...about, text: CLEAN }));
    expect(view.send.state).toBe('sending');
    expect(t.db.dump('customer_messages')[0]).toMatchObject({ send_state: 'sending', send_attempts: 5, comment_id: null });
  });

  it('a failure while taken over is not written over the newer attempt either', async () => {
    const t = setup();
    const { decisionId, about } = await decided(t);
    t.nextPost.reply = { status: 403 };
    t.nextPost.saved = false;
    t.during.post = async () => {
      t.during.post = null;
      await t.db.customer_messages.update({ decision_id: decisionId, issue_id: '1001' }, { send_state: 'sending', send_attempts: 5 });
    };
    await t.call('sendCustomerMessage', { ...about, text: CLEAN });
    expect(t.db.dump('customer_messages')[0]).toMatchObject({ send_state: 'sending', send_attempts: 5, problem: null });
  });
});

describe("coord's second follow-up: a lead's draft replaced by Rovo can be put back later", () => {
  it('keeps the lead\'s text when Rovo replaces it, offers it back after the panel is reopened, and stops once the lead saves again', async () => {
    const t = setup();
    const { about } = await decided(t);
    unwrap(await t.call('saveCustomerMessage', { ...about, text: CLEAN }));
    expect(unwrap(await t.call('getCustomerMessage', about)).replacedLeadDraft).toBeNull();
    const rovo = 'Rovo wrote this for DESK-1: now Tue 5 Jan.';
    const saved = await saveDraft(t.deps, { ...about, text: rovo, source: 'rovo', by: 'lead-1' });
    if (!saved.ok) throw new Error(saved.error.message);
    // The panel is closed and opened again: the lead's words are still offered back.
    const reopened = unwrap(await t.call('getCustomerMessage', about));
    expect(reopened.draft).toMatchObject({ text: rovo, source: 'rovo' });
    expect(reopened.replacedLeadDraft).toMatchObject({ text: CLEAN });
    expect(t.db.dump('customer_message_drafts')).toHaveLength(1);
    // Putting it back is an ordinary save by the lead.
    const back = unwrap(await t.call('saveCustomerMessage', { ...about, text: CLEAN }));
    expect(back.draft).toMatchObject({ text: CLEAN, source: 'lead' });
    expect(back.replacedLeadDraft).toBeNull();
  });

  it('keeps nothing when Rovo replaces the plain draft or its own', async () => {
    const t = setup();
    const { about } = await decided(t);
    await saveDraft(t.deps, { ...about, text: 'First Rovo draft for DESK-1.', source: 'rovo', by: 'lead-1' });
    await saveDraft(t.deps, { ...about, text: 'Second Rovo draft for DESK-1.', source: 'rovo', by: 'lead-1' });
    expect(t.db.dump('customer_message_drafts')).toHaveLength(0);
    expect(unwrap(await t.call('getCustomerMessage', about)).replacedLeadDraft).toBeNull();
  });
});


describe('final review R-D, #6: the message is checked against the plan as it is just before it goes', () => {
  const deskIdOf = (t: Setup) => String(t.db.dump('desks')[0].desk_id);

  it("(Astra's second experiment) a holiday added after the draft: the old text is never posted, and a new draft must be reviewed", async () => {
    const t = setup();
    const { about } = await decided(t);
    const before = unwrap(await t.call('getCustomerMessage', about));
    expect(before.facts).toMatchObject({ finishAfter: '2027-01-05', promisedDate: '2027-01-05', lateAfter: false });
    expect(before.template).toContain('still expect to meet that date');
    // Tuesday becomes a holiday before the lead sends: DESK-1 now finishes Wednesday, after its promise.
    unwrap(await t.call('editDesk', { deskId: deskIdOf(t), edits: [{ kind: 'add-holiday', date: '2027-01-05', name: 'Closed' }] }));
    const sent = await t.call('sendCustomerMessage', { ...about, text: before.template, factsKey: before.factsKey });
    expect(sent).toMatchObject({ ok: false, error: { code: 'STALE', details: { kind: 'message-stale' } } });
    expect(t.posts()).toHaveLength(0);
    // Without the key the screen saw, the old text is refused too.
    expect(await t.call('sendCustomerMessage', { ...about, text: before.template })).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect(t.posts()).toHaveLength(0);
    // The new draft has today's facts, says the plan changed, and can be sent once reviewed.
    const now = unwrap(await t.call('getCustomerMessage', about));
    expect(now.facts).toMatchObject({ finishAfter: '2027-01-06', promisedDate: '2027-01-05', lateAfter: true });
    expect(now.changedSince).toEqual(expect.any(String));
    expect(now.draft.text).toBe(now.template);
    expect(now.template).not.toContain('still expect to meet that date');
    expect(now.factsKey).not.toBe(before.factsKey);
    const ok = unwrap(await t.call('sendCustomerMessage', { ...about, text: now.template, factsKey: now.factsKey }));
    expect(ok.send.state).toBe('sent');
    expect(t.posts()).toHaveLength(1);
    expect(JSON.stringify(t.posts()[0].body)).not.toContain('still expect to meet');
  });

  it('a request whose date is no longer certain gets no confident date', async () => {
    const t = setup();
    const { about } = await decided(t);
    const before = unwrap(await t.call('getCustomerMessage', about));
    // DESK-9, ahead of DESK-1, loses its size: DESK-1's date can no longer be vouched for.
    unwrap(await t.call('editDesk', { deskId: deskIdOf(t), edits: [{ kind: 'set-steps', request: '1009', steps: [{ team: String(t.db.dump('teams')[0].team_id), days: null, reviewer: null }] }] }));
    expect(await t.call('sendCustomerMessage', { ...about, text: before.template, factsKey: before.factsKey })).toMatchObject({ ok: false, error: { code: 'STALE' } });
    const now = unwrap(await t.call('getCustomerMessage', about));
    expect(now.facts.finishAfter).toBeNull();
    expect(t.posts()).toHaveLength(0);
  });
});

describe('final review R-D, frozen clock: a sample desk speaks from its own pinned day', () => {
  it("says the plan changed on the sample's day, not the day it was really approved, and says it is a sample", async () => {
    const t = setup();
    await desk(t);
    const deskId = String(t.db.dump('desks')[0].desk_id);
    await t.db.desks.update({ desk_id: deskId }, { clock_mode: 'frozen', frozen_today: '2027-01-04', is_sample: true });
    // A judge visiting on Sunday 24 January.
    t.clock.now = Date.parse('2027-01-24T09:00:00.000Z');
    const decision = await acceptAtTop(t, '1009', 'retry-1');
    expect(decision.approvedAt.slice(0, 10)).toBe('2027-01-24');
    const view = unwrap(await t.call('getCustomerMessage', { requestId: '1001', decisionId: decision.decisionId }));
    expect(view.facts.movedOn).toBe('2027-01-04');
    expect(view.sample).toBe(true);
    expect(view.template).toMatch(/sample/i);
    expect(view.template).not.toContain('24 Jan');
    expect(view.problems).toEqual([]);
  });
});

describe('final review R-D follow-up: no route posts text written for an older plan', () => {
  const deskIdOf = (t: Setup) => String(t.db.dump('desks')[0].desk_id);
  const holiday = (t: Setup, date: string) => t.call('editDesk', { deskId: deskIdOf(t), edits: [{ kind: 'add-holiday', date, name: 'Closed' }] });

  it("(reviewer's case) the old text saved after the plan changed is refused, kept for the lead, and never posted", async () => {
    const t = setup();
    const { about } = await decided(t);
    const before = unwrap(await t.call('getCustomerMessage', about));
    unwrap(await holiday(t, '2027-01-05'));
    t.clock.now += 60_000;
    // The panel saves what it showed, edited, with the key of the facts it showed: refused, with today's draft.
    const mine = `${before.template}\nCall us any time.`;
    const saved = await t.call('saveCustomerMessage', { ...about, text: mine, factsKey: before.factsKey });
    expect(saved).toMatchObject({ ok: false, error: { code: 'STALE', details: { kind: 'message-stale' } } });
    if (saved.ok) return;
    const view = (saved.error as unknown as { details: { view: Awaited<ReturnType<typeof getView>> } }).details.view;
    expect(view.draft.text).toBe(view.template);
    expect(view.template).not.toContain('still expect to meet');
    // The lead's words are kept and offered back, with the reason.
    expect(view.replacedLeadDraft).toMatchObject({ text: mine, why: 'plan-changed' });
    // Without a key it is refused too.
    expect(await t.call('saveCustomerMessage', { ...about, text: before.template })).toMatchObject({ ok: false, error: { code: 'STALE' } });
    // Even sent with today's key, the old words are caught: they promise a date that no longer holds.
    const sent = await t.call('sendCustomerMessage', { ...about, text: before.template, factsKey: view.factsKey });
    expect(sent).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', details: { kind: 'message-problems' } } });
    expect(t.posts()).toHaveLength(0);
  });

  it('a draft Rovo saves after the plan changed, from the old facts, is caught before it can go', async () => {
    const t = setup();
    const { about } = await decided(t);
    const before = unwrap(await t.call('getCustomerMessage', about));
    unwrap(await holiday(t, '2027-01-05'));
    const saved = await saveDraft(t.deps, { ...about, text: before.template, source: 'rovo', by: 'lead-1' });
    if (!saved.ok) throw new Error(saved.error.message);
    expect(saved.data.problems.length).toBeGreaterThan(0);
    expect(await t.call('sendCustomerMessage', { ...about, text: saved.data.draft.text, factsKey: saved.data.factsKey })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(t.posts()).toHaveLength(0);
  });

  it("a draft saved for today's facts stays through a change that doesn't touch them", async () => {
    const t = setup();
    const { about } = await decided(t);
    unwrap(await holiday(t, '2027-01-05'));
    const now = unwrap(await t.call('getCustomerMessage', about));
    const mine = `${now.template}\nCall us any time.`;
    unwrap(await t.call('saveCustomerMessage', { ...about, text: mine, factsKey: now.factsKey }));
    // An unrelated change: a holiday in March moves nothing for DESK-1.
    t.clock.now += 60_000;
    unwrap(await holiday(t, '2027-03-01'));
    const later = unwrap(await t.call('getCustomerMessage', about));
    expect(later.draft).toMatchObject({ text: mine, source: 'lead' });
    expect(later.factsKey).toBe(now.factsKey);
  });

  it("a lead's draft written for the old facts is set aside with a reason and can be put back, never lost", async () => {
    const t = setup();
    const { about } = await decided(t);
    const first = unwrap(await t.call('getCustomerMessage', about));
    const mine = `${first.template}\nCall us any time.`;
    unwrap(await t.call('saveCustomerMessage', { ...about, text: mine, factsKey: first.factsKey }));
    unwrap(await holiday(t, '2027-01-05'));
    const now = unwrap(await t.call('getCustomerMessage', about));
    expect(now.draft.text).toBe(now.template);
    expect(now.replacedLeadDraft).toMatchObject({ text: mine, why: 'plan-changed' });
    // Saving something else keeps the old words on record.
    unwrap(await t.call('saveCustomerMessage', { ...about, text: `${now.template}\nThanks.`, factsKey: now.factsKey }));
    expect(t.db.dump('customer_message_drafts').map((row) => row.draft_text)).toContain(mine);
  });

  it('a second decision that moved the request again gives that reason, not "no longer in the queue"', async () => {
    const t = setup();
    const { about } = await decided(t);
    const before = unwrap(await t.call('getCustomerMessage', about));
    await acceptAtTop(t, '1008', 'retry-2');
    const sent = await t.call('sendCustomerMessage', { ...about, text: before.template, factsKey: before.factsKey });
    expect(sent).toMatchObject({ ok: false, error: { code: 'STALE', message: expect.stringMatching(/newer decision/) } });
    const view = unwrap(await t.call('getCustomerMessage', about));
    expect(view.current).toBe(false);
    expect(view.changedSince ?? null).toBeNull();
    expect(view.whyNotCurrent).toMatch(/newer decision/);
    expect(t.posts()).toHaveLength(0);
  });

  it('a due date changed in Jira since the last sync is read just before sending', async () => {
    const t = setup();
    const { about } = await decided(t);
    const before = unwrap(await t.call('getCustomerMessage', about));
    // DESK-1's due date moves to Mon 4 in Jira; the desk hasn't synced. DESK-1 now finishes after it.
    (t.inJira.find((issue) => issue.id === '1001') as Issue).duedate = '2027-01-04';
    const sent = await t.call('sendCustomerMessage', { ...about, text: before.template, factsKey: before.factsKey });
    expect(sent).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect(t.posts()).toHaveLength(0);
    if (sent.ok) return;
    const view = (sent.error as unknown as { details: { view: Awaited<ReturnType<typeof getView>> } }).details.view;
    expect(view.facts).toMatchObject({ promisedDate: '2027-01-04', lateAfter: true });
    // Read and sent with today's facts: it goes.
    const ok = unwrap(await t.call('sendCustomerMessage', { ...about, text: view.template, factsKey: view.factsKey }));
    expect(ok.send.state).toBe('sent');
  });

  it('a request resolved in Jira since the last sync gets nothing about a new date', async () => {
    const t = setup();
    const { about } = await decided(t);
    const before = unwrap(await t.call('getCustomerMessage', about));
    t.resolvedInJira.add('1001');
    const sent = await t.call('sendCustomerMessage', { ...about, text: before.template, factsKey: before.factsKey });
    expect(sent).toMatchObject({ ok: false, error: { code: 'STALE', message: expect.stringMatching(/no longer has a place/) } });
    expect(t.posts()).toHaveLength(0);
  });

  it("a sample message edited to drop the notice gets it back at Send, on the posted comment (Astra's second review, 5.3)", async () => {
    const t = setup();
    await desk(t);
    await t.db.desks.update({ desk_id: deskIdOf(t) }, { clock_mode: 'frozen', frozen_today: '2027-01-04', is_sample: true });
    const decision = await acceptAtTop(t, '1009', 'retry-1');
    const about = { requestId: '1001', decisionId: decision.decisionId };
    const view = unwrap(await t.call('getCustomerMessage', about));
    const withoutNotice = view.template.split('\n\n').slice(1).join('\n\n');
    expect(withoutNotice).not.toMatch(/sample message/);
    const sent = unwrap(await t.call('sendCustomerMessage', { ...about, text: withoutNotice, factsKey: view.factsKey }));
    expect(sent.send.state).toBe('sent');
    expect(t.posts()).toHaveLength(1);
    expect(JSON.stringify(t.posts()[0])).toContain('This is a sample message from the Honest Queue practice desk.');
  });

  it("a sample message that is only the sample notice is not a customer update: Send refuses it (Astra's third review, 8.3)", async () => {
    const t = setup();
    await desk(t);
    await t.db.desks.update({ desk_id: deskIdOf(t) }, { clock_mode: 'frozen', frozen_today: '2027-01-04', is_sample: true });
    const decision = await acceptAtTop(t, '1009', 'retry-1');
    const about = { requestId: '1001', decisionId: decision.decisionId };
    const view = unwrap(await t.call('getCustomerMessage', about));
    const noticeOnly = view.template.split('\n\n')[0];
    expect(noticeOnly).toMatch(/sample message/);
    for (const text of ['', '   ', noticeOnly, `${noticeOnly}\n\n  `]) {
      const sent = await t.call('sendCustomerMessage', { ...about, text, factsKey: view.factsKey });
      expect(sent, JSON.stringify(text)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect(t.posts()).toHaveLength(0);
  });

  it("a Rovo draft on a sample desk starts with the sample notice", async () => {
    const t = setup();
    await desk(t);
    await t.db.desks.update({ desk_id: deskIdOf(t) }, { clock_mode: 'frozen', frozen_today: '2027-01-04', is_sample: true });
    const decision = await acceptAtTop(t, '1009', 'retry-1');
    const about = { requestId: '1001', decisionId: decision.decisionId };
    const saved = await saveDraft(t.deps, { ...about, text: 'Hello, DESK-1 is now expected to finish on Tue 5 Jan.', source: 'rovo', by: 'lead-1' });
    if (!saved.ok) throw new Error(saved.error.message);
    expect(saved.data.draft.text).toMatch(/^This is a sample message/);
    expect(saved.data.draft.text).toContain('DESK-1 is now expected to finish on Tue 5 Jan.');
    expect(saved.data.problems).toEqual([]);
  });
});

async function getView(t: Setup, about: { requestId: string; decisionId: string }) {
  return unwrap(await t.call('getCustomerMessage', about));
}

describe('a message sent on a later day works its facts out on that day (second final review, 5.1 #6)', () => {
  it('the rush was resolved overnight: DESK-2 still finishes Wed 6 Jan, so the message the lead read goes', async () => {
    const t = setup();
    await decided(t);
    const decisionId = (await t.db.decisions.find({ rush_issue_id: '1009' }))[0].decision_id;
    const about = { requestId: '1002', decisionId };
    // Tuesday: DESK-9 was worked on Monday and is now resolved in Jira, not yet read onto the desk.
    t.clock.now = Date.parse('2027-01-05T09:00:00.000Z');
    const view = unwrap(await t.call('getCustomerMessage', about));
    expect(view.facts).toMatchObject({ finishAfter: '2027-01-06' });
    t.resolvedInJira.add('1009');
    const sent = await t.call('sendCustomerMessage', { ...about, text: view.template, factsKey: view.factsKey });
    expect(sent).toMatchObject({ ok: true, data: { send: { state: 'sent' } } });
    expect(t.posts()).toHaveLength(1);
  });
});

describe("Astra's third review, 3.3: a draft with problems, and earlier words, belong to the lead who wrote them", () => {
  const OTHER: Caller = { accountId: 'lead-2', accountType: 'licensed', extension: { project: { id: SPACE } } };
  const LEAKY = `${CLEAN} DESK-9 came first: RUSH: Acquisition NDA.`;

  it("another lead opening the message gets the plain template, never the first lead's draft that names another request", async () => {
    const t = setup();
    const { about } = await decided(t);
    unwrap(await t.call('saveCustomerMessage', { ...about, text: LEAKY }));
    const theirs = unwrap(await t.call('getCustomerMessage', about, OTHER));
    expect(theirs.draft.source).toBe('template');
    expect(theirs.draft.text).toBe(theirs.template);
    expect(theirs.problems).toEqual([]);
    expect(JSON.stringify(theirs)).not.toMatch(/DESK-9|Acquisition/);
    // The author still sees their own words, with what is wrong with them.
    const mine = unwrap(await t.call('getCustomerMessage', about));
    expect(mine.draft.text).toBe(LEAKY);
    expect(mine.problems.length).toBeGreaterThan(0);
  });

  it("a draft with no problems is shared: the other lead sees it", async () => {
    const t = setup();
    const { about } = await decided(t);
    unwrap(await t.call('saveCustomerMessage', { ...about, text: CLEAN }));
    expect(unwrap(await t.call('getCustomerMessage', about, OTHER)).draft).toMatchObject({ text: CLEAN, source: 'lead' });
  });

  it("a lead's earlier words replaced by Rovo are offered back only to that lead", async () => {
    const t = setup();
    const { about } = await decided(t);
    unwrap(await t.call('saveCustomerMessage', { ...about, text: LEAKY }));
    const saved = await saveDraft(t.deps, { ...about, text: 'Rovo wrote this for DESK-1: now Tue 5 Jan.', source: 'rovo', by: 'lead-2' });
    if (!saved.ok) throw new Error(saved.error.message);
    const theirs = unwrap(await t.call('getCustomerMessage', about, OTHER));
    expect(theirs.replacedLeadDraft).toBeNull();
    expect(JSON.stringify(theirs)).not.toMatch(/DESK-9|Acquisition/);
    expect(unwrap(await t.call('getCustomerMessage', about)).replacedLeadDraft).toMatchObject({ text: LEAKY });
  });

  it("the answer to another lead's save or send carries none of the first lead's words either", async () => {
    const t = setup();
    const { about } = await decided(t);
    unwrap(await t.call('saveCustomerMessage', { ...about, text: LEAKY }));
    const view = unwrap(await t.call('getCustomerMessage', about, OTHER));
    const saved = unwrap(await t.call('saveCustomerMessage', { ...about, text: CLEAN, factsKey: view.factsKey }, OTHER));
    expect(saved.replacedLeadDraft).toBeNull();
    expect(JSON.stringify(saved)).not.toMatch(/DESK-9|Acquisition/);
  });
});

describe("Astra's third review, 3.6: a consequential action reads the requests it depends on as Jira holds them now", () => {
  /**
   * Jira's search lags behind a write: until the index catches up, a search returns `id`'s old due
   * date, unless it names `id` in `reconcileIssues` (Atlassian, "Search and reconcile").
   */
  function lagging(t: Setup, id: string, oldDue: string | null) {
    t.jira.on('POST', /search\/jql$/, (call) => {
      const body = call.body as { jql?: string; reconcileIssues?: number[] };
      const jql = String(body.jql);
      const reconciled = (body.reconcileIssues ?? []).includes(Number(id));
      return {
        status: 200,
        body: {
          issues: t.inJira
            .filter((issue) => (jql.startsWith('id in') ? jql.includes(`"${issue.id}"`) && !(call.actor === 'user' && t.hiddenFromLead.has(issue.key)) : !t.resolvedInJira.has(issue.id)))
            .map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.id === id && !reconciled ? oldDue : issue.duedate, project: { id: SPACE } } })),
          isLast: true,
        },
      };
    });
  }

  it('Send: a due date changed a moment ago, not yet in search, still stops the old message', async () => {
    const t = setup();
    const { about } = await decided(t);
    const before = unwrap(await t.call('getCustomerMessage', about));
    (t.inJira.find((issue) => issue.id === '1001') as Issue).duedate = '2027-01-04';
    lagging(t, '1001', '2027-01-05');
    const sent = await t.call('sendCustomerMessage', { ...about, text: before.template, factsKey: before.factsKey });
    expect(sent).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect(t.posts()).toHaveLength(0);
  });

  it('Accept: a moved request’s due date changed a moment ago, not yet in search, makes the comparison stale', async () => {
    const t = setup();
    await desk(t);
    const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: '1009', placements: [{ kind: 'top' }] }));
    (t.inJira.find((issue) => issue.id === '1001') as Issue).duedate = '2027-01-04';
    lagging(t, '1001', '2027-01-05');
    const accepted = await t.call('acceptOffer', { previewId: preview.previewId, offerId: preview.offers[0].offerId, position: 0, reason: REASON, reasonCategory: 'deal-deadline', retryId: 'r-lag' });
    expect(accepted).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect(await t.db.decisions.find({ rush_issue_id: '1009' })).toHaveLength(0);
  });
});

describe("Astra's third review, 8.3 and rank 7: a retry never posts when the app couldn't read every comment", () => {
  it('a retry after a lost reply, on a request with more comments than the app reads, posts nothing and says why', async () => {
    const t = setup();
    const { about } = await decided(t);
    t.nextPost.reply = { status: 500, body: { errorMessage: 'lost' } };
    t.nextPost.saved = false;
    expect(await t.call('sendCustomerMessage', { ...about, text: CLEAN })).toMatchObject({ ok: false, error: { code: 'FAILED' } });
    // The conversation grows past what the app reads (20 pages of 100).
    t.comments.set('DESK-1', Array.from({ length: 2100 }, (_, index) => ({ id: `x${index}`, body: `Customer reply ${index}`, public: true, author: 'cust-1' })));
    const again = await t.call('sendCustomerMessage', { ...about, text: CLEAN });
    expect(again).toMatchObject({ ok: false, error: { code: 'FAILED', message: expect.stringMatching(/couldn't check every comment/i) } });
    expect(t.posts()).toHaveLength(1);
  });

  it('a first send on a long conversation still goes: nothing can have been posted before the first try', async () => {
    const t = setup();
    const { about } = await decided(t);
    t.comments.set('DESK-1', Array.from({ length: 2100 }, (_, index) => ({ id: `x${index}`, body: `Customer reply ${index}`, public: true, author: 'cust-1' })));
    expect(unwrap(await t.call('sendCustomerMessage', { ...about, text: CLEAN })).send.state).toBe('sent');
    expect(t.posts()).toHaveLength(1);
  });

  it('a send found already posted records the words Jira holds, not the words of the retry', async () => {
    const t = setup();
    const { decisionId, about } = await decided(t);
    const reference = referenceFor(decisionId, '1001');
    const posted = `${CLEAN}\n\nReference: ${reference}`;
    t.comments.set('DESK-1', [{ id: 'c1', body: posted, public: true, author: 'lead-1' }]);
    unwrap(await t.call('saveCustomerMessage', { ...about, text: CLEAN }));
    await t.db.customer_messages.update({ decision_id: decisionId, issue_id: '1001' }, { send_state: 'sending', send_attempts: 1, updated_at: '2027-01-04T08:00:00.000Z' });
    const view = unwrap(await t.call('sendCustomerMessage', { ...about, text: `${CLEAN} One more line.` }));
    expect(view.send.state).toBe('sent');
    expect(view.send.sentText).toBe(posted);
    expect(t.posts()).toHaveLength(0);
  });
});
