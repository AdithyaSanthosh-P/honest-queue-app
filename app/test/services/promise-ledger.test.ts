import { describe, expect, it } from 'vitest';
import { jiraClient } from '../../src/jira/client';
import { ledgerSignal, recordPromiseEvent } from '../../src/services/dashboard/ledger';
import { createFakeJira, type FakeCall } from '../mocks/fake-jira';
import { createMemoryTables, rowOf } from '../mocks/memory-tables';

/**
 * The promise ledger (wave 2, D): the issue trigger records each request's first promise and the
 * day it was resolved, as they happen, so the dashboard's record is real history.
 */

const updated = (issueId: string, items: unknown[]) => ({ eventType: 'avi:jira:updated:issue', issue: { id: issueId }, changelog: { items } });
const dueChange = (from: string | null, to: string | null) => ({ field: 'duedate', fieldId: 'duedate', from, to });
const resolution = (to: string | null) => ({ field: 'resolution', fieldId: 'resolution', from: to === null ? '10000' : null, to, toString: to === null ? null : 'Done' });

describe('which issue events matter to the ledger', () => {
  it('a due date change (with the old and new dates), a resolution, a reopening; nothing else', () => {
    expect(ledgerSignal(updated('1001', [dueChange('2027-01-05', '2027-01-08')]))).toEqual({ issueId: '1001', due: { from: '2027-01-05', to: '2027-01-08' }, resolution: null });
    // Jira may send the date with a time after it.
    expect(ledgerSignal(updated('1001', [{ field: 'duedate', from: '2027-01-05 00:00:00.0', to: null }]))?.due).toEqual({ from: '2027-01-05', to: null });
    expect(ledgerSignal(updated('1001', [resolution('10000')]))).toEqual({ issueId: '1001', due: null, resolution: 'resolved' });
    expect(ledgerSignal(updated('1001', [resolution(null)]))).toEqual({ issueId: '1001', due: null, resolution: 'reopened' });
    expect(ledgerSignal(updated('1001', [{ field: 'priority', from: '3', to: '1' }]))).toBeNull();
    expect(ledgerSignal({ eventType: 'avi:jira:created:issue', issue: { id: '1001' } })).toEqual({ issueId: '1001', created: true, due: null, resolution: null });
    expect(ledgerSignal({ eventType: 'avi:jira:deleted:issue', issue: { id: '1001' } })).toBeNull();
    expect(ledgerSignal(updated('', [resolution('10000')]))).toBeNull();
  });
});

function setup(options: { timeZone?: string; frozen?: string; detached?: boolean; promiseSource?: 'jira-due-date' | 'manual' } = {}) {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const resolved = { at: '2027-01-06T20:30:00.000+0000' as string | null, status: 200 };
  jira.on('GET', /\/rest\/api\/3\/issue\/\d+\?/, (call: FakeCall) => {
    if (resolved.status !== 200) return { status: resolved.status, body: { errorMessages: ['no'] } };
    const id = /issue\/(\d+)\?/.exec(call.path)?.[1];
    return { status: 200, body: { id, fields: { resolutiondate: resolved.at } } };
  });
  const seed = async () => {
    await db.desks.insert(
      rowOf('desks', {
        desk_id: 'desk-1',
        project_id: options.detached ? 'removed-10000' : '10000',
        clock_mode: options.frozen ? 'frozen' : 'real',
        frozen_today: options.frozen ?? null,
        policy_json: { stickyOwner: true, reviewerOrder: 'listed', workingWeekdays: [1, 2, 3, 4, 5], ...(options.timeZone ? { timeZone: options.timeZone } : {}) },
      }),
    );
    await db.requests.applyAt(
      1,
      rowOf('requests', { desk_id: 'desk-1', issue_id: '1001', issue_key: 'DESK-1', state: 'open', promised_date: '2027-01-05', promise_source: options.promiseSource ?? 'jira-due-date' }),
    );
  };
  let clock = Date.parse('2027-01-06T21:00:00.000Z');
  const deps = { tables: db, jira: jiraClient(jira, { sleep: async () => undefined }), now: () => new Date((clock += 1000)).toISOString() };
  const ledger = async () => (await db.promise_ledger.find({ desk_id: 'desk-1' })).map(({ issue_id, first_promised, resolved_on }) => ({ issue_id, first_promised, resolved_on }));
  return { db, deps, seed, resolved, ledger };
}

