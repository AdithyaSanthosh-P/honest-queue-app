/**
 * The Rovo tools (plan T-401) over the real services, the in-memory store and a fake Jira.
 * Verify: `npm test -- actions`.
 */
import { describe, expect, it } from 'vitest';
import { CUSTOMER_DRAFT_NEXT_STEP, isToolError, PROPOSAL_NEXT_STEP, type ActionKey, type ActionReply, type Caller, type ResolverName, type ResultOf } from '../../shared';
import type { ComparePreview } from '../../shared/offers';
import { createActions, gatedTool, TOOL_SETTING_UP_WORDS, whyThisPlace, type ActionContext } from '../../src/handlers/actions';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { deskService } from '../../src/services/desk/service';
import { messagesService } from '../../src/services/messages/service';
import { offersService } from '../../src/services/offers/service';
import { createFakeJira } from '../mocks/fake-jira';
import { createMemoryTables } from '../mocks/memory-tables';

const SPACE = '10000';
const LEAD = 'lead-1';
const AGENT = 'agent-2'; // an agent in the space, not a lead
const OUTSIDER = 'outsider-3';
const LEAD_CALLER: Caller = { accountId: LEAD, accountType: 'licensed', extension: { project: { id: SPACE } } };

interface Issue {
  id: string;
  key: string;
  summary: string;
  duedate: string | null;
}

function setup(limits?: { rows?: number; moved?: number; days?: number }) {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const inJira: Issue[] = [];
  const descriptions = new Map<string, string>();
  /** Comments by issue ID; `restricted` ones carry a role visibility, as Jira sends them. */
  const comments = new Map<string, Array<{ id: string; body: string; restricted?: boolean }>>();
  /** Issues each account cannot open (issue security). */
  const secured = new Map<string, Set<string>>();
  const broken = { permissions: false };
  const permissionBodies: unknown[] = [];
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, () => ({
    status: 200,
    body: { issues: inJira.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true },
  }));
  jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: LEAD, displayName: 'Dana Lead' } });
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [] } });
  // As the app: what each account may do in the space (T-004).
  jira.on('POST', /permissions\/check$/, (call) => {
    permissionBodies.push(call.body);
    if (broken.permissions) return { status: 500, body: { errorMessages: ['down'] } };
    const body = call.body as { accountId: string; projectPermissions: Array<{ permissions: string[]; projects: number[]; issues?: number[] }> };
    const held: Record<string, string[]> = { [LEAD]: ['BROWSE_PROJECTS', 'SERVICEDESK_AGENT', 'ADMINISTER_PROJECTS'], [AGENT]: ['BROWSE_PROJECTS', 'SERVICEDESK_AGENT'], [OUTSIDER]: [] };
    const asked = body.projectPermissions[0];
    return {
      status: 200,
      body: {
        globalPermissions: [],
        projectPermissions: asked.permissions
          .filter((name) => (held[body.accountId] ?? []).includes(name))
          .map((permission) => ({ permission, projects: asked.projects, issues: (asked.issues ?? []).filter((id) => !(secured.get(body.accountId)?.has(String(id)) ?? false)) })),
      },
    };
  });
  jira.on('GET', /\/rest\/api\/3\/issue\/\d+\?fields=/, (call) => {
    const issue = inJira.find((candidate) => call.path.includes(`/issue/${candidate.id}?`));
    return issue ? { status: 200, body: { id: issue.id, key: issue.key, fields: { summary: issue.summary, description: descriptions.get(issue.id) ?? '' } } } : { status: 404 };
  });
  jira.on('GET', /\/rest\/api\/3\/issue\/\d+\/comment\?/, (call) => {
    const id = /issue\/(\d+)\/comment/.exec(call.path)?.[1] ?? '';
    const list = [...(comments.get(id) ?? [])].reverse();
    return {
      status: 200,
      body: { comments: list.map((comment) => ({ id: comment.id, author: { displayName: 'Maya' }, created: '2027-01-04T08:00:00.000Z', body: comment.body, ...(comment.restricted ? { visibility: { type: 'role', value: 'Legal only' } } : {}) })) },
    };
  });
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => false };
  let clock = Date.parse('2027-01-04T09:00:00.000Z');
  let ids = 0;
  const deps = { tables: db, jira: jiraClient(jira, { sleep: async () => undefined }), now: () => new Date((clock += 1000)).toISOString(), newId: (prefix: string) => `${prefix}-${(ids += 1)}` };
  const services = { ...deskService({ ...deps, rights }), ...offersService(deps), ...messagesService(deps) };
  const call = async <K extends ResolverName>(name: K, request: unknown, caller: Caller = LEAD_CALLER): Promise<ResultOf<K>> => {
    const service = services[name] as ((request: unknown, caller: Caller) => Promise<ResultOf<K>>) | undefined;
    if (!service) throw new Error(`no service ${name}`);
    return service(request, caller);
  };
  const actions = createActions(deps, limits);
  /** As the platform calls a tool: the inputs plus Rovo's own keys, and the caller in `principal`. */
  const tool = <K extends ActionKey>(key: K, inputs: Record<string, unknown>, accountId: string | null = LEAD): Promise<ActionReply<K>> => {
    const context: ActionContext = { principal: accountId === null ? undefined : { accountId }, installContext: 'ari:cloud:jira::site/1' };
    return actions[key]({ ...inputs, context: { jira: {} }, orgId: 'org-1' } as never, context) as Promise<ActionReply<K>>;
  };
  return { db, jira, inJira, descriptions, comments, secured, broken, permissionBodies, call, tool, deps };
}

type Setup = ReturnType<typeof setup>;

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

const data = <T>(reply: T) => {
  if (isToolError(reply)) throw new Error(`${reply.error.code}: ${reply.error.message}`);
  return reply as Exclude<T, { error: unknown }>;
};

/** Ana's desk: DESK-1 and DESK-2 placed (one Legal day each), the rush DESK-9 waiting. */
async function desk(t: Setup, globexDue = '2027-01-05') {
  t.inJira.push({ id: '1001', key: 'DESK-1', summary: 'Globex DPA', duedate: globexDue });
  t.inJira.push({ id: '1002', key: 'DESK-2', summary: 'Initech SOW', duedate: '2027-01-06' });
  t.inJira.push({ id: '1009', key: 'DESK-9', summary: 'RUSH: Acquisition NDA', duedate: '2027-01-05' });
  const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
  unwrap(await t.call('syncDesk', { deskId }));
  const made = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }, { kind: 'add-reviewer', team: 'team-2', displayName: 'Ana', accountId: null }] }));
  const [team] = made.createdIds as string[];
  unwrap(await t.call('editDesk', { deskId, edits: ['1001', '1002', '1009'].map((id) => ({ kind: 'set-steps', request: id, steps: [{ team, days: 1, reviewer: null }] })) }));
  for (const id of ['1001', '1002']) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
  return { deskId, team };
}

