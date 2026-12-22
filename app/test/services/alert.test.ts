/**
 * Wave 2, A: the proactive rush alert. When a request on a desk gets a new due date or priority, the
 * app works out what taking it now would do to everyone else and posts one internal note, keyed by
 * its inputs, so a retry, a duplicate job or a race never posts twice.
 */
import { describe, expect, it } from 'vitest';
import { alertConcurrencyKey, alertImpactWords, alertLines, queueAlert, runAlert, weighTakenNow, type AlertJob } from '../../src/services/alert/service';
import { loadDesk } from '../../src/services/desk/store';
import { rushSignal } from '../../src/services/alert/rules';
import { desk, setup, unwrap } from './rush-fixture';

const dueChange = (issueId: string, to: string) => ({
  eventType: 'avi:jira:updated:issue',
  issue: { id: issueId },
  changelog: { items: [{ field: 'duedate', fieldId: 'duedate', from: '2027-01-08', to, fromString: null, toString: null }] },
});

describe('which Jira events are a rush signal', () => {
  it('a new request, or a changed due date or priority; nothing else', () => {
    expect(rushSignal({ eventType: 'avi:jira:created:issue', issue: { id: '1' } })).toEqual({ issueId: '1', changed: ['created'] });
    expect(rushSignal(dueChange('1', '2027-01-05'))).toEqual({ issueId: '1', changed: ['due date'] });
    expect(rushSignal({ eventType: 'avi:jira:updated:issue', issue: { id: '1' }, changelog: { items: [{ field: 'priority', fieldId: 'priority' }] } })).toEqual({ issueId: '1', changed: ['priority'] });
    expect(rushSignal({ eventType: 'avi:jira:updated:issue', issue: { id: '1' }, changelog: { items: [{ field: 'summary', fieldId: 'summary' }] } })).toBeNull();
    expect(rushSignal({ eventType: 'avi:jira:deleted:issue', issue: { id: '1' } })).toBeNull();
    expect(rushSignal({ eventType: 'avi:jira:updated:issue' })).toBeNull();
  });
});

