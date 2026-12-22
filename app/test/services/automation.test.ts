/**
 * Wave 2, J: the Jira Automation action "Honest Queue: check promise impact". Read-only: it weighs a
 * request as if it were taken now and hands the rule counts and dates, never another request's name.
 * Who runs it comes from the platform's context, never from the inputs.
 */
import { describe, expect, it } from 'vitest';
import type { FakeCall } from '../mocks/fake-jira';
import { checkImpactHandler } from '../../src/handlers/automation';
import { checkImpact } from '../../src/services/automation/service';
import { desk, setup } from './rush-fixture';

const AGENT = 'agent-7';
type T = ReturnType<typeof setup>;

/** Jira's permission check: who may browse the space, act as an agent, and open which requests. */
function withPermissions(t: T, rights: Record<string, { agent: boolean; hidden?: string[] }>) {
  t.jira.on('POST', /permissions\/check$/, (call: FakeCall) => {
    const body = call.body as { accountId: string; projectPermissions: Array<{ permissions: string[]; projects: number[]; issues?: number[] }> };
    const held = rights[body.accountId];
    const [ask] = body.projectPermissions;
    const issues = (ask.issues ?? []).filter((id) => !(held?.hidden ?? []).includes(String(id)));
    const granted = held === undefined ? [] : ['BROWSE_PROJECTS', ...(held.agent ? ['SERVICEDESK_AGENT'] : [])];
    return {
      status: 200,
      body: {
        projectPermissions: ask.permissions.filter((permission) => granted.includes(permission)).map((permission) => ({ permission, projects: ask.projects, issues })),
        globalPermissions: [],
      },
    };
  });
}

const asAgent = { principal: { accountId: AGENT } };
const writes = (t: T) => t.jira.calls.filter((call) => call.method !== 'GET' && !/permissions\/check$|search\/jql$/.test(call.path));

