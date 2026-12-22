/**
 * The Jira adapters (plan T-202) against a fake Jira. Run with `npm test -- jira`.
 * The live half of the Verify (one call per adapter on the demo site, logged) needs a deploy.
 */
import { describe, expect, it } from 'vitest';
import {
  addInternalNote,
  adfText,
  canSeeRequest,
  checkPermissions,
  findNoteWithMarker,
  getIssueProperty,
  jqlString,
  listQueues,
  listServiceDesks,
  myPermissions,
  myself,
  readPropertyIfVisible,
  searchAll,
  searchAssignableUsers,
  searchJql,
  setIssueProperty,
} from '../../src/jira/adapters';
import { errorDetail, jiraClient, path, pathText, retryAfterMs, toAppError, type JiraClient } from '../../src/jira/client';
import { liveCheck } from '../../src/jira/live-check';
import { createFakeJira, type FakeJira } from '../mocks/fake-jira';

function setup(): { jira: FakeJira; client: JiraClient; slept: number[] } {
  const jira = createFakeJira();
  const slept: number[] = [];
  const client = jiraClient(jira, { sleep: async (ms) => void slept.push(ms), now: () => Date.parse('2027-01-04T09:00:00.000Z') });
  return { jira, client, slept };
}

// ---------------------------------------------------------------- the client