describe('proactive rush alert (wave 2, A)', () => {
  it('queues one job, one at a time per request, only for a request on a live desk', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    expect(await queueAlert(t.deps, dueChange('1009', '2027-01-05'))).toBe(true);
    expect(t.queued).toEqual([{ job: { kind: 'rush-alert', deskId, issueId: '1009', changed: ['due date'] }, concurrencyKey: alertConcurrencyKey('1009') }]);
    expect(await queueAlert(t.deps, dueChange('7777', '2027-01-05'))).toBe(false);
    expect(await queueAlert(t.deps, { eventType: 'avi:jira:updated:issue', issue: { id: '1009' }, changelog: { items: [{ field: 'summary' }] } })).toBe(false);
    // A desk Remove sample data detached never alerts.
    await t.db.desks.update({ desk_id: deskId }, { project_id: `removed-${deskId.slice(-20)}` });
    expect(await queueAlert(t.deps, dueChange('1009', '2027-01-05'))).toBe(false);
  });

  it('posts one internal note with what taking it now would do, in plain words', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const outcome = await runAlert(t.deps, { kind: 'rush-alert', deskId, issueId: '1009', changed: ['due date'] });
    expect(outcome).toBe('posted');
    const [note] = t.notes('DESK-9');
    expect(t.notes('DESK-9')).toHaveLength(1);
    expect(note).toContain('due date changed');
    expect(note).toContain('At the top');
    expect(note).toContain('DESK-1');
    expect(note).toContain('Only a desk lead can decide');
    expect(note).toContain('honest-queue-alert');
    // An internal note: never shown to the customer.
    const posted = t.jira.calls.find((call) => call.method === 'POST' && /\/comment$/.test(call.path))!;
    expect(posted.body).toMatchObject({ properties: [{ key: 'sd.public.comment', value: { internal: true } }] });
  });

  it('a retry with the same inputs never posts again, even when the first reply was lost', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const job: AlertJob = { kind: 'rush-alert', deskId, issueId: '1009', changed: ['due date'] };
    t.lose.commentReply = true; // Jira saved the note but the reply never came back
    await runAlert(t.deps, job);
    expect(await runAlert(t.deps, job)).toBe('already-posted');
    expect(await runAlert(t.deps, job)).toBe('already-posted');
    expect(t.notes('DESK-9')).toHaveLength(1);
  });

  it('two jobs for the same change, run one after the other as the queue runs them, post once', async () => {
    const t = setup();
    await desk(t);
    await queueAlert(t.deps, dueChange('1009', '2027-01-05'));
    await queueAlert(t.deps, dueChange('1009', '2027-01-05'));
    expect(new Set(t.queued.map((entry) => entry.concurrencyKey)).size).toBe(1);
    for (const { job } of t.queued) await runAlert(t.deps, job);
    expect(t.notes('DESK-9')).toHaveLength(1);
  });

  it('a new due date is a new input: one more note, and only one', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const job: AlertJob = { kind: 'rush-alert', deskId, issueId: '1009', changed: ['due date'] };
    await runAlert(t.deps, job);
    t.issues.find((issue) => issue.id === '1009')!.duedate = '2027-01-04';
    t.advance(31); // past the cooldown
    expect(await runAlert(t.deps, job)).toBe('posted');
    expect(await runAlert(t.deps, job)).toBe('already-posted');
    expect(t.notes('DESK-9')).toHaveLength(2);
  });

  it('a request with no sizes yet waits for its steps instead of guessing', async () => {
    const t = setup();
    const { deskId } = await desk(t, false);
    expect(await runAlert(t.deps, { kind: 'rush-alert', deskId, issueId: '1009', changed: ['created'] })).toBe('waiting');
    expect(t.notes('DESK-9')).toHaveLength(0);
  });

  it("names no request the desk's agents might not be allowed to see", async () => {
    const t = setup();
    const { deskId } = await desk(t);
    t.issues.find((issue) => issue.id === '1001')!.restricted = true;
    await runAlert(t.deps, { kind: 'rush-alert', deskId, issueId: '1009', changed: ['priority'] });
    const [note] = t.notes('DESK-9');
    expect(note).not.toContain('DESK-1');
    expect(note).not.toContain('Globex');
    expect(note).toContain('a restricted request');
    expect(note).toContain('DESK-2');
  });

  it('a request already in the queue whose priority rose is weighed as if taken now at the top', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    expect(await runAlert(t.deps, { kind: 'rush-alert', deskId, issueId: '1002', changed: ['priority'] })).toBe('posted');
    const [note] = t.notes('DESK-2');
    expect(note).toContain('priority changed');
    expect(note).toContain('DESK-1');
  });

  it('a request that left the desk, or a removed desk, posts nothing', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    expect(await runAlert(t.deps, { kind: 'rush-alert', deskId, issueId: '4040', changed: ['priority'] })).toBe('not-on-desk');
    await t.db.desks.update({ desk_id: deskId }, { project_id: `removed-${deskId.slice(-20)}` });
    expect(await runAlert(t.deps, { kind: 'rush-alert', deskId, issueId: '1009', changed: ['priority'] })).toBe('not-on-desk');
    expect(t.notes('DESK-9')).toHaveLength(0);
  });

  describe("coord's review of A (13 Dec)", () => {
    it('(1) names only requests in the rush\'s own space with no security level', async () => {
      const t = setup();
      // A desk only ever reads requests in its own space (second final review, 5.1 #1), so HR-12 is
      // on the desk from before it moved to another space, and the desk hasn't read Jira since.
      t.issues.splice(1, 0, { id: '2012', key: 'HR-12', summary: 'Salary dispute', duedate: '2027-01-05', priority: 'Medium' });
      const { deskId } = await desk(t, true, ['1001', '2012', '1002']);
      t.issues.find((issue) => issue.id === '2012')!.projectId = '20000';
      expect(await runAlert(t.deps, { kind: 'rush-alert', deskId, issueId: '1009', changed: ['priority'] })).toBe('posted');
      const [note] = t.notes('DESK-9');
      expect(note).not.toContain('HR-12');
      expect(note).not.toContain('Salary');
      expect(note).toContain('a request in another space');
      expect(note).toContain('DESK-1');
    });

    it('(2) skips a rush outside a service space: no note', async () => {
      const t = setup();
      const { deskId } = await desk(t);
      t.issues.find((issue) => issue.id === '1009')!.projectType = 'software';
      expect(await runAlert(t.deps, { kind: 'rush-alert', deskId, issueId: '1009', changed: ['priority'] })).toBe('skipped');
      expect(t.notes('DESK-9')).toHaveLength(0);
    });

    it('(3) at most one note per request per 30 minutes; a change inside the window waits, then posts the latest', async () => {
      const t = setup();
      const { deskId } = await desk(t);
      const job: AlertJob = { kind: 'rush-alert', deskId, issueId: '1009', changed: ['due date'] };
      expect(await runAlert(t.deps, job)).toBe('posted');
      t.issues.find((issue) => issue.id === '1009')!.duedate = '2027-01-04';
      t.advance(5);
      expect(await runAlert(t.deps, job)).toBe('cooling-down');
      expect(t.notes('DESK-9')).toHaveLength(1);
      // Pushed again for later, under the same per-request key, never past Forge's 15-minute delay.
      const again = t.queued.at(-1)!;
      expect(again).toMatchObject({ job, concurrencyKey: alertConcurrencyKey('1009') });
      expect(again.delaySeconds).toBeGreaterThan(0);
      expect(again.delaySeconds).toBeLessThanOrEqual(900);
      t.advance(26);
      expect(await runAlert(t.deps, job)).toBe('posted');
      expect(t.notes('DESK-9')[1]).toContain('Mon 4 Jan');
    });

    it('(3) a desk change that leaves this request\'s offers alone is not a new input', async () => {
      const t = setup();
      const { deskId } = await desk(t);
      const job: AlertJob = { kind: 'rush-alert', deskId, issueId: '1009', changed: ['priority'] };
      await runAlert(t.deps, job);
      unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-holiday', date: '2027-03-01', name: 'Far away' }] }));
      t.advance(31);
      expect(await runAlert(t.deps, job)).toBe('already-posted');
      expect(t.notes('DESK-9')).toHaveLength(1);
    });

    it('(4) a refusal from Jira (403, 404, 400) is dropped, not retried; a server error is retried', async () => {
      const t = setup();
      const { deskId } = await desk(t);
      const job: AlertJob = { kind: 'rush-alert', deskId, issueId: '1009', changed: ['priority'] };
      for (const status of [403, 404, 400]) {
        t.lose.commentStatus = status;
        await expect(runAlert(t.deps, job)).resolves.toBe('skipped');
      }
      t.lose.commentStatus = 500;
      await expect(runAlert(t.deps, job)).rejects.toThrow();
    });

    it('(nit) posts to the issue ID, not the stored key', async () => {
      const t = setup();
      const { deskId } = await desk(t);
      await runAlert(t.deps, { kind: 'rush-alert', deskId, issueId: '1009', changed: ['priority'] });
      expect(t.jira.calls.some((call) => call.method === 'POST' && call.path === '/rest/api/3/issue/1009/comment')).toBe(true);
    });
  });

  describe('the fairest place (F, merged 14 Dec)', () => {
    it('adds one line with the fairest place, its finish date, and no names', async () => {
      const t = setup();
      t.issues.find((issue) => issue.id === '1001')!.duedate = '2027-01-04';
      const { deskId } = await desk(t);
      expect(await runAlert(t.deps, { kind: 'rush-alert', deskId, issueId: '1009', changed: ['priority'] })).toBe('posted');
      const [note] = t.notes('DESK-9');
      const line = /- (Fairest place: [^"\\]*?) It would finish ([A-Z][a-z]{2} \d{1,2} [A-Z][a-z]{2})\./.exec(note);
      expect(line, note).not.toBeNull();
      expect(line![1]).toMatch(/^Fairest place: \d+(st|nd|rd|th)\. (Nobody newly late|1 request newly late|\d+ requests newly late)\.$/);
      expect(line![1]).not.toMatch(/DESK-|Globex|Initech/);
      // The highest-safe-place line is never used for the fairest offer.
      expect(note.match(/the highest where nobody newly misses a promise/g)?.length ?? 0).toBeLessThanOrEqual(1);
    });
  });
});