describe('promise-stats (wave 2, D for Rovo and MCP)', () => {
  it("a new desk: not enough history yet, the weekly numbers, what's at risk, and each reviewer's next four weeks", async () => {
    const t = setup();
    await desk(t);
    const reply = data(await t.tool('promise-stats', { spaceKey: 'desk' }));
    expect(reply.spaceKey).toBe('DESK');
    expect(reply.record).toEqual({ state: 'not-enough-history', resolved: 0, needed: 5 });
    expect(reply.sampleHistory).toBe(false);
    expect(reply.trend).toHaveLength(12);
    expect(reply.trend.every((week) => week.percentKept === null && week.resolved === 0)).toBe(true);
    // DESK-9 has its steps but no place yet.
    expect(reply.atRisk.map((risk) => [risk.key, risk.reason])).toEqual([['DESK-9', 'No place']]);
    expect(reply.atRisk[0]).toMatchObject({ title: 'RUSH: Acquisition NDA', promisedDate: '2027-01-05' });
    expect(reply.load).toEqual([
      {
        reviewer: 'Ana (Legal reviewer)',
        weeks: [
          { from: '2027-01-04', label: 'This week', booked: 2, available: 5 },
          { from: '2027-01-11', label: 'From 11 Jan', booked: 0, available: 5 },
          { from: '2027-01-18', label: 'From 18 Jan', booked: 0, available: 5 },
          { from: '2027-01-25', label: 'From 25 Jan', booked: 0, available: 5 },
        ],
      },
    ]);
    expect(reply.busiest).toEqual({ reviewer: 'Ana (Legal reviewer)', booked: 2, available: 20 });
    expect(reply.summary).toBe(
      'Not enough history yet: 0 of the 5 resolved requests needed for a share kept. 1 request at risk now. Busiest over the next four weeks: Ana (Legal reviewer), 2 of 20 working days booked.',
    );
  });

  it('with five resolved requests in the ledger, the share kept against the first promise', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const rows: Array<[string, string, string]> = [
      ['2001', '2026-12-18', '2026-12-17'],
      ['2002', '2026-12-18', '2026-12-18'],
      ['2003', '2026-12-21', '2026-12-23'],
      ['2004', '2026-12-30', '2026-12-29'],
      ['2005', '2027-01-04', '2027-01-04'],
    ];
    for (const [issue, first, resolved] of rows) {
      await t.db.promise_ledger.insert({ desk_id: deskId, issue_id: issue, first_promised: first, resolved_on: resolved, updated_at: '2027-01-04T09:00:00.000Z' });
    }
    const reply = data(await t.tool('promise-stats', { spaceKey: 'DESK' }));
    expect(reply.record).toMatchObject({ state: 'ready', percentKept: 80, kept: 4, missed: 1 });
    expect(reply.trend[11]).toMatchObject({ weekOf: '2027-01-04', resolved: 1, kept: 1, percentKept: 100 });
    expect(reply.summary).toMatch(/^Promises kept: 80% \(4 of 5 resolved by the date first promised\) since Mon \d+ \w+\./);
  });

  it("a request the caller can't open is at risk without its key or title (same rule as list-desk)", async () => {
    const t = setup();
    await desk(t);
    t.secured.set(LEAD, new Set(['1009']));
    const reply = data(await t.tool('promise-stats', { spaceKey: 'DESK' }));
    expect(reply.atRisk).toEqual([expect.objectContaining({ key: "a request you can't open", title: '', reason: 'No place' })]);
    expect(JSON.stringify(reply)).not.toContain('Acquisition NDA');
    expect(JSON.stringify(reply)).not.toContain('DESK-9');
  });

  it('same access as the dashboard: a space with no desk and a desk you cannot see get the same answer', async () => {
    const t = setup();
    await desk(t);
    expect(await t.tool('promise-stats', { spaceKey: 'NOPE' })).toMatchObject({ error: { code: 'NOT_VISIBLE' } });
    expect(await t.tool('promise-stats', { spaceKey: 'DESK' }, OUTSIDER)).toMatchObject({ error: { code: 'NOT_VISIBLE' } });
    expect(await t.tool('promise-stats', { spaceKey: 'not a key' })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  });
});

describe('list-desk', () => {
  it('lists the queue in order with dates, the requests waiting for a place, and a plain summary', async () => {
    const t = setup();
    await desk(t);
    const reply = data(await t.tool('list-desk', { spaceKey: 'DESK' }));
    expect(reply.queue.map((line) => [line.key, line.earliestFinish, line.promisedDate, line.late])).toEqual([
      ['DESK-1', '2027-01-04', '2027-01-05', false],
      ['DESK-2', '2027-01-05', '2027-01-06', false],
    ]);
    expect(reply.unplaced.map((line) => line.key)).toEqual(['DESK-9']);
    expect(reply.summary).toBe('2 requests in the queue, none late. 1 new request is waiting for a place.');
    // On site, the agent re-sorted the queue by date (L1, 13 Dec): each line carries its place.
    expect(reply.queue.map((line) => line.position)).toEqual([1, 2]);
    // It has its steps; what it lacks is a place (L1, 13 Dec).
    expect(reply.unplaced[0]).toMatchObject({ position: null, note: 'No date yet: it has no place in the queue. A desk lead places it.' });
    expect(reply).toMatchObject({ spaceKey: 'DESK', deskRevision: expect.any(Number), basis: expect.any(String), clock: { today: '2027-01-04' } });
  });

  it('SHOULD 6: a space with no desk and a desk you cannot see get the same answer', async () => {
    const t = setup();
    await desk(t);
    const none = await t.tool('list-desk', { spaceKey: 'NOPE' });
    const notYours = await t.tool('list-desk', { spaceKey: 'DESK' }, OUTSIDER);
    expect(none).toMatchObject({ error: { code: 'NOT_VISIBLE' } });
    expect(none).toEqual(notYours);
  });
});