describe('recording promises from the issue trigger', () => {
  it('the first due date change records the promise it replaced; later changes keep that first promise', async () => {
    const t = setup();
    await t.seed();
    expect(await recordPromiseEvent(t.deps, updated('1001', [dueChange('2027-01-05', '2027-01-08')]))).toBe('recorded');
    expect(await recordPromiseEvent(t.deps, updated('1001', [dueChange('2027-01-08', '2027-01-12')]))).toBe('unchanged');
    expect(await t.ledger()).toEqual([{ issue_id: '1001', first_promised: '2027-01-05', resolved_on: null }]);
  });

  it('a request that had no due date: its first promise is the first one it gets', async () => {
    const t = setup();
    await t.seed();
    await recordPromiseEvent(t.deps, updated('1001', [dueChange(null, '2027-01-09')]));
    expect(await t.ledger()).toEqual([{ issue_id: '1001', first_promised: '2027-01-09', resolved_on: null }]);
  });

  it("resolving records the day, in the desk's time zone, against the promise the desk had (no earlier change seen)", async () => {
    // Resolved at 20:30 UTC on Wednesday: already Thursday in Kolkata.
    const t = setup({ timeZone: 'Asia/Kolkata' });
    await t.seed();
    expect(await recordPromiseEvent(t.deps, updated('1001', [resolution('10000')]))).toBe('recorded');
    expect(await t.ledger()).toEqual([{ issue_id: '1001', first_promised: '2027-01-05', resolved_on: '2027-01-07' }]);
    // Reopened: open again, the first promise kept.
    expect(await recordPromiseEvent(t.deps, updated('1001', [resolution(null)]))).toBe('recorded');
    expect(await t.ledger()).toEqual([{ issue_id: '1001', first_promised: '2027-01-05', resolved_on: null }]);
  });

  it('a desk on a frozen clock (the sample desk) records the resolution on its own day', async () => {
    const t = setup({ frozen: '2027-01-04' });
    await t.seed();
    await recordPromiseEvent(t.deps, updated('1001', [resolution('10000')]));
    expect(await t.ledger()).toEqual([{ issue_id: '1001', first_promised: '2027-01-05', resolved_on: '2027-01-04' }]);
  });

  it('a promise the lead set by hand is not replaced by a Jira due date change', async () => {
    const t = setup({ promiseSource: 'manual' });
    await t.seed();
    expect(await recordPromiseEvent(t.deps, updated('1001', [dueChange('2027-01-05', '2027-01-08')]))).toBe('unchanged');
    expect(await t.ledger()).toEqual([]);
  });

  it('a request on no desk, or only on a removed sample desk, records nothing', async () => {
    const none = setup();
    expect(await recordPromiseEvent(none.deps, updated('1001', [resolution('10000')]))).toBe('not-on-desk');
    const removed = setup({ detached: true });
    await removed.seed();
    expect(await recordPromiseEvent(removed.deps, updated('1001', [resolution('10000')]))).toBe('not-on-desk');
    expect(await removed.ledger()).toEqual([]);
  });

  it('Jira refusing the read is logged and dropped; a server error is thrown so the event can be tried again', async () => {
    const t = setup();
    await t.seed();
    t.resolved.status = 404;
    expect(await recordPromiseEvent(t.deps, updated('1001', [resolution('10000')]))).toBe('skipped');
    t.resolved.status = 503;
    await expect(recordPromiseEvent(t.deps, updated('1001', [resolution('10000')]))).rejects.toThrow();
    expect(await t.ledger()).toEqual([]);
  });

  it("a resolution Jira reports without a date is taken as resolved today, in the desk's zone", async () => {
    const t = setup();
    await t.seed();
    t.resolved.at = null;
    await recordPromiseEvent(t.deps, updated('1001', [resolution('10000')]));
    expect(await t.ledger()).toEqual([{ issue_id: '1001', first_promised: '2027-01-05', resolved_on: '2027-01-06' }]);
  });
});