describe('Jira client', () => {
  it('keeps values apart from the path, escaped', () => {
    const key = 'DESK-1/../../admin';
    expect(pathText(path`/rest/api/3/issue/${key}/properties/${'honestQueue.decision'}`)).toBe('/rest/api/3/issue/DESK-1%2F..%2F..%2Fadmin/properties/honestQueue.decision');
    expect(pathText(path`/rest/api/3/mypermissions?${new URLSearchParams({ projectKey: 'A B', permissions: 'X,Y' })}`)).toBe(
      '/rest/api/3/mypermissions?projectKey=A+B&permissions=X%2CY',
    );
  });

  it('sends JSON as the named actor, and reads a 2xx reply (empty is null)', async () => {
    const { jira, client } = setup();
    jira.on('PUT', /properties/, { status: 204 });
    jira.on('GET', /myself/, { status: 200, body: { accountId: 'a1' } });
    expect(await client.call('app', 'PUT', path`/rest/api/3/issue/${'D-1'}/properties/${'p'}`, { x: 1 })).toEqual({ ok: true, status: 204, data: null });
    expect(await client.call('user', 'GET', path`/rest/api/3/myself`)).toEqual({ ok: true, status: 200, data: { accountId: 'a1' } });
    expect(jira.calls.map((call) => [call.actor, call.method])).toEqual([
      ['app', 'PUT'],
      ['user', 'GET'],
    ]);
    expect(jira.calls[0].body).toEqual({ x: 1 });
  });

  it('retries a 429 after the wait Jira asks for, in seconds or as a date', async () => {
    const { jira, client, slept } = setup();
    let tries = 0;
    jira.on('GET', /myself/, () => {
      tries += 1;
      if (tries === 1) return { status: 429, headers: { 'Retry-After': '2' } };
      if (tries === 2) return { status: 429, headers: { 'Retry-After': 'Mon, 04 Jan 2027 09:00:01 GMT' } };
      return { status: 200, body: { accountId: 'a1' } };
    });
    expect(await client.call('user', 'GET', path`/rest/api/3/myself`)).toMatchObject({ ok: true });
    expect(slept).toEqual([2000, 1000]);
  });

  it('without Retry-After waits longer each time, and gives up within its budget as rate-limited', async () => {
    const { jira, client, slept } = setup();
    jira.on('GET', /myself/, { status: 429, body: { errorMessages: ['Too many requests'] } });
    const result = await client.call('user', 'GET', path`/rest/api/3/myself`);
    expect(slept).toEqual([500, 1000, 2000]);
    expect(result).toEqual({ ok: false, error: { kind: 'rate-limited', status: 429, detail: 'Too many requests', retryAfterSeconds: 4 } });
    // Asked to wait longer than a function can: give up at once, saying how long.
    const second = setup();
    second.jira.on('GET', /myself/, { status: 429, headers: { 'Retry-After': '60' } });
    expect(await second.client.call('user', 'GET', path`/rest/api/3/myself`)).toMatchObject({ ok: false, error: { kind: 'rate-limited', retryAfterSeconds: 60 } });
    expect(second.slept).toEqual([]);
  });

  it('turns every failure into a typed error, with Jira\'s words kept for logs only', async () => {
    const { jira, client } = setup();
    for (const [status, kind] of [
      [400, 'bad-request'],
      [401, 'unauthorized'],
      [403, 'forbidden'],
      [404, 'not-found'],
      [409, 'conflict'],
      [500, 'failed'],
    ] as const) {
      jira.on('GET', new RegExp(`/x/${status}$`), { status, body: { errorMessages: ['Nope'], errors: { field: 'bad' } } });
      expect(await client.call('user', 'GET', path`/x/${status}`)).toEqual({ ok: false, error: { kind, status, detail: 'Nope field: bad' } });
    }
    jira.on('GET', /notjson/, { status: 200, body: '<html>' });
    expect(await client.call('user', 'GET', path`/notjson`)).toMatchObject({ ok: false, error: { kind: 'failed' } });
    jira.unreachable();
    expect(await client.call('user', 'GET', path`/rest/api/3/myself`)).toMatchObject({ ok: false, error: { kind: 'failed', status: null } });
  });

  it('says failures in plain words for a person, and reads Retry-After safely', () => {
    expect(toAppError({ kind: 'forbidden', status: 403, detail: 'x' })).toMatchObject({ ok: false, error: { code: 'NO_PERMISSION' } });
    expect(toAppError({ kind: 'not-found', status: 404, detail: 'x' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(toAppError({ kind: 'rate-limited', status: 429, detail: 'x' })).toMatchObject({ ok: false, error: { code: 'FAILED', message: 'Jira is busy right now. Try again in a minute.' } });
    expect(toAppError({ kind: 'bad-request', status: 400, detail: 'x' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs('soon')).toBeNull();
    expect(retryAfterMs('-3')).toBe(0);
    expect(errorDetail('text')).toBe('');
  });
});

// ---------------------------------------------------------------- the adapters

describe('Jira adapters', () => {
  it('JQL search asks only for the fields it needs and pages with the token', async () => {
    const { jira, client } = setup();
    jira.on('POST', /search\/jql$/, (call) => {
      const body = call.body as { nextPageToken?: string };
      return body.nextPageToken
        ? { status: 200, body: { issues: [{ id: '3', key: 'D-3', fields: {} }], isLast: true } }
        : { status: 200, body: { issues: [{ id: '1', key: 'D-1', fields: { duedate: '2027-01-06' } }, { id: '2', key: 'D-2' }], nextPageToken: 'next', isLast: false } };
    });
    const first = await searchJql(client, 'user', { jql: 'project = D', fields: ['duedate', 'status'] });
    expect(first).toMatchObject({ ok: true, data: { issues: [{ key: 'D-1', fields: { duedate: '2027-01-06' } }, { key: 'D-2', fields: {} }], nextPageToken: 'next' } });
    expect(jira.calls[0].body).toEqual({ jql: 'project = D', fields: ['duedate', 'status'], maxResults: 100 });
    const all = await searchAll(client, 'app', { jql: 'project = D', fields: ['status'], maxIssues: 200 });
    expect(all).toMatchObject({ ok: true, data: { truncated: false } });
    expect(all.ok && all.data.issues.map((issue) => issue.key)).toEqual(['D-1', 'D-2', 'D-3']);
    const capped = await searchAll(client, 'app', { jql: 'project = D', fields: ['status'], maxIssues: 1 });
    expect(capped).toMatchObject({ ok: true, data: { truncated: true, issues: [{ key: 'D-1' }] } });
  });

  it('a reply in an unexpected shape is a failure, not a crash', async () => {
    const { jira, client } = setup();
    jira.on('POST', /search\/jql$/, { status: 200, body: { issues: [{ key: 'D-1' }] } });
    expect(await searchJql(client, 'user', { jql: 'x', fields: [] })).toMatchObject({ ok: false, error: { kind: 'failed' } });
  });

  it('lists service spaces and queues across pages, each queue with its JQL', async () => {
    const { jira, client } = setup();
    jira.on('GET', /servicedesk\?start=0/, { status: 200, body: { values: [{ id: '1', projectId: '10000', projectKey: 'CLSD', projectName: 'Legal' }], isLastPage: false } });
    jira.on('GET', /servicedesk\?start=1/, { status: 200, body: { values: [{ id: 2, projectId: 10001, projectKey: 'DESK' }], isLastPage: true } });
    expect(await listServiceDesks(client, 'user')).toEqual({
      ok: true,
      status: 200,
      data: [
        { id: '1', projectId: '10000', projectKey: 'CLSD', projectName: 'Legal' },
        { id: '2', projectId: '10001', projectKey: 'DESK', projectName: 'DESK' },
      ],
    });
    jira.on('GET', /servicedesk\/1\/queue/, { status: 200, body: { values: [{ id: '5', name: 'All open', jql: 'project = CLSD AND resolution = EMPTY' }], isLastPage: true } });
    expect(await listQueues(client, 'app', '1')).toMatchObject({ ok: true, data: [{ id: '5', jql: 'project = CLSD AND resolution = EMPTY' }] });
  });

  it("a customer's own request is visible; someone else's (404 or 403) is not, without an error", async () => {
    const { jira, client } = setup();
    jira.on('GET', /request\/DESK-102$/, { status: 200, body: { issueId: '10102', issueKey: 'DESK-102' } });
    jira.on('GET', /request\/DESK-119$/, { status: 404 });
    jira.on('GET', /request\/DESK-120$/, { status: 403 });
    expect(await canSeeRequest(client, 'DESK-102')).toMatchObject({ ok: true, data: { visible: true, issueId: '10102' } });
    expect(await canSeeRequest(client, 'DESK-119')).toMatchObject({ ok: true, data: { visible: false } });
    expect(await canSeeRequest(client, 'DESK-120')).toMatchObject({ ok: true, data: { visible: false } });
    expect(jira.calls.every((call) => call.actor === 'user')).toBe(true);
    jira.on('GET', /request\/DESK-500$/, { status: 500 });
    expect(await canSeeRequest(client, 'DESK-500')).toMatchObject({ ok: false, error: { kind: 'failed' } });
  });

  it('reads the signed-in user and searches people for a space', async () => {
    const { jira, client } = setup();
    jira.on('GET', /myself/, { status: 200, body: { accountId: 'a1', displayName: 'Dana Lead', accountType: 'atlassian', avatarUrls: { '48x48': 'https://x/a.png' } } });
    expect(await myself(client, 'user')).toMatchObject({ ok: true, data: { accountId: 'a1', displayName: 'Dana Lead', accountType: 'atlassian', avatarUrl: 'https://x/a.png' } });
    jira.on('GET', /user\/assignable\/search/, { status: 200, body: [{ accountId: 'm1', displayName: 'Maya' }] });
    expect(await searchAssignableUsers(client, 'user', 'DESK', 'may')).toMatchObject({ ok: true, data: [{ accountId: 'm1', displayName: 'Maya', avatarUrl: null }] });
    expect(jira.calls[1].path).toBe('/rest/api/3/user/assignable/search?project=DESK&query=may&maxResults=20');
  });

  it('writes an internal note only agents see, and finds it again by its marker', async () => {
    const { jira, client } = setup();
    jira.on('POST', /issue\/DESK-102\/comment$/, { status: 201, body: { id: '9001' } });
    jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: 'app-account-1', accountType: 'app' } });
    jira.on('GET', /issue\/DESK-102\/comment\?/, { status: 200, body: { comments: [] } });
    expect(await addInternalNote(client, 'DESK-102', 'dec-1', ['Decision dec-1: moved from Tue 5 Jan to Thu 7 Jan.', '', 'Approved by Dana Lead.'])).toMatchObject({
      ok: true,
      data: { commentId: '9001', created: true },
    });
    const body = jira.calls.find((call) => call.method === 'POST')?.body as { body: unknown; properties: unknown };
    expect(body.properties).toEqual([{ key: 'sd.public.comment', value: { internal: true } }]);
    expect(adfText(body.body)).toContain('Decision dec-1');
    jira.on('GET', /issue\/DESK-102\/comment\?/, {
      status: 200,
      body: { comments: [{ id: '7', body: { type: 'doc', content: [] } }, { id: '9001', author: { accountId: 'app-account-1' }, jsdPublic: false, body: body.body }] },
    });
    expect(await findNoteWithMarker(client, 'DESK-102', 'dec-1', 'app-account-1')).toMatchObject({ ok: true, data: { commentId: '9001' } });
    expect(await findNoteWithMarker(client, 'DESK-102', 'dec-2', 'app-account-1')).toMatchObject({ ok: true, data: null });
  });

  it('reads and writes an issue property; a missing one is null; an oversized value is refused before sending', async () => {
    const { jira, client } = setup();
    jira.on('GET', /properties\/honestQueue.decision$/, { status: 200, body: { key: 'honestQueue.decision', value: { decisionId: 'dec-1', deskRevision: 3 } } });
    expect(await getIssueProperty(client, 'user', 'DESK-102', 'honestQueue.decision')).toMatchObject({ ok: true, data: { decisionId: 'dec-1', deskRevision: 3 } });
    jira.on('GET', /properties\/other$/, { status: 404 });
    expect(await getIssueProperty(client, 'user', 'DESK-102', 'other')).toEqual({ ok: true, status: 404, data: null });
    jira.on('PUT', /properties/, { status: 200 });
    expect(await setIssueProperty(client, 'app', 'DESK-102', 'honestQueue.decision', { decisionId: 'dec-2' })).toEqual({ ok: true, status: 200, data: null });
    const before = jira.calls.length;
    expect(await setIssueProperty(client, 'app', 'DESK-102', 'p', { text: 'x'.repeat(40_000) })).toMatchObject({ ok: false, error: { kind: 'bad-request' } });
    expect(jira.calls.length).toBe(before);
  });

  it('reads the actor\'s own permissions in a space, a missing one counting as not held', async () => {
    const { jira, client } = setup();
    jira.on('GET', /mypermissions/, {
      status: 200,
      body: { permissions: { BROWSE_PROJECTS: { havePermission: true }, SERVICEDESK_AGENT: { havePermission: false } } },
    });
    expect(await myPermissions(client, 'DESK', ['BROWSE_PROJECTS', 'SERVICEDESK_AGENT', 'ADMINISTER_PROJECTS'])).toEqual({
      ok: true,
      status: 200,
      data: { BROWSE_PROJECTS: true, SERVICEDESK_AGENT: false, ADMINISTER_PROJECTS: false },
    });
    expect(jira.calls[0].path).toBe('/rest/api/3/mypermissions?projectKey=DESK&permissions=BROWSE_PROJECTS%2CSERVICEDESK_AGENT%2CADMINISTER_PROJECTS');
  });

  it("checks another person's permissions as the app, only for the space asked about", async () => {
    const { jira, client } = setup();
    jira.on('POST', /permissions\/check$/, {
      status: 200,
      body: {
        globalPermissions: ['ADMINISTER'],
        projectPermissions: [
          { permission: 'BROWSE_PROJECTS', projects: [10000], issues: [] },
          { permission: 'SERVICEDESK_AGENT', projects: [99999], issues: [] },
        ],
      },
    });
    const result = await checkPermissions(client, {
      accountId: 'a1',
      projectId: '10000',
      projectPermissions: ['BROWSE_PROJECTS', 'SERVICEDESK_AGENT'],
      globalPermissions: ['ADMINISTER'],
    });
    expect(result).toEqual({ ok: true, status: 200, data: { project: { BROWSE_PROJECTS: true, SERVICEDESK_AGENT: false }, global: { ADMINISTER: true }, issues: { BROWSE_PROJECTS: [], SERVICEDESK_AGENT: [] } } });
    expect(jira.calls[0]).toMatchObject({
      actor: 'app',
      body: { accountId: 'a1', projectPermissions: [{ permissions: ['BROWSE_PROJECTS', 'SERVICEDESK_AGENT'], projects: [10000] }], globalPermissions: ['ADMINISTER'] },
    });
    expect(await checkPermissions(client, { accountId: 'a1', projectId: 'DESK', projectPermissions: ['BROWSE_PROJECTS'] })).toMatchObject({
      ok: false,
      error: { kind: 'bad-request' },
    });
  });
});

describe('the live check', () => {
  it('makes one read per adapter, never a write, and logs statuses and counts only', async () => {
    const { jira, client } = setup();
    jira.on('GET', /myself/, { status: 200, body: { accountId: 'secret-account', displayName: 'Private Name' } });
    jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: '10000', projectKey: 'CLSD' }], isLastPage: true } });
    jira.on('GET', /queue/, { status: 200, body: { values: [], isLastPage: true } });
    jira.on('POST', /search\/jql/, { status: 200, body: { issues: [{ id: '1', key: 'CLSD-1', fields: { summary: 'Private summary' } }], isLast: true } });
    jira.on('GET', /assignable/, { status: 200, body: [] });
    jira.on('GET', /mypermissions/, { status: 200, body: { permissions: { BROWSE_PROJECTS: { havePermission: true } } } });
    const lines = await liveCheck(client, { projectKey: 'CLSD', issueKey: 'CLSD-1' });
    expect(lines.map((line) => line.adapter)).toEqual([
      'myself',
      'listServiceDesks',
      'listQueues',
      'searchJql',
      'searchAssignableUsers',
      'myPermissions',
      'getIssueProperty',
      'findNoteWithMarker',
      'canSeeRequest',
    ]);
    expect(jira.calls.every((call) => call.method === 'GET' || call.path.endsWith('/search/jql'))).toBe(true);
    const logged = JSON.stringify(lines);
    for (const secret of ['secret-account', 'Private Name', 'Private summary']) expect(logged).not.toContain(secret);
    expect(lines.find((line) => line.adapter === 'myPermissions')?.outcome).toBe('200 BROWSE_PROJECTS=yes SERVICEDESK_AGENT=no ADMINISTER_PROJECTS=no');
  });
});