describe('access, from the platform only', () => {
  it('the caller comes from the platform: no principal is refused, and an account in the inputs is ignored', async () => {
    const t = setup();
    await desk(t);
    expect(await t.tool('list-desk', { spaceKey: 'DESK' }, null)).toMatchObject({ error: { code: 'NO_PERMISSION' } });
    // An outsider who writes the lead's account into the inputs is still the outsider.
    expect(await t.tool('list-desk', { spaceKey: 'DESK', accountId: LEAD }, OUTSIDER)).toMatchObject({ error: { code: 'NOT_VISIBLE' } });
    expect(await t.tool('explain-date', { requestKey: 'DESK-1' }, OUTSIDER)).toMatchObject({ error: { code: 'NOT_VISIBLE' } });
    expect(isToolError(await t.tool('list-desk', { spaceKey: 'DESK' }, AGENT))).toBe(false);
  });

  it('a missing or badly written input is refused in plain words, before anything is read', async () => {
    const t = setup();
    expect(await t.tool('explain-date', {})).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(await t.tool('explain-date', { requestKey: 'not a key' })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
  });
});

describe('compare-offers', () => {
  it('shows each offer in plain words with who moves, by how much and why', async () => {
    const t = setup();
    await desk(t);
    const reply = data(await t.tool('compare-offers', { requestKey: 'desk-9', offers: 'top, after:DESK-1, defer' }));
    expect(reply.rush).toMatchObject({ key: 'DESK-9', promisedDate: '2027-01-05' });
    expect(reply.offers.map((offer) => [offer.offer, offer.outcome, offer.place])).toEqual([
      ['At the top of the queue', 'placed', 1],
      ['Just after DESK-1', 'placed', 2],
      ['Not now', 'deferred', null],
    ]);
    expect(reply.offers[0].moved.map((move) => [move.key, move.finishBefore, move.finishAfter, move.workingDaysLater])).toEqual([
      ['DESK-1', '2027-01-04', '2027-01-05', 1],
      ['DESK-2', '2027-01-05', '2027-01-06', 1],
    ]);
    expect(reply.offers[0].moved[0].why).toMatch(/Mon 4 Jan/);
    expect(reply.summary).toMatch(/^3 offers compared for DESK-9\./);
  });

  it('finds the fairest place when asked, and says it in the summary (wave 2, F)', async () => {
    const t = setup();
    await desk(t);
    const reply = data(await t.tool('compare-offers', { requestKey: 'DESK-9', offers: 'fairest' }));
    // Ana can take DESK-9 first and still finish DESK-1 and DESK-2 on time.
    expect(reply.offers.map((offer) => [offer.offer, offer.outcome, offer.place])).toEqual([['At place 1, the fairest place', 'placed', 1]]);
    expect(reply.offers[0].fairest).toEqual({
      headline: 'Fairest place: 1st. Nobody newly late.',
      detail: "All 3 places tried. Here every promise is kept, the rush request's own included.",
    });
    expect(reply.summary).toBe('1 offer compared for DESK-9. Fairest place: 1st. Nobody newly late.');
  });

  it("'fairest, defer': the summary doesn't contradict the fairest headline (review of F, SHOULD 4)", async () => {
    const t = setup();
    await desk(t);
    const reply = data(await t.tool('compare-offers', { requestKey: 'DESK-9', offers: 'fairest, defer' }));
    expect(reply.summary).toBe('2 offers compared for DESK-9. Fairest place: 1st. Nobody newly late.');
  });

  it('compares the fairest place by default, next to the top, the highest safe place and not now', async () => {
    const t = setup();
    await desk(t);
    const reply = data(await t.tool('compare-offers', { requestKey: 'DESK-9' }));
    expect(reply.offers.map((offer) => offer.offer)).toEqual([
      'At the top of the queue',
      'At place 1, the highest where nobody newly misses a promised date',
      'At place 1, the fairest place',
      'Not now',
    ]);
    expect(reply.offers.map((offer) => offer.fairest === undefined)).toEqual([true, true, false, true]);
    expect(reply.summary).toBe(
      '4 offers compared for DESK-9. At the top of the queue makes nobody newly miss a promised date. Fairest place: 1st. Nobody newly late.',
    );
  });

  it('is truly read-only: no comparison is kept and the shared desk is not changed, even when Jira has moved on (final review, 2)', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const revisionsBefore = t.db.dump('desk_revisions').length;
    const desksBefore = JSON.stringify(t.db.dump('desks'));
    // Jira has a new request the desk hasn't read, and the search misses DESK-1 (it is still open).
    t.inJira.push({ id: '1010', key: 'DESK-10', summary: 'New one', duedate: null });
    const hidden = t.inJira.splice(0, 1);
    t.jira.on('GET', /\/rest\/api\/3\/issue\/1001\?fields=/, { status: 200, body: { id: '1001', key: 'DESK-1', fields: { project: { id: SPACE }, resolution: null } } });
    // Asked about DESK-1 alone, the desk's filter still matches it: only the broad search missed it.
    t.jira.on('POST', /search\/jql$/, (call) => {
      const jql = String((call.body as { jql?: string }).jql);
      const issues = /\) AND id in \(/.test(jql) ? hidden.filter((issue) => jql.includes(`"${issue.id}"`)) : t.inJira;
      return { status: 200, body: { issues: issues.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true } };
    });
    const reply = data(await t.tool('compare-offers', { requestKey: 'DESK-9', offers: 'top' }, AGENT));
    expect(reply.offers[0].moved.map((move) => move.finishBefore)).toEqual(['2027-01-04', '2027-01-05']);
    expect(t.db.dump('previews')).toEqual([]);
    expect(t.db.dump('desk_revisions')).toHaveLength(revisionsBefore);
    expect(JSON.stringify(t.db.dump('desks'))).toBe(desksBefore);
    t.inJira.unshift(...hidden);
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(view.desk.deskId).toBe(deskId);
    expect(view.requests.map((row) => row.key)).toEqual(['DESK-1', 'DESK-2']);
  });

  it('an offer that is not one, or names a request not on the desk, is refused', async () => {
    const t = setup();
    await desk(t);
    expect(await t.tool('compare-offers', { requestKey: 'DESK-9', offers: 'sideways' })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(await t.tool('compare-offers', { requestKey: 'DESK-9', offers: 'after:DESK-77' })).toMatchObject({ error: { code: 'INVALID_INPUT', message: 'DESK-77 is not in the queue.' } });
  });
});

describe('explain-date', () => {
  it('opens the date: each step, who can do it, and day by day who works on it', async () => {
    const t = setup();
    await desk(t);
    const reply = data(await t.tool('explain-date', { requestKey: 'DESK-2' }));
    expect(reply.request).toMatchObject({ key: 'DESK-2', earliestFinish: '2027-01-05' });
    expect(reply.steps).toMatchObject([{ team: 'Legal', days: 1, canBeDoneBy: ['Ana (Legal reviewer)'], only: null, finish: '2027-01-05' }]);
    expect(reply.steps[0].timeline).toEqual([
      { date: '2027-01-04', worked: false, what: 'Waits: reviewer Ana is busy with DESK-1.' },
      { date: '2027-01-05', worked: true, what: 'Reviewer Ana works on it.' },
    ]);
  });
});

describe('get-decision', () => {
  it('returns the decisions a request was in, with who moved and why', async () => {
    const t = setup();
    await desk(t);
    const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: '1009', placements: [{ kind: 'top' }] }));
    unwrap(await t.call('acceptOffer', { previewId: preview.previewId, offerId: preview.offers[0].offerId, position: 0, reason: 'Board meets Friday', reasonCategory: 'leadership-priority', retryId: 'r-1' }));
    const reply = data(await t.tool('get-decision', { requestKey: 'DESK-1' }));
    expect(reply.decisions).toHaveLength(1);
    expect(reply.decisions[0]).toMatchObject({ rushKey: 'DESK-9', chosen: 'At the top of the queue', approvedBy: 'Dana Lead', reason: 'Board meets Friday', reasonCategory: 'leadership-priority' });
    expect(reply.decisions[0].moved.map((move) => move.key)).toEqual(['DESK-1', 'DESK-2']);
    expect(reply.summary).toBe('1 approved decision involves DESK-1.');
    expect(data(await t.tool('get-decision', { requestKey: 'DESK-2' })).decisions).toHaveLength(1);
  });

  // Final review A3: the record says what else was on the table, and why this place, in one plain sentence.
  it('also returns the offers that were considered and a plain "why this place" sentence (final review, A3)', async () => {
    const t = setup();
    // Globex is due Monday, so the rush at the top would make it newly late; 2nd place keeps every promise.
    await desk(t, '2027-01-04');
    const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: '1009', placements: [{ kind: 'top' }, { kind: 'fairest' }, { kind: 'defer' }] }));
    const fairest = preview.offers[1];
    unwrap(await t.call('acceptOffer', { previewId: preview.previewId, offerId: fairest.offerId, position: fairest.position, reason: 'Board meets Friday', reasonCategory: 'leadership-priority', retryId: 'r-1' }));
    const [decision] = data(await t.tool('get-decision', { requestKey: 'DESK-9' })).decisions;
    expect(decision.chosen).toBe('At place 2, the fairest place');
    expect(decision.considered).toEqual([
      { offer: 'At the top of the queue', place: 1, outcome: 'placed', rushFinish: '2027-01-04', rushDateSure: true, movedCount: 2, newlyLateCount: 1, chosen: false },
      { offer: 'At place 2, the fairest place', place: 2, outcome: 'placed', rushFinish: '2027-01-05', rushDateSure: true, movedCount: 1, newlyLateCount: 0, chosen: true },
      { offer: 'Not now', place: null, outcome: 'deferred', rushFinish: null, rushDateSure: null, movedCount: 0, newlyLateCount: 0, chosen: false },
    ]);
    expect(decision.whyThisPlace).toBe(
      'At place 2, the rush request finishes Tue 5 Jan, by its promised date of Tue 5 Jan, and no other request newly misses its promised date. ' +
        'At the top of the queue, it would have finished Mon 4 Jan, and 1 other request would have newly missed its promised date. ' +
        '1 other request still moved.',
    );
  });

  it("words a rush date that could still change conditionally, never as meeting its promise (Astra's second review, 5.3)", async () => {
    const t = setup();
    await desk(t, '2027-01-04');
    const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: '1009', placements: [{ kind: 'top' }, { kind: 'fairest' }] }));
    const fairest = preview.offers[1];
    const { decision: saved } = unwrap(
      await t.call('acceptOffer', { previewId: preview.previewId, offerId: fairest.offerId, position: fairest.position, reason: 'Board meets Friday', reasonCategory: 'leadership-priority', retryId: 'r-1' }),
    );
    const uncertain = { ...saved, rush: { ...saved.rush!, status: 'uncertain' as const } };
    const sentence = whyThisPlace(uncertain) ?? '';
    expect(sentence).toMatch(/^At place 2, the rush request is planned to finish Tue 5 Jan, a date that could still change \(promised Tue 5 Jan\), and /);
    expect(sentence).not.toContain('by its promised date');
  });

  it("a decision saved before the rush date's sureness was kept is worded as the plan, never as kept (Astra's third review, 5.3 #3)", async () => {
    const t = setup();
    await desk(t, '2027-01-04');
    const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: '1009', placements: [{ kind: 'top' }, { kind: 'fairest' }] }));
    const fairest = preview.offers[1];
    const { decision: saved } = unwrap(
      await t.call('acceptOffer', { previewId: preview.previewId, offerId: fairest.offerId, position: fairest.position, reason: 'Board meets Friday', reasonCategory: 'leadership-priority', retryId: 'r-1' }),
    );
    const { status: _status, ...rush } = saved.rush!;
    void _status;
    const sentence = whyThisPlace({ ...saved, rush, considered: saved.considered.map((offer) => {
        const copy = { ...offer };
        delete copy.rushStatus;
        return copy;
      }) }) ?? '';
    expect(sentence).toMatch(/^At place 2, the rush request was planned to finish Tue 5 Jan \(promised Tue 5 Jan\), and /);
    expect(sentence).not.toContain('by its promised date');
  });

  it("keeps requests the caller can't open hidden in the alternatives and the sentence too (final review, A3)", async () => {
    const t = setup();
    await desk(t, '2027-01-04');
    const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: '1009', placements: [{ kind: 'top' }, { kind: 'after', request: '1001' }] }));
    const after = preview.offers[1];
    unwrap(await t.call('acceptOffer', { previewId: preview.previewId, offerId: after.offerId, position: after.position, reason: 'Board meets Friday', reasonCategory: 'leadership-priority', retryId: 'r-1' }));
    t.secured.set(AGENT, new Set(['1001']));
    const reply = data(await t.tool('get-decision', { requestKey: 'DESK-9' }, AGENT));
    const [decision] = reply.decisions;
    expect(decision.chosen).toBe("Just after a request you can't open");
    expect(decision.considered?.map((offer) => offer.offer)).toEqual(['At the top of the queue', "Just after a request you can't open"]);
    expect(decision.whyThisPlace).toMatch(/^At place 2, the rush request finishes Tue 5 Jan/);
    expect(JSON.stringify(reply)).not.toContain('DESK-1');
    expect(JSON.stringify(reply)).not.toContain('Globex');
    // The rush request itself hidden from someone asking about a request it moved: the sentence never names it.
    t.secured.set(AGENT, new Set(['1009']));
    const moved = data(await t.tool('get-decision', { requestKey: 'DESK-2' }, AGENT));
    expect(moved.decisions[0].rushKey).toBe("a request you can't open");
    expect(moved.decisions[0].whyThisPlace).toContain('the rush request');
    expect(JSON.stringify(moved)).not.toContain('DESK-9');
    expect(JSON.stringify(moved)).not.toContain('Acquisition');
  });

  it("drops the written reason when any request in the decision is hidden from the caller, whatever an earlier check said (Astra's third review, 3.4)", async () => {
    const t = setup();
    await desk(t, '2027-01-04');
    const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: '1009', placements: [{ kind: 'top' }, { kind: 'after', request: '1001' }] }));
    const after = preview.offers[1];
    unwrap(await t.call('acceptOffer', { previewId: preview.previewId, offerId: after.offerId, position: after.position, reason: 'Globex agreed to wait a day', reasonCategory: 'leadership-priority', retryId: 'r-1' }));
    // Jira, asked for this account, keeps DESK-1 from them.
    t.secured.set(AGENT, new Set(['1001']));
    const reply = data(await t.tool('get-decision', { requestKey: 'DESK-9' }, AGENT));
    expect(reply.decisions[0].reason).not.toContain('Globex');
    expect(JSON.stringify(reply)).not.toContain('Globex');
    // Someone who can open every request in it gets the reason.
    const lead = data(await t.tool('get-decision', { requestKey: 'DESK-9' }, LEAD));
    expect(lead.decisions[0].reason).toBe('Globex agreed to wait a day');
  });

  it("one answer of who can open what, for the tool's own caller: a narrower search as the signed-in user doesn't hide what they may see (Astra's third review, 3.4)", async () => {
    const t = setup();
    await desk(t, '2027-01-04');
    const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: '1009', placements: [{ kind: 'top' }, { kind: 'after', request: '1001' }] }));
    const after = preview.offers[1];
    unwrap(await t.call('acceptOffer', { previewId: preview.previewId, offerId: after.offerId, position: after.position, reason: 'Globex agreed to wait a day', reasonCategory: 'leadership-priority', retryId: 'r-1' }));
    // A search made as "the user" from the tool finds nothing; the platform's own check for the
    // caller says they may open every request. The tool goes by the caller's check alone.
    t.jira.on('POST', /search\/jql$/, (call) => {
      if (call.actor === 'user' && /id in \(/.test(String((call.body as { jql?: string }).jql))) return { status: 200, body: { issues: [], isLast: true } };
      return {
        status: 200,
        body: { issues: t.inJira.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true },
      };
    });
    const reply = data(await t.tool('get-decision', { requestKey: 'DESK-9' }, AGENT));
    expect(reply.decisions[0].reason).toBe('Globex agreed to wait a day');
    expect(JSON.stringify(reply)).toContain('DESK-1');
  });

  it('a reorder has no alternatives and no "why this place" sentence', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    unwrap(await t.call('reorderRequests', { deskId, expectedRevision: view.desk.revision, order: ['1002', '1001'], reason: 'Initech first', reasonCategory: 'leadership-priority' }));
    const [decision] = data(await t.tool('get-decision', { requestKey: 'DESK-1' })).decisions;
    expect(decision.rushKey).toBeNull();
    expect(decision.considered).toEqual([]);
    expect(decision.whyThisPlace).toBeNull();
  });
});