describe('final review R-D: the alert says what really happens to each promise', () => {
  const impact = (request: string, over: Record<string, unknown>) => ({
    request,
    finishBefore: '2027-01-05',
    finishAfter: '2027-01-07',
    promisedDate: '2027-01-08',
    lateBefore: false,
    lateAfter: false,
    newlyLate: false,
    workingDaysLater: 2,
    statusBefore: 'firm',
    statusAfter: 'firm',
    firstDivergence: null,
    ...over,
  });
  const comparison = (impacts: unknown[]) =>
    ({
      offers: [
        {
          offerId: 'offer-1',
          placement: { kind: 'top' },
          outcome: 'placed',
          position: 0,
          rush: { id: 'r', status: 'firm', finish: '2027-01-04', late: false },
          impacts,
          newlyLate: [],
        },
      ],
    }) as unknown as Parameters<typeof alertLines>[0]['comparison'];

  it('an already-late request that slips further is not called on time; nor is one with no promise', () => {
    const lines = alertLines({
      changed: [],
      nameOf: (id) => id,
      comparison: comparison([
        impact('LATE-1', { promisedDate: '2027-01-04', lateBefore: true, lateAfter: true }),
        impact('NOPROMISE-2', { promisedDate: null, lateBefore: null, lateAfter: null }),
        impact('FINE-3', {}),
      ]),
    }).join('\n');
    expect(lines).not.toMatch(/LATE-1 would finish later, still on time/);
    expect(lines).toMatch(/LATE-1 is already past its promise and would finish even later/);
    expect(lines).not.toMatch(/NOPROMISE-2[^\n]*on time/);
    expect(lines).toMatch(/NOPROMISE-2 would finish later \(it has no promised date\)/);
    expect(lines).toMatch(/FINE-3 would finish later, still on time/);
  });
});