// ---------------------------------------------------------------- coord's security review of T-202

const APP = 'app-account-1';

describe('T-202 security review fixes', () => {
  const appMyself = (jira: FakeJira) => jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: APP, accountType: 'app' } });
  const comment = (id: string, marker: string, author: string, jsdPublic: boolean) => ({
    id,
    author: { accountId: author },
    jsdPublic,
    body: { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [{ type: 'text', text: `Decision ${marker}` }] }] },
  });

  it('1. a note counts only if it is internal and the app wrote it: a customer quoting the decision ID is ignored', async () => {
    const { jira, client } = setup();
    jira.on('GET', /issue\/DESK-102\/comment\?/, {
      status: 200,
      body: { comments: [comment('1', 'dec-1', 'customer-9', true), comment('2', 'dec-1', 'agent-3', false), comment('3', 'dec-1', APP, true)] },
    });
    expect(await findNoteWithMarker(client, 'DESK-102', 'dec-1', APP)).toMatchObject({ ok: true, data: null });
    jira.on('GET', /issue\/DESK-102\/comment\?/, { status: 200, body: { comments: [comment('1', 'dec-1', 'customer-9', true), comment('4', 'dec-1', APP, false)] } });
    expect(await findNoteWithMarker(client, 'DESK-102', 'dec-1', APP)).toMatchObject({ ok: true, data: { commentId: '4' } });
  });

  it('2. addInternalNote looks for its own note first, and after a failure where Jira did save it, writes no second one', async () => {
    const { jira, client } = setup();
    appMyself(jira);
    const saved: unknown[] = [];
    jira.on('GET', /issue\/DESK-102\/comment\?/, () => ({ status: 200, body: { comments: saved } }));
    jira.on('POST', /issue\/DESK-102\/comment$/, (call) => {
      saved.push({ ...comment('9001', 'dec-1', APP, false), body: (call.body as { body: unknown }).body });
      return { status: 500 }; // saved, but the reply was an error
    });
    const first = await addInternalNote(client, 'DESK-102', 'dec-1', ['Decision dec-1: Tue 5 Jan to Thu 7 Jan.']);
    expect(first).toMatchObject({ ok: true, data: { commentId: '9001', created: true } });
    const again = await addInternalNote(client, 'DESK-102', 'dec-1', ['Decision dec-1: Tue 5 Jan to Thu 7 Jan.']);
    expect(again).toMatchObject({ ok: true, data: { commentId: '9001', created: false } });
    expect(jira.calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    expect(jira.calls.every((call) => call.actor === 'app')).toBe(true);
    // The marker is always in the note, even if the lines forgot it.
    jira.on('POST', /issue\/DESK-7\/comment$/, { status: 201, body: { id: '5' } });
    jira.on('GET', /issue\/DESK-7\/comment\?/, { status: 200, body: { comments: [] } });
    await addInternalNote(client, 'DESK-7', 'dec-9', ['Moved.']);
    expect(adfText((jira.calls[jira.calls.length - 1].body as { body: unknown }).body)).toContain('dec-9');
  });

  it('3. readPropertyIfVisible reads as the app only after Jira shows the request to the user, by the issue ID Jira gave', async () => {
    const { jira, client } = setup();
    jira.on('GET', /request\/DESK-102$/, { status: 200, body: { issueId: '10102' } });
    jira.on('GET', /request\/DESK-119$/, { status: 404 });
    jira.on('GET', /request\/DESK-120$/, { status: 200, body: {} });
    jira.on('GET', /issue\/10102\/properties\/honestQueue.decision$/, { status: 200, body: { key: 'honestQueue.decision', value: { decisionId: 'dec-1' } } });
    expect(await readPropertyIfVisible(client, 'DESK-102', 'honestQueue.decision')).toMatchObject({ ok: true, data: { visible: true, issueId: '10102', value: { decisionId: 'dec-1' } } });
    expect(await readPropertyIfVisible(client, 'DESK-119', 'honestQueue.decision')).toMatchObject({ ok: true, data: { visible: false } });
    expect(await readPropertyIfVisible(client, 'DESK-120', 'honestQueue.decision')).toMatchObject({ ok: true, data: { visible: false } });
    const appCalls = jira.calls.filter((call) => call.actor === 'app');
    expect(appCalls.map((call) => call.path)).toEqual(['/rest/api/3/issue/10102/properties/honestQueue.decision']);
  });

  it('4. jqlString escapes backslashes and quotes and wraps the value; the live check uses it', async () => {
    expect(jqlString('CLSD')).toBe('"CLSD"');
    expect(jqlString('A" OR project = "B')).toBe('"A\\" OR project = \\"B"');
    expect(jqlString('back\\slash')).toBe('"back\\\\slash"');
    const { jira, client } = setup();
    await liveCheck(client, { projectKey: 'X" OR 1=1 OR "', issueKey: 'X-1' });
    const search = jira.calls.find((call) => call.path.endsWith('/search/jql'));
    expect((search?.body as { jql: string }).jql).toBe('project = "X\\" OR 1=1 OR \\""');
  });

  it('5. a whole search shares one deadline, and stops if a page token repeats', async () => {
    const jira = createFakeJira();
    let clock = 0;
    const client = jiraClient(jira, { sleep: async (ms) => void (clock += ms), now: () => clock });
    let page = 0;
    jira.on('POST', /search\/jql$/, () => {
      page += 1;
      clock += 3_000; // each page takes three seconds
      return { status: 200, body: { issues: [{ id: String(page), key: `D-${page}` }], nextPageToken: `t${page}`, isLast: false } };
    });
    const slow = await searchAll(client, 'app', { jql: 'project = D', fields: [], maxIssues: 200, budgetMs: 10_000 });
    expect(slow).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(page).toBeLessThanOrEqual(4);
    const loop = setup();
    loop.jira.on('POST', /search\/jql$/, { status: 200, body: { issues: [{ id: '1', key: 'D-1' }], nextPageToken: 'same', isLast: false } });
    expect(await searchAll(loop.client, 'app', { jql: 'project = D', fields: [], maxIssues: 200 })).toMatchObject({ ok: false, error: { kind: 'failed' } });
    expect(loop.jira.calls.length).toBeLessThanOrEqual(3);
  });

  it('6, 8, 9. undefined property values, malformed request keys and negative caps are refused before any call', async () => {
    const { jira, client } = setup();
    expect(await setIssueProperty(client, 'app', 'DESK-1', 'p', undefined)).toMatchObject({ ok: false, error: { kind: 'bad-request' } });
    expect(await canSeeRequest(client, '../admin')).toMatchObject({ ok: true, data: { visible: false } });
    expect(await readPropertyIfVisible(client, 'DESK 1', 'p')).toMatchObject({ ok: true, data: { visible: false } });
    expect(jira.calls).toHaveLength(0);
    jira.on('POST', /search\/jql$/, { status: 200, body: { issues: [], isLast: true } });
    expect(await searchAll(client, 'app', { jql: 'project = D', fields: [], maxIssues: -5 })).toMatchObject({ ok: true, data: { issues: [], truncated: false } });
  });

  it('canSeeRequest fails closed on 401 and on 429 after the budget: an error, never "visible"', async () => {
    const { jira, client } = setup();
    jira.on('GET', /request\/DESK-1$/, { status: 401 });
    expect(await canSeeRequest(client, 'DESK-1')).toMatchObject({ ok: false, error: { kind: 'unauthorized' } });
    jira.on('GET', /request\/DESK-2$/, { status: 429 });
    expect(await canSeeRequest(client, 'DESK-2')).toMatchObject({ ok: false, error: { kind: 'rate-limited' } });
  });
});

describe('permissions/check with issues (T-401 security review)', () => {
  it('sends the issue IDs and answers which ones the account may open', async () => {
    const jira = createFakeJira();
    jira.on('POST', /permissions\/check$/, {
      status: 200,
      body: { globalPermissions: [], projectPermissions: [{ permission: 'BROWSE_PROJECTS', projects: [10000], issues: [1001] }] },
    });
    const client = jiraClient(jira, { sleep: async () => undefined });
    const result = await checkPermissions(client, { accountId: 'a1', projectId: '10000', projectPermissions: ['BROWSE_PROJECTS'], issueIds: ['1001', '1002'] });
    expect(result.ok && result.data.issues.BROWSE_PROJECTS).toEqual(['1001']);
    expect(jira.calls[0]).toMatchObject({ body: { projectPermissions: [{ permissions: ['BROWSE_PROJECTS'], projects: [10000], issues: [1001, 1002] }] } });
  });
});
