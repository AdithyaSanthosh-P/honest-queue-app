/**
 * The mirror consumer (T-501 wiring of T-206): delivers a job, pushes it again with a growing
 * delay while writes are owed, never throws for owed writes, and lets storage failures through
 * to Forge's retry.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const deliver = vi.hoisted(() => vi.fn());
vi.mock('../../src/services/decisions/mirror', async (original) => ({
  ...(await original<typeof import('../../src/services/decisions/mirror')>()),
  deliverMirror: deliver,
}));

import { consume, delayFor, MAX_DELAY_SECONDS, MAX_MIGRATE_REQUEUES, MAX_REQUEUES, runMigrateJob, type ConsumerWiring } from '../../src/handlers/consumer';

const outcome = (pending: number) => ({ done: 1, failed: 0, pending });

function wiring(requeue = vi.fn(async () => undefined), space = vi.fn(async () => undefined), migrate = vi.fn(async () => undefined), alert = vi.fn(async () => undefined)): ConsumerWiring & { requeue: typeof requeue; space: typeof space; migrate: typeof migrate; alert: typeof alert } {
  return { deps: async () => ({}) as never, requeue, space, migrate, alert };
}

describe('mirror consumer (T-501, T-206)', () => {
  beforeEach(() => {
    deliver.mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('delivers the job and stops when nothing is owed', async () => {
    deliver.mockResolvedValue(outcome(0));
    const w = wiring();
    await consume(w, { body: { deskId: 'desk-1', revision: 3 } });
    expect(deliver).toHaveBeenCalledWith(expect.anything(), { deskId: 'desk-1', revision: 3 });
    expect(w.requeue).not.toHaveBeenCalled();
  });

  it('pushes the same job again with a delay while writes are owed, and does not throw', async () => {
    deliver.mockResolvedValue(outcome(2));
    const w = wiring();
    await expect(consume(w, { body: { deskId: 'desk-1', revision: 3, requeues: 1 } })).resolves.toMatchObject({ pending: 2 });
    expect(w.requeue).toHaveBeenCalledWith({ deskId: 'desk-1', revision: 3, requeues: 2 }, 120);
  });

  it('gives the daily run the job after the last re-push', async () => {
    deliver.mockResolvedValue(outcome(1));
    const w = wiring();
    await consume(w, { body: { deskId: 'desk-1', revision: 3, requeues: MAX_REQUEUES } });
    expect(w.requeue).not.toHaveBeenCalled();
  });

  it('a failed re-push is logged, not thrown', async () => {
    deliver.mockResolvedValue(outcome(1));
    const w = wiring(vi.fn(async () => { throw new Error('queue down'); }));
    await expect(consume(w, { body: { deskId: 'desk-1', revision: 3 } })).resolves.toMatchObject({ pending: 1 });
  });

  it('a storage failure is thrown, so Forge retries the job', async () => {
    deliver.mockRejectedValue(new Error('table missing'));
    await expect(consume(wiring(), { body: { deskId: 'desk-1', revision: 3 } })).rejects.toThrow('table missing');
  });

  it('drops a malformed job without touching storage', async () => {
    for (const body of [undefined, {}, { deskId: '', revision: 1 }, { deskId: 'd', revision: 1.5 }, { deskId: 'd', revision: '2' }]) {
      await expect(consume(wiring(), { body })).resolves.toBeNull();
    }
    expect(deliver).not.toHaveBeenCalled();
  });

  it("hands a sample-space job to the sample desk, not the mirror (T-208)", async () => {
    const w = wiring();
    const job = { kind: 'sample-space', runId: 'run-1', leadAccountId: 'acc-1' };
    await expect(consume(w, { body: job })).resolves.toBeNull();
    expect(w.space).toHaveBeenCalledWith(job);
    expect(deliver).not.toHaveBeenCalled();
    // Without a lead or a run, it isn't a space job, and it isn't a mirror job either.
    await consume(w, { body: { kind: 'sample-space', runId: 'run-1' } });
    expect(w.space).toHaveBeenCalledOnce();
  });

  it('delays 60 s, then doubles, never past Forge’s 15 minutes', () => {
    expect([0, 1, 2, 3, 4, 10].map(delayFor)).toEqual([60, 120, 240, 480, 900, 900]);
    expect(MAX_DELAY_SECONDS).toBe(900);
  });

  describe('storage setup jobs (found on the demo site, 13 Dec)', () => {
    it('hands a migrate job to the storage setup, not the mirror', async () => {
      const w = wiring();
      await expect(consume(w, { body: { kind: 'migrate' } })).resolves.toBeNull();
      expect(w.migrate).toHaveBeenCalledWith({ kind: 'migrate' });
      expect(deliver).not.toHaveBeenCalled();
    });

    it('an unfinished setup is pushed again a minute later; a finished one is not', async () => {
      const requeue = vi.fn(async () => undefined);
      await runMigrateJob({ kind: 'migrate', requeues: 2 }, async () => ({ ready: false, progressed: true }), requeue);
      expect(requeue).toHaveBeenCalledWith({ kind: 'migrate', requeues: 3 }, 60);
      requeue.mockClear();
      await runMigrateJob({ kind: 'migrate' }, async () => ({ ready: true, progressed: true }), requeue);
      expect(requeue).not.toHaveBeenCalled();
      await runMigrateJob({ kind: 'migrate', requeues: MAX_MIGRATE_REQUEUES }, async () => ({ ready: false, progressed: true }), requeue);
      expect(requeue).not.toHaveBeenCalled();
    });
  });

  describe('rush alert jobs (wave 2, A)', () => {
    it('hands a well-formed rush-alert job to the alert, not the mirror; drops a malformed one', async () => {
      const w = wiring();
      const job = { kind: 'rush-alert', deskId: 'desk-1', issueId: '1009', changed: ['due date'] };
      await expect(consume(w, { body: job })).resolves.toBeNull();
      expect(w.alert).toHaveBeenCalledWith(job);
      expect(deliver).not.toHaveBeenCalled();
      for (const body of [{ kind: 'rush-alert', deskId: '', issueId: '1', changed: [] }, { kind: 'rush-alert', deskId: 'd', issueId: 'DESK-9', changed: [] }]) {
        await consume(w, { body });
      }
      expect(w.alert).toHaveBeenCalledOnce();
    });

    it('a failing alert throws, so the queue tries again', async () => {
      const w = wiring(undefined, undefined, undefined, vi.fn(async () => { throw new Error('jira down'); }));
      await expect(consume(w, { body: { kind: 'rush-alert', deskId: 'desk-1', issueId: '1009', changed: [] } })).rejects.toThrow('jira down');
    });
  });
});