describe('propose-steps', () => {
  it("saves a proposal with each quote found in the request's text, and says a lead must confirm it", async () => {
    const t = setup();
    await desk(t);
    t.descriptions.set('1009', 'Needs Legal for 2 days before the signing.');
    const reply = data(await t.tool('propose-steps', { requestKey: 'DESK-9', steps: JSON.stringify([{ team: 'Legal', days: 2, quote: 'Legal for 2 days' }]) }));
    expect(reply).toMatchObject({ status: 'pending', next: PROPOSAL_NEXT_STEP, steps: [{ team: 'Legal', days: 2, reviewer: null, quote: 'Legal for 2 days' }] });
    const saved = t.db.dump('proposals');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ source: 'agent', status: 'pending', created_by: LEAD });
    expect((saved[0].steps_json as Array<{ team: string; citations: Array<{ start: number; text: string }> }>)[0]).toMatchObject({ team: 'team-2', citations: [{ start: 6, text: 'Legal for 2 days' }] });
  });

  it('a quote that is not in the text is refused; only a desk lead may propose', async () => {
    const t = setup();
    await desk(t);
    t.descriptions.set('1009', 'Needs Legal for 2 days.');
    expect(await t.tool('propose-steps', { requestKey: 'DESK-9', steps: JSON.stringify([{ team: 'Legal', days: 2, quote: 'Privacy for 9 days' }]) })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(await t.tool('propose-steps', { requestKey: 'DESK-9', steps: JSON.stringify([{ team: 'Legal', days: 2, quote: 'Legal for 2 days' }]) }, AGENT)).toMatchObject({ error: { code: 'NO_PERMISSION' } });
    expect(t.db.dump('proposals')).toHaveLength(0);
  });
});