describe('Automation action: check promise impact (wave 2, J)', () => {
  it('gives the count, the safe place and the finish date for a waiting request, and writes nothing', async () => {
    const t = setup();
    withPermissions(t, { [AGENT]: { agent: true } });
    await desk(t);
    const before = writes(t).length;
    const reply = await checkImpact(t.deps, { requestKey: 'desk-9' }, asAgent);
    if ('errors' in reply) throw new Error(reply.errors[0].message);
    expect(reply.newlyLate).toBeGreaterThanOrEqual(0);
    expect(reply.rushFinish).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(reply.safePlace === null || reply.safePlace >= 1).toBe(true);
    expect(reply.summary).toContain('DESK-9');
    expect(writes(t)).toHaveLength(before);
  });

  it('counts the requests that would newly miss their promise, and names none of them', async () => {
    const t = setup();
    withPermissions(t, { [AGENT]: { agent: true } });
    // DESK-1 is due the first working day: taking DESK-9 first makes it late.
    t.issues.find((issue) => issue.id === '1001')!.duedate = '2027-01-04';
    await desk(t);
    const reply = await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent);
    if ('errors' in reply) throw new Error(reply.errors[0].message);
    expect(reply.newlyLate).toBeGreaterThanOrEqual(1);
    expect(reply.safePlace).not.toBe(1);
    const text = JSON.stringify(reply);
    for (const other of ['DESK-1', 'DESK-2', 'Globex', 'Initech']) expect(text).not.toContain(other);
  });

  it('weighs a request that already has a place as if it were taken now', async () => {
    const t = setup();
    withPermissions(t, { [AGENT]: { agent: true } });
    await desk(t);
    const reply = await checkImpact(t.deps, { requestKey: 'DESK-2' }, asAgent);
    if ('errors' in reply) throw new Error(reply.errors[0].message);
    expect(reply.rushFinish).not.toBeNull();
  });

  it("takes the request from the rule's context when the input is not a key", async () => {
    const t = setup();
    withPermissions(t, { [AGENT]: { agent: true } });
    await desk(t);
    const reply = await checkImpact(t.deps, { requestKey: '', context: { jira: { issueKey: 'DESK-9' } } }, asAgent);
    expect('errors' in reply).toBe(false);
  });

  it('a request without review steps gets a plain answer, not a failure', async () => {
    const t = setup();
    withPermissions(t, { [AGENT]: { agent: true } });
    await desk(t, false);
    const reply = await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent);
    expect(reply).toMatchObject({ newlyLate: 0, safePlace: null, fairestPlace: null, rushFinish: null });
    if ('errors' in reply) throw new Error('unexpected');
    expect(reply.summary).toMatch(/review steps/);
  });

  describe('refuses with errors that stop the rule', () => {
    it('without an account in the context, whatever the inputs say', async () => {
      const t = setup();
      withPermissions(t, { [AGENT]: { agent: true } });
      await desk(t);
      expect(await checkImpact(t.deps, { requestKey: 'DESK-9', accountId: AGENT }, {})).toHaveProperty('errors');
    });

    it('a malformed key', async () => {
      const t = setup();
      withPermissions(t, { [AGENT]: { agent: true } });
      await desk(t);
      expect(await checkImpact(t.deps, { requestKey: 'not a key; drop table' }, asAgent)).toHaveProperty('errors');
    });

    it('someone who is not an agent of the space, in the same words as a request on no desk', async () => {
      const t = setup();
      withPermissions(t, { customer: { agent: false } });
      await desk(t);
      const notAgent = await checkImpact(t.deps, { requestKey: 'DESK-9' }, { principal: { accountId: 'customer' } });
      const noDesk = await checkImpact(t.deps, { requestKey: 'OTHER-1' }, { principal: { accountId: 'customer' } });
      expect(notAgent).toHaveProperty('errors');
      expect(JSON.stringify(notAgent).replace('DESK-9', 'X')).toBe(JSON.stringify(noDesk).replace('OTHER-1', 'X'));
    });

    it('a request the account cannot open (issue security)', async () => {
      const t = setup();
      withPermissions(t, { [AGENT]: { agent: true, hidden: ['1009'] } });
      await desk(t);
      expect(await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent)).toHaveProperty('errors');
    });

    it('a request only on a removed sample desk', async () => {
      const t = setup();
      withPermissions(t, { [AGENT]: { agent: true } });
      const { deskId } = await desk(t);
      await t.deps.tables.desks.update({ desk_id: deskId }, { project_id: 'removed-x', project_key: 'REMOVED' });
      expect(await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent)).toHaveProperty('errors');
    });

    it('Jira not answering the permission check', async () => {
      const t = setup();
      t.jira.on('POST', /permissions\/check$/, { status: 503 });
      await desk(t);
      expect(await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent)).toHaveProperty('errors');
    });
  });

  describe('the function Automation calls', () => {
    it('turns a failure into plain errors, never a throw, and logs no inputs', async () => {
      const logged: unknown[][] = [];
      const original = console.error;
      console.error = (...args: unknown[]) => void logged.push(args);
      try {
        const reply = await checkImpactHandler(async () => {
          throw new TypeError('boom DESK-9');
        })({ requestKey: 'DESK-9' }, asAgent);
        expect(reply).toEqual({ errors: [{ message: expect.stringMatching(/try the rule again/i) }] });
        expect(JSON.stringify(logged)).not.toContain('DESK-9');
      } finally {
        console.error = original;
      }
    });

    it('says it is setting up while the tables are missing', async () => {
      const t = setup();
      const missing = Object.assign(new Error("Table 'requests' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
      const reply = await checkImpactHandler(async () => ({ ...t.deps, tables: { ...t.deps.tables, requests: { ...t.deps.tables.requests, find: async () => { throw missing; } } } }))(
        { requestKey: 'DESK-9' },
        asAgent,
      );
      expect(JSON.stringify(reply)).toMatch(/setting up/);
    });
  });

  describe("reuses a result for 10 minutes per input (coord's approval note)", () => {
    const tamper = async (t: T) => {
      const rows = await t.deps.tables.automation_results.find({ issue_id: '1009' }, { limit: 10 });
      expect(rows).toHaveLength(1);
      await t.deps.tables.automation_results.update({ issue_id: '1009' }, { result_json: { newlyLate: 99, safePlace: null, fairestPlace: null, rushFinish: null, summary: 'stored' } });
    };

    it('the same inputs within 10 minutes get the stored result', async () => {
      const t = setup();
      withPermissions(t, { [AGENT]: { agent: true } });
      await desk(t);
      await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent);
      await tamper(t);
      t.advance(9);
      expect(await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent)).toMatchObject({ newlyLate: 99, summary: 'stored' });
    });

    it('after 10 minutes it works it out again, and keeps one row per request', async () => {
      const t = setup();
      withPermissions(t, { [AGENT]: { agent: true } });
      await desk(t);
      await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent);
      await tamper(t);
      t.advance(11);
      expect(await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent)).not.toMatchObject({ summary: 'stored' });
      expect(await t.deps.tables.automation_results.find({ issue_id: '1009' }, { limit: 10 })).toHaveLength(1);
    });

    it('a new due date in Jira is a new input', async () => {
      const t = setup();
      withPermissions(t, { [AGENT]: { agent: true } });
      await desk(t);
      await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent);
      await tamper(t);
      t.issues.find((issue) => issue.id === '1009')!.duedate = '2027-01-08';
      expect(await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent)).not.toMatchObject({ summary: 'stored' });
    });

    it('a desk change is a new input', async () => {
      const t = setup();
      withPermissions(t, { [AGENT]: { agent: true } });
      const { deskId } = await desk(t);
      await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent);
      await tamper(t);
      await t.call('editDesk', { deskId, edits: [{ kind: 'add-holiday', date: '2027-01-05', name: 'Closed' }] });
      expect(await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent)).not.toMatchObject({ summary: 'stored' });
    });

    it('a stored result is never a way around the access check', async () => {
      const t = setup();
      withPermissions(t, { [AGENT]: { agent: true }, customer: { agent: false } });
      await desk(t);
      await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent);
      expect(await checkImpact(t.deps, { requestKey: 'DESK-9' }, { principal: { accountId: 'customer' } })).toHaveProperty('errors');
    });
  });

  describe('the fairest place (F, merged 14 Dec)', () => {
    it('gives fairestPlace, counted from 1, and says it in the summary without naming anyone', async () => {
      const t = setup();
      withPermissions(t, { [AGENT]: { agent: true } });
      t.issues.find((issue) => issue.id === '1001')!.duedate = '2027-01-04';
      await desk(t);
      const reply = await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent);
      if ('errors' in reply) throw new Error(reply.errors[0].message);
      expect(reply.fairestPlace).toBeGreaterThanOrEqual(1);
      expect(reply.summary).toMatch(/Fairest place: \d+(st|nd|rd|th)/);
      for (const other of ['DESK-1', 'DESK-2', 'Globex', 'Initech']) expect(reply.summary).not.toContain(other);
    });

    it('is null when the request has no steps yet', async () => {
      const t = setup();
      withPermissions(t, { [AGENT]: { agent: true } });
      await desk(t, false);
      expect(await checkImpact(t.deps, { requestKey: 'DESK-9' }, asAgent)).toMatchObject({ fairestPlace: null });
    });
  });
});