describe("an impact whose finish is not later is worded neutrally (Astra's second review, 4)", () => {
  const base = { newlyLate: false, promisedDate: '2027-01-08', lateBefore: false, lateAfter: false, statusBefore: 'firm', statusAfter: 'firm' } as const;
  it('a later finish still says later', () => {
    expect(alertImpactWords({ ...base, finishBefore: '2027-01-05', finishAfter: '2027-01-06' })).toBe('would finish later, still on time');
  });
  it('an earlier finish says earlier, the same day says only that how sure it is changes, and never "later"', () => {
    expect(alertImpactWords({ ...base, finishBefore: '2027-01-06', finishAfter: '2027-01-05' })).toBe('would finish earlier, on time');
    expect(alertImpactWords({ ...base, finishBefore: '2027-01-06', finishAfter: '2027-01-06', statusAfter: 'uncertain' })).toBe('would keep its date, but that date could change');
    expect(alertImpactWords({ ...base, finishBefore: '2027-01-06', finishAfter: '2027-01-06', statusBefore: 'uncertain' })).toBe('would keep its date, now a sure one');
    expect(alertImpactWords({ ...base, finishBefore: '2027-01-06', finishAfter: null, lateAfter: null })).toBe('would have no date yet');
    expect(alertImpactWords({ ...base, finishBefore: null, finishAfter: '2027-01-06' })).toBe('would get a date, on time');
  });
  it('a date that could still change is never called "on time", however the finish moves (follow-up review)', () => {
    const unsure = { ...base, statusAfter: 'uncertain' } as const;
    const later = alertImpactWords({ ...unsure, finishBefore: '2027-01-05', finishAfter: '2027-01-06' });
    const earlier = alertImpactWords({ ...unsure, finishBefore: '2027-01-06', finishAfter: '2027-01-05' });
    const gained = alertImpactWords({ ...unsure, finishBefore: null, finishAfter: '2027-01-06' });
    for (const words of [later, earlier, gained]) expect(words).not.toMatch(/on time/);
    expect(later).toBe('would finish later, on a date that could still change');
    expect(earlier).toBe('would finish earlier, on a date that could still change');
    expect(gained).toBe('would get a date, one that could still change');
  });
});

describe("Astra's third review, 3.5 and 3.1: the alert is worked out on the right desk and the right queue", () => {
  it("a rush that moved to another service space posts nothing from its old desk", async () => {
    const t = setup();
    const { deskId } = await desk(t);
    // Moved to another service space; the old desk hasn't read Jira since.
    t.issues.find((issue) => issue.id === '1009')!.projectId = '20000';
    expect(await runAlert(t.deps, { kind: 'rush-alert', deskId, issueId: '1009', changed: ['priority'] })).toBe('not-on-desk');
    expect(t.notes('DESK-9')).toHaveLength(0);
  });

  it("a placed request weighed on Tuesday keeps Monday's work: at the top it finishes Tuesday, not Wednesday", async () => {
    const t = setup();
    for (const [id, due] of [['1001', '2027-01-15'], ['1002', null], ['1009', '2027-01-15']] as const) t.issues.find((issue) => issue.id === id)!.duedate = due;
    const { deskId } = unwrap(await t.call('createDesk', { projectId: '10000' }));
    unwrap(await t.call('syncDesk', { deskId }));
    const [team] = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }] })).createdIds as string[];
    const [ana] = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-reviewer', team, displayName: 'Ana', accountId: null }] })).createdIds as string[];
    unwrap(
      await t.call('editDesk', {
        deskId,
        edits: [
          { kind: 'set-steps', request: '1009', steps: [{ team, days: 2, reviewer: ana }] },
          { kind: 'set-steps', request: '1001', steps: [{ team, days: 1, reviewer: ana }] },
        ],
      }),
    );
    // DESK-9 (two days) first, DESK-1 (one day) after it, both placed on Monday.
    for (const id of ['1009', '1001']) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
    t.advance(24 * 60); // Tuesday 5 Jan
    const loaded = await loadDesk(t.db, { deskId });
    if (loaded.kind !== 'desk') throw new Error('no desk');
    const { built } = weighTakenNow(loaded.state, '1009', '2027-01-15', t.deps.now());
    if (built.kind !== 'built') throw new Error(built.kind);
    const top = built.comparison.offers.find((offer) => offer.placement.kind === 'top');
    expect(top?.rush?.finish).toBe('2027-01-05');
  });
});