/** DESK-9 accepted at the top, which moves DESK-1 and DESK-2. Answers the decision's ID. */
async function acceptRush(t: Setup, rush = '1009', retryId = 'r-1') {
  const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: rush, placements: [{ kind: 'top' }] }));
  const accepted = unwrap(
    await t.call('acceptOffer', { previewId: preview.previewId, offerId: preview.offers[0].offerId, position: 0, reason: 'The acquisition closes before the board review', reasonCategory: 'deal-deadline', retryId }),
  );
  return accepted.decision.decisionId;
}

describe('save-customer-draft (wave 2, B)', () => {
  const DRAFT = 'Hello, your request DESK-1 is now expected to finish on Tue 5 Jan, not Mon 4 Jan. We still expect to meet our promise.';

  it("saves Rovo's draft against the request and the decision, says nothing was sent, and the panel shows it", async () => {
    const t = setup();
    await desk(t);
    const decisionId = await acceptRush(t);
    const reply = data(await t.tool('save-customer-draft', { requestKey: 'desk-1', decisionId, message: DRAFT }));
    expect(reply).toMatchObject({ requestKey: 'DESK-1', decisionId, saved: true, problems: [], next: CUSTOMER_DRAFT_NEXT_STEP });
    expect(reply.summary).toContain('Nothing was sent');
    const view = unwrap(await t.call('getCustomerMessage', { requestId: '1001', decisionId }));
    expect(view.draft).toMatchObject({ text: DRAFT, source: 'rovo' });
    expect(t.db.dump('customer_messages')[0]).toMatchObject({ draft_by: LEAD, send_state: 'not-sent' });
  });

  it("a draft started from the panel's prompt is refused when the facts changed while Rovo wrote it (Astra's third review, 5.3 #7)", async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const decisionId = await acceptRush(t);
    const view = unwrap(await t.call('getCustomerMessage', { requestId: '1001', decisionId }));
    // The panel's prompt names the decision and the facts it was written from.
    const given = /decisionId (\S+),/.exec(view.rovoPrompt)?.[1] ?? '';
    expect(given.startsWith(decisionId)).toBe(true);
    // While Rovo writes, a lead changes DESK-1's promise: the facts in the prompt no longer hold.
    const settings = unwrap(await t.call('getDeskSettings', { deskId }));
    unwrap(await t.call('editDesk', { deskId, expectedRevision: settings.desk.revision, edits: [{ kind: 'set-promised-date', request: '1001', promisedDate: '2027-01-08' }] }));
    const late = await t.tool('save-customer-draft', { requestKey: 'DESK-1', decisionId: given, message: DRAFT });
    expect(late).toMatchObject({ error: { code: 'STALE' } });
    expect(t.db.dump('customer_messages').filter((row) => row.draft_source === 'rovo')).toEqual([]);
    // Started again from the panel's new prompt, it is saved.
    const fresh = unwrap(await t.call('getCustomerMessage', { requestId: '1001', decisionId }));
    const again = /decisionId (\S+),/.exec(fresh.rovoPrompt)?.[1] ?? '';
    expect(data(await t.tool('save-customer-draft', { requestKey: 'DESK-1', decisionId: again, message: DRAFT })).saved).toBe(true);
  });

  it('saves a draft with problems, and its reply lists them without repeating anything it found', async () => {
    const t = setup();
    await desk(t);
    const decisionId = await acceptRush(t);
    const reply = data(await t.tool('save-customer-draft', { requestKey: 'DESK-1', decisionId, message: `${DRAFT} DESK-9 (Acquisition NDA) came first; Ana is busy until Fri 8 Jan.` }));
    expect(reply.problems).toHaveLength(3);
    const text = JSON.stringify(reply);
    for (const secret of ['DESK-9', 'DESK-2', 'Acquisition', 'Ana', 'Fri 8', 'board review', 'Initech']) expect(text).not.toContain(secret);
  });

  it("says so when it replaces a draft a desk lead had edited (coord's review)", async () => {
    const t = setup();
    await desk(t);
    const decisionId = await acceptRush(t);
    unwrap(await t.call('saveCustomerMessage', { requestId: '1001', decisionId, text: 'The lead wrote this.' }));
    const reply = data(await t.tool('save-customer-draft', { requestKey: 'DESK-1', decisionId, message: DRAFT }));
    expect(reply.summary).toMatch(/replaced a draft a desk lead had edited/);
    const again = data(await t.tool('save-customer-draft', { requestKey: 'DESK-1', decisionId, message: DRAFT }));
    expect(again.summary).not.toMatch(/replaced/);
  });

  it('never sends anything: no comment is written to Jira', async () => {
    const t = setup();
    await desk(t);
    const decisionId = await acceptRush(t);
    const writes = () => t.jira.calls.filter((entry) => entry.method !== 'GET' && !/permissions\/check$|search\/jql$/.test(entry.path));
    const before = writes().length;
    data(await t.tool('save-customer-draft', { requestKey: 'DESK-1', decisionId, message: DRAFT }));
    expect(writes()).toHaveLength(before);
    expect(t.db.dump('customer_messages')[0]).toMatchObject({ send_state: 'not-sent', comment_id: null });
  });

  it("refuses a decision that didn't move the request, one that doesn't exist, and one a newer decision replaced", async () => {
    const t = setup();
    await desk(t);
    t.inJira.push({ id: '1008', key: 'DESK-8', summary: 'RUSH: Board pack', duedate: '2027-01-08' });
    const decisionId = await acceptRush(t);
    expect(await t.tool('save-customer-draft', { requestKey: 'DESK-9', decisionId, message: DRAFT })).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(await t.tool('save-customer-draft', { requestKey: 'DESK-1', decisionId: 'decision-nope', message: DRAFT })).toMatchObject({ error: { code: 'NOT_FOUND' } });
    expect(await t.tool('save-customer-draft', { requestKey: 'DESK-1', decisionId: 'bad id!', message: DRAFT })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(await t.tool('save-customer-draft', { requestKey: 'DESK-1', decisionId, message: '  ' })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    // A newer decision moves DESK-1 again: the first one's draft is out of date.
    const { deskId } = unwrap(await t.call('getDesk', { projectId: SPACE })).desk;
    unwrap(await t.call('syncDesk', { deskId }));
    const team = unwrap(await t.call('getDeskSettings', { deskId })).teams[0].id;
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-steps', request: '1008', steps: [{ team, days: 1, reviewer: null }] }] }));
    await acceptRush(t, '1008', 'r-2');
    expect(await t.tool('save-customer-draft', { requestKey: 'DESK-1', decisionId, message: DRAFT })).toMatchObject({ error: { code: 'STALE' } });
    expect(t.db.dump('customer_messages')).toHaveLength(0);
  });
});

describe('the T-401 security review', () => {
  const SAME = 'Step 1: that quote is not in any part of the request you can see.';

  it("MUST 1: a restricted comment is never read: guessing its words or its ID gives the same answer as a quote that isn't there", async () => {
    const t = setup();
    await desk(t);
    t.descriptions.set('1009', 'Needs Legal for 2 days.');
    t.comments.set('1009', [{ id: 'c9', body: 'Privacy 3 days, the buyer is Acme', restricted: true }]);
    const tryQuote = (quote: string, commentId?: string) =>
      t.tool('propose-steps', { requestKey: 'DESK-9', steps: JSON.stringify([{ team: 'Legal', days: 2, quote, ...(commentId ? { commentId } : {}) }]) });
    const guessed = await tryQuote('the buyer is Acme', 'c9');
    const noSuchComment = await tryQuote('the buyer is Acme', 'c404');
    const notThere = await tryQuote('the buyer is Globex');
    expect(guessed).toEqual({ error: { code: 'INVALID_INPUT', message: SAME } });
    expect(noSuchComment).toEqual(guessed);
    expect(notThere).toEqual(guessed);
    expect(t.db.dump('proposals')).toHaveLength(0);
  });

  it('MUST 1 / SHOULD 2: issue security counts: a request the caller cannot open is not visible to them', async () => {
    const t = setup();
    await desk(t);
    t.secured.set(LEAD, new Set(['1002']));
    expect(await t.tool('explain-date', { requestKey: 'DESK-2' })).toMatchObject({ error: { code: 'NOT_VISIBLE' } });
    expect(await t.tool('get-decision', { requestKey: 'DESK-2' })).toMatchObject({ error: { code: 'NOT_VISIBLE' } });
    const asked = t.permissionBodies.at(-1) as { projectPermissions: Array<{ issues?: number[] }> };
    expect(asked.projectPermissions[0].issues).toContain(1002);
  });

  it("SHOULD 2: titles of requests the caller can't open are left out of every reply", async () => {
    const t = setup();
    await desk(t);
    t.secured.set(AGENT, new Set(['1002']));
    const listed = data(await t.tool('list-desk', { spaceKey: 'DESK' }, AGENT));
    expect(listed.queue[1]).toMatchObject({ key: "a request you can't open", title: '' });
    const compared = data(await t.tool('compare-offers', { requestKey: 'DESK-9', offers: 'top' }, AGENT));
    expect(compared.offers[0].moved[1]).toMatchObject({ key: "a request you can't open", title: '' });
    expect(JSON.stringify([listed, compared])).not.toContain('Initech');
  });

  it('SHOULD 3: proposing again for the same request replaces your pending proposal instead of adding one', async () => {
    const t = setup();
    await desk(t);
    t.descriptions.set('1009', 'Needs Legal for 2 days, or maybe 3 days.');
    const first = data(await t.tool('propose-steps', { requestKey: 'DESK-9', steps: JSON.stringify([{ team: 'Legal', days: 2, quote: 'Legal for 2 days' }]) }));
    const second = data(await t.tool('propose-steps', { requestKey: 'DESK-9', steps: JSON.stringify([{ team: 'Legal', days: 3, quote: '3 days' }]) }));
    expect(second.proposalId).toBe(first.proposalId);
    const rows = t.db.dump('proposals');
    expect(rows).toHaveLength(1);
    expect((rows[0].steps_json as Array<{ days: number }>)[0].days).toBe(3);
  });

  it('SHOULD 4: asking for comparisons again and again keeps at most 20 saved per person on a desk', async () => {
    const t = setup();
    await desk(t);
    for (let index = 0; index < 25; index += 1) data(await t.tool('compare-offers', { requestKey: 'DESK-9', offers: 'top' }));
    expect(t.db.dump('previews').filter((row) => row.created_by === LEAD).length).toBeLessThanOrEqual(20);
  });

  it('SHOULD 5: long lists are cut, and the summary says how many more there are', async () => {
    const t = setup({ rows: 1, moved: 1, days: 1 });
    await desk(t);
    const listed = data(await t.tool('list-desk', { spaceKey: 'DESK' }));
    expect(listed.queue).toHaveLength(1);
    expect(listed.summary).toContain('1 more');
    const compared = data(await t.tool('compare-offers', { requestKey: 'DESK-9', offers: 'top' }));
    expect(compared.offers[0].moved).toHaveLength(1);
    expect(compared.summary).toContain('1 more');
    const explained = data(await t.tool('explain-date', { requestKey: 'DESK-2' }));
    expect(explained.steps[0].timeline).toHaveLength(1);
  });

  it('NIT: if Jira cannot say what the caller may see, the answer is "not visible", never more', async () => {
    const t = setup();
    await desk(t);
    t.broken.permissions = true;
    expect(await t.tool('explain-date', { requestKey: 'DESK-1' })).toMatchObject({ error: { code: 'NOT_VISIBLE' } });
  });
});

describe('permissions matrix, tools half (T-803)', () => {
  // Read-only tools need an agent in the space; propose-steps needs a desk lead (here, the space's
  // admin, since the desk lists no leads). A customer or anyone else holds no space permission.
  type Who = 'lead' | 'agent' | 'outsider' | 'customer' | 'nobody';
  const ACCOUNT: Record<Who, string | null> = { lead: LEAD, agent: AGENT, outsider: OUTSIDER, customer: 'customer-9', nobody: null };
  const INPUTS: Record<ActionKey, Record<string, unknown>> = {
    'list-desk': { spaceKey: 'DESK' },
    'promise-stats': { spaceKey: 'DESK' },
    'compare-offers': { requestKey: 'DESK-9' },
    'explain-date': { requestKey: 'DESK-1' },
    'get-decision': { requestKey: 'DESK-1' },
    'propose-steps': { requestKey: 'DESK-9', steps: JSON.stringify([{ team: 'Legal', days: 2, quote: 'Legal for 2 days' }]) },
    // The decision ID is filled in once the rush is accepted, in the test below.
    'save-customer-draft': { requestKey: 'DESK-1', message: 'Hello, your request DESK-1 is now expected to finish on Tue 5 Jan.' },
  };
  const read = { lead: 'ok', agent: 'ok', outsider: 'NOT_VISIBLE', customer: 'NOT_VISIBLE', nobody: 'NO_PERMISSION' } as const;
  const EXPECTED: Record<ActionKey, Record<Who, string>> = {
    'list-desk': read,
    'promise-stats': read,
    'compare-offers': read,
    'explain-date': read,
    'get-decision': read,
    'propose-steps': { lead: 'ok', agent: 'NO_PERMISSION', outsider: 'NOT_VISIBLE', customer: 'NOT_VISIBLE', nobody: 'NO_PERMISSION' },
    'save-customer-draft': { lead: 'ok', agent: 'NO_PERMISSION', outsider: 'NOT_VISIBLE', customer: 'NOT_VISIBLE', nobody: 'NO_PERMISSION' },
  };
  const rows = (Object.keys(EXPECTED) as ActionKey[]).flatMap((key) => (Object.keys(ACCOUNT) as Who[]).map((who) => [key, who, EXPECTED[key][who]] as const));

  it.each(rows)('%s called by %s gets %s', async (key, who, expected) => {
    const t = setup();
    await desk(t);
    t.descriptions.set('1009', 'Needs Legal for 2 days before the signing.');
    const inputs = key === 'save-customer-draft' ? { ...INPUTS[key], decisionId: await acceptRush(t) } : INPUTS[key];
    const reply = await t.tool(key, inputs, ACCOUNT[who]);
    expect(isToolError(reply) ? reply.error.code : 'ok').toBe(expected);
  });
});

describe('coord follow-ups after the T-401 review', () => {
  const HIDDEN = "a request you can't open";

  it("1: the keys of requests the caller can't open are hidden too, in every reply", async () => {
    const t = setup();
    await desk(t);
    t.secured.set(AGENT, new Set(['1001']));
    const listed = data(await t.tool('list-desk', { spaceKey: 'DESK' }, AGENT));
    expect(listed.queue[0]).toMatchObject({ key: HIDDEN, title: '' });
    const compared = data(await t.tool('compare-offers', { requestKey: 'DESK-9', offers: 'top, after:DESK-2' }, AGENT));
    expect(compared.offers[0].moved[0].key).toBe(HIDDEN);
    const explained = data(await t.tool('explain-date', { requestKey: 'DESK-2' }, AGENT));
    expect(explained.steps[0].timeline[0].what).toBe(`Waits: reviewer Ana is busy with ${HIDDEN}.`);
    for (const reply of [listed, compared, explained]) expect(JSON.stringify(reply)).not.toContain('DESK-1');
  });
});

describe("a tool before the app's storage is set up (L1's MCP call on dev 4.11.0)", () => {
  it('answers SETTING_UP in plain words and starts the setup, instead of FAILED', async () => {
    let started = 0;
    let built = 0;
    const tool = gatedTool('list-desk', async () => {
      built += 1;
      throw new Error('the tools should not be built before the store is ready');
    }, { ready: async () => ({ ready: false, pending: ['v001_base'] }), start: () => void (started += 1) });
    const reply = await tool({ spaceKey: 'DESK' }, { principal: { accountId: LEAD } });
    expect(reply).toEqual({ error: { code: 'SETTING_UP', message: TOOL_SETTING_UP_WORDS } });
    expect(TOOL_SETTING_UP_WORDS).toBe('Honest Queue is setting up; try again in 2 to 3 minutes.');
    expect(started).toBe(1);
    expect(built).toBe(0);
  });

  it('a table found missing inside a tool also reads as setting up, and starts the setup', async () => {
    const t = setup();
    await desk(t);
    const find = t.db.desks.find;
    t.db.desks.find = async () => {
      throw Object.assign(new Error("Table 'desks' doesn't exist"), { context: { debug: { code: 'ER_NO_SUCH_TABLE' } } });
    };
    let started = 0;
    const tool = gatedTool('list-desk', async () => createActions(t.deps), { ready: async () => ({ ready: true, pending: [] }), start: () => void (started += 1) });
    expect(await tool({ spaceKey: 'DESK' }, { principal: { accountId: LEAD } })).toEqual({ error: { code: 'SETTING_UP', message: TOOL_SETTING_UP_WORDS } });
    expect(started).toBe(1);
    t.db.desks.find = find;
  });

  it('once ready, the tool answers as usual', async () => {
    const t = setup();
    await desk(t);
    const tool = gatedTool('list-desk', async () => createActions(t.deps), { ready: async () => ({ ready: true, pending: [] }), start: () => undefined });
    expect(isToolError(await tool({ spaceKey: 'DESK' }, { principal: { accountId: LEAD } }))).toBe(false);
  });
});

describe('tool states per architecture §9 (T-704)', () => {
  it('partial: a request with missing inputs is listed with no date and a plain note, never a guessed date', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-steps', request: '1002', steps: [] }] }));
    const listed = data(await t.tool('list-desk', { spaceKey: 'DESK' }));
    const line = listed.queue.find((entry) => entry.key === 'DESK-2');
    // It says what is missing, not a general guess (on site, 13 Dec).
    expect(line).toMatchObject({ earliestFinish: null, status: 'none', note: 'No date yet: no review steps yet.', position: 2 });
    const explained = data(await t.tool('explain-date', { requestKey: 'DESK-2' }));
    expect(explained.summary).toBe('DESK-2 has no earliest finish date yet. No date yet: its review steps or their sizes are missing.');
  });
});

describe("'out' everywhere (coord)", () => {
  it('a day someone is not working reads "is out" in the tools too', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const ana = 'rev-3';
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-absence', reviewer: ana, from: '2027-01-04', to: '2027-01-04', note: null }] }));
    const explained = data(await t.tool('explain-date', { requestKey: 'DESK-1' }));
    expect(explained.steps[0].timeline[0].what).toBe('Waits: reviewer Ana is out.');
  });
});

describe('detached sample desks (found on the demo site, 13 Dec)', () => {
  it("a removed sample desk's old rows never hide the live desk with the same space and request keys", async () => {
    const t = setup();
    const { deskId: oldDesk } = await desk(t);
    // Remove sample data detaches the old desk (T-208); its rows keep their keys.
    await t.db.desks.update({ desk_id: oldDesk }, { project_id: `removed-${oldDesk.slice(-20)}` });
    // A new desk on the same space reads the same Jira requests again.
    const { deskId: liveDesk } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('syncDesk', { deskId: liveDesk }));
    const code = (reply: unknown) => (isToolError(reply as never) ? (reply as { error: { code: string } }).error.code : 'ok');
    expect(code(await t.tool('list-desk', { spaceKey: 'DESK' }))).toBe('ok');
    // Found on the live desk (it has no steps yet, so a date may be missing), never NOT_VISIBLE.
    expect(code(await t.tool('explain-date', { requestKey: 'DESK-1' }))).not.toBe('NOT_VISIBLE');
    expect(code(await t.tool('compare-offers', { requestKey: 'DESK-9' }))).not.toBe('NOT_VISIBLE');
  });
});

describe("Astra's second review, section 9: a failed read and a cut list are said, never hidden (W3-D)", () => {
  it('list-desk on a desk whose first read of Jira failed says so, with no reassuring "none late"', async () => {
    const t = setup();
    unwrap(await t.call('createDesk', { projectId: SPACE }));
    t.jira.on('POST', /search\/jql$/, { status: 500 });
    const reply = data(await t.tool('list-desk', { spaceKey: 'DESK' }));
    expect(reply.queue).toEqual([]);
    expect(reply.readProblem).toMatch(/^Couldn't read the requests from Jira just now\./);
    expect(reply.summary).toMatch(/^Couldn't read the requests from Jira just now\./);
    expect(reply.summary).not.toMatch(/none late|in the queue, /);
  });

  it('a desk read without a problem carries no readProblem', async () => {
    const t = setup();
    await desk(t);
    expect(data(await t.tool('list-desk', { spaceKey: 'DESK' })).readProblem).toBeUndefined();
  });

  it('explain-date says when a step has more days than it lists', async () => {
    const t = setup({ days: 1 });
    await desk(t);
    const explained = data(await t.tool('explain-date', { requestKey: 'DESK-2' }));
    expect(explained.steps[0].timeline).toHaveLength(1);
    expect(explained.summary).toContain('Up to 1 day is listed per step; 1 more not listed.');
  });

  it("compare-offers counts every moved request it leaves out, across all offers, not the most from one (Astra's third review, 7.2)", async () => {
    const t = setup({ moved: 1 });
    await desk(t);
    // Both offers put the rush first, so each moves DESK-1 and DESK-2 and lists one of them.
    const compared = data(await t.tool('compare-offers', { requestKey: 'DESK-9', offers: 'top, before:DESK-1' }));
    expect(compared.offers.map((offer) => offer.moved.length)).toEqual([1, 1]);
    expect(compared.summary).toContain('Up to 1 moved request is listed per offer; 2 more not listed.');
  });

  it("says whether each moved request's new date is sure, in compare-offers and get-decision, and 'not recorded' for an old decision (Astra's third review, 5.3 #3)", async () => {
    const t = setup();
    await desk(t);
    const compared = data(await t.tool('compare-offers', { requestKey: 'DESK-9', offers: 'top' }));
    expect(compared.offers[0].moved.map((move) => move.dateSure)).toEqual([true, true]);
    const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: '1009', placements: [{ kind: 'top' }] }));
    unwrap(await t.call('acceptOffer', { previewId: preview.previewId, offerId: preview.offers[0].offerId, position: 0, reason: 'Board meets Friday', reasonCategory: 'leadership-priority', retryId: 'r-1' }));
    expect(data(await t.tool('get-decision', { requestKey: 'DESK-9' })).decisions[0].moved.map((move) => move.dateSure)).toEqual([true, true]);
  });

  it("a decision saved before each moved request's status was kept is never called sure (Astra's third review, 5.3 #3)", async () => {
    const t = setup();
    await desk(t);
    // Saved as an older build saved it: the moved requests carry no status.
    t.db.beforeWrite = (table, row) => {
      const record = (row as { decision_json?: { impacts?: Array<Record<string, unknown>> } | null }).decision_json;
      if (table === 'desk_revisions' && record?.impacts) for (const impact of record.impacts) delete impact.statusAfter;
    };
    const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: '1009', placements: [{ kind: 'top' }] }));
    unwrap(await t.call('acceptOffer', { previewId: preview.previewId, offerId: preview.offers[0].offerId, position: 0, reason: 'Board meets Friday', reasonCategory: 'leadership-priority', retryId: 'r-1' }));
    t.db.beforeWrite = null;
    expect(data(await t.tool('get-decision', { requestKey: 'DESK-9' })).decisions[0].moved.map((move) => move.dateSure)).toEqual([null, null]);
  });

  it('get-decision says when a decision has more moved requests than it lists', async () => {
    const t = setup({ moved: 1 });
    await desk(t);
    const preview: ComparePreview = unwrap(await t.call('compareOffers', { requestId: '1009', placements: [{ kind: 'top' }] }));
    unwrap(await t.call('acceptOffer', { previewId: preview.previewId, offerId: preview.offers[0].offerId, position: 0, reason: 'Board meets Friday', reasonCategory: 'leadership-priority', retryId: 'r-1' }));
    const reply = data(await t.tool('get-decision', { requestKey: 'DESK-9' }));
    expect(reply.decisions[0].moved).toHaveLength(1);
    expect(reply.summary).toContain('Up to 1 moved request is listed per decision; 1 more not listed.');
  });
});
