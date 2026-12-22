/**
 * Coord's fresh-eyes review of the storage setup through the queue (L1's 2099be9).
 * Verify: `npm test -- setup-review`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it, vi } from 'vitest';
import { MAX_MIGRATE_REQUEUES, runMigrateJob } from '../../src/handlers/consumer';
import { migrate, type TriggerWiring } from '../../src/handlers/triggers';
import { mirrorConcurrencyKey } from '../../src/services/decisions/queue';
import { SAMPLE_CONCURRENCY_KEY } from '../../src/services/sample/service';
import { isStuck, LOCK_MINUTES, MIGRATE_CONCURRENCY_KEY, readiness, SETUP_STUCK_MINUTES, sqlSetupMarker, withStore, type MigrationRunnerLike, type SetupMarker } from '../../src/store/migrations';
import { gatedTool } from '../../src/handlers/actions';
import { MIGRATIONS } from '../../src/store/schema';
import { createMemoryLock } from '../mocks/memory-tables';

/** Forge SQL as a site sees it: at most `budget` DDL statements a minute, then "too many requests". */
function throttledRunner(budget: number, options: { poison?: string } = {}) {
  const done = new Set<string>();
  let used = 0;
  const queued: Array<{ name: string }> = [];
  const runner: MigrationRunnerLike & { newMinute(): void; done: Set<string> } = {
    done,
    newMinute: () => {
      used = 0;
    },
    enqueue(name) {
      queued.push({ name });
      return runner;
    },
    async run() {
      const ran: string[] = [];
      try {
        for (const { name } of queued) {
          if (done.has(name)) continue;
          if (name === options.poison) throw new Error(`migration ${name} failed: bad statement`);
          if (used >= budget) throw Object.assign(new Error('Too many requests'), { responseDetails: { status: 429 } });
          used += 1;
          done.add(name);
          ran.push(name);
        }
        return ran;
      } finally {
        queued.length = 0;
      }
    },
    async list() {
      return [...done].map((name) => ({ name }));
    },
  };
  return runner;
}

const wiringFor = (runner: MigrationRunnerLike, lock = createMemoryLock()): TriggerWiring => ({ migrations: async () => ({ runner, lock }) });

describe('the storage setup through the queue: review of 2099be9', () => {
  it('a run reports whether it made progress, not only whether the store is ready', async () => {
    const runner = throttledRunner(25);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    expect(await migrate(wiringFor(runner), 'queued')).toEqual({ ready: false, progressed: true });
    // Same minute: the budget is spent, so this run moves nothing.
    expect(await migrate(wiringFor(runner), 'queued')).toEqual({ ready: false, progressed: false });
    // Each new minute moves the chain on, until it is done (51 statements at 25 a minute: three minutes).
    runner.newMinute();
    let last = await migrate(wiringFor(runner), 'queued');
    while (!last.ready) {
      expect(last).toEqual({ ready: false, progressed: true });
      runner.newMinute();
      last = await migrate(wiringFor(runner), 'queued');
    }
    expect(last).toEqual({ ready: true, progressed: true });
  });

  it('only a run that made progress pushes itself again: extra jobs from screens polling stop, so chains never pile up', async () => {
    const requeue = vi.fn(async () => undefined);
    await runMigrateJob({ kind: 'migrate' }, async () => ({ ready: false, progressed: true }), requeue);
    expect(requeue).toHaveBeenCalledTimes(1);
    requeue.mockClear();
    // A second job in the same minute (a screen polled): nothing moved, so it ends here.
    await runMigrateJob({ kind: 'migrate' }, async () => ({ ready: false, progressed: false }), requeue);
    expect(requeue).not.toHaveBeenCalled();
  });

  it('44 statements under a 25-a-minute limit finish in two minutes, with ten screens polling meanwhile, and no chain is left over', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const runner = throttledRunner(25);
    const lock = createMemoryLock();
    const queue: Array<{ kind: 'migrate'; requeues?: number }> = [];
    // The first screen, then ten more polls, all in the first minute.
    for (let poll = 0; poll < 11; poll += 1) queue.push({ kind: 'migrate' });
    let minute = 0;
    let jobs = 0;
    while (queue.length > 0 && minute < 30) {
      const due = queue.splice(0, queue.length);
      for (const job of due) {
        jobs += 1;
        await runMigrateJob(job, () => migrate(wiringFor(runner, lock), 'queued'), async (next) => void queue.push(next));
      }
      minute += 1;
      runner.newMinute();
    }
    expect(runner.done.size).toBe(MIGRATIONS.length);
    expect(minute).toBeLessThanOrEqual(3);
    expect(queue).toEqual([]);
    expect(jobs).toBeLessThanOrEqual(11 + 2);
  });

  it('a migration that always fails is tried once per job, never in a loop, and the store says it is not ready', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const runner = throttledRunner(100, { poison: MIGRATIONS[3].name });
    const requeue = vi.fn(async () => undefined);
    // The first job gets as far as the bad statement: progress, so one retry is queued.
    await runMigrateJob({ kind: 'migrate' }, () => migrate(wiringFor(runner), 'queued'), requeue);
    expect(requeue).toHaveBeenCalledTimes(1);
    requeue.mockClear();
    // The retry moves nothing: the chain ends; the daily run and the next request try again.
    await runMigrateJob({ kind: 'migrate', requeues: 1 }, () => migrate(wiringFor(runner), 'queued'), requeue);
    expect(requeue).not.toHaveBeenCalled();
    expect(MAX_MIGRATE_REQUEUES).toBeGreaterThan(0);
  });

  it('the lock outlives any run that holds it: it lasts as long as the consumer may run, so it is never taken from a live run', () => {
    const manifest = parse(readFileSync(join(__dirname, '..', '..', 'manifest.yml'), 'utf8')) as { modules: { consumer: Array<{ function: string }>; function: Array<{ key: string; timeoutSeconds?: number }> } };
    const consumerFunction = manifest.modules.consumer[0].function;
    const timeout = manifest.modules.function.find((fn) => fn.key === consumerFunction)?.timeoutSeconds ?? 25;
    expect(LOCK_MINUTES * 60).toBeGreaterThanOrEqual(timeout);
  });

  it("the setup, the sample space and each desk's mirror use separate concurrency keys, so a long setup never holds up a desk's mirror jobs", () => {
    const keys = [MIGRATE_CONCURRENCY_KEY, SAMPLE_CONCURRENCY_KEY, mirrorConcurrencyKey('desk-1'), mirrorConcurrencyKey('desk-2')];
    expect(new Set(keys).size).toBe(keys.length);
    expect(mirrorConcurrencyKey('migrate')).not.toBe(MIGRATE_CONCURRENCY_KEY);
  });
});

describe('a setup that never finishes (coord: tools after 15 minutes, and the admin page)', () => {
  const runnerWith = (done: Array<{ name: string; migratedAt: string }>): MigrationRunnerLike => ({
    enqueue: () => undefined,
    run: async () => [],
    list: async () => done,
  });
  const firstTwenty = (at: string) => MIGRATIONS.slice(0, 20).map((migration) => ({ name: migration.name, migratedAt: at }));

  it('readiness says when the setup started: the first migration that ran', async () => {
    const state = await readiness(runnerWith(firstTwenty('2027-01-04T09:00:00.000Z')));
    expect(state).toMatchObject({ ready: false, startedAt: '2027-01-04T09:00:00.000Z' });
    expect((await readiness(runnerWith([]))).startedAt).toBeNull();
  });

  it('"setting up" carries the progress, and says stuck only after 15 minutes', async () => {
    const early = await withStore(async () => 'work', async () => undefined, async () => readiness(runnerWith(firstTwenty(new Date(Date.now() - 5 * 60_000).toISOString()))));
    expect(early).toMatchObject({ ok: false, error: { code: 'SETTING_UP', details: { progress: { done: 20, total: MIGRATIONS.length, stuck: false } } } });
    const late = await withStore(async () => 'work', async () => undefined, async () => readiness(runnerWith(firstTwenty(new Date(Date.now() - 16 * 60_000).toISOString()))));
    expect(late).toMatchObject({ ok: false, error: { code: 'SETTING_UP', details: { progress: { done: 20, total: MIGRATIONS.length, stuck: true } } } });
    expect(SETUP_STUCK_MINUTES).toBe(15);
  });

  it('a tool says to ask a Jira admin once the setup has been stuck for 15 minutes', async () => {
    const stuck = gatedTool('list-desk', async () => {
      throw new Error('not built while setting up');
    }, { ready: () => readiness(runnerWith(firstTwenty(new Date(Date.now() - 20 * 60_000).toISOString()))), start: async () => undefined });
    expect(await stuck({ spaceKey: 'DESK' }, { principal: { accountId: 'lead-1' } })).toEqual({
      error: { code: 'SETTING_UP', message: "Honest Queue is still setting up. If this lasts more than 15 minutes, ask your Jira admin to open Honest Queue's admin page." },
    });
    const fresh = gatedTool('list-desk', async () => {
      throw new Error('not built while setting up');
    }, { ready: () => readiness(runnerWith([])), start: async () => undefined });
    expect(await fresh({ spaceKey: 'DESK' }, { principal: { accountId: 'lead-1' } })).toEqual({ error: { code: 'SETTING_UP', message: 'Honest Queue is setting up; try again in 2 to 3 minutes.' } });
  });
});

describe("a setup is stuck after 15 minutes of THIS setup, not since the first install (coord, 14 Dec)", () => {
  const runnerWith = (done: Array<{ name: string; migratedAt: string }>): MigrationRunnerLike => ({
    enqueue: () => undefined,
    run: async () => [],
    list: async () => done,
  });
  /** The marker as the store keeps it: which pending set, and when it was first seen. */
  function memoryMarker(clock: { now: string }): SetupMarker & { row: { key: string; since: string } | null } {
    const marker = {
      row: null as { key: string; since: string } | null,
      async since(key: string) {
        if (marker.row === null || marker.row.key !== key) marker.row = { key, since: clock.now };
        return marker.row.since;
      },
      async clear() {
        marker.row = null;
      },
    };
    return marker;
  }
  const longAgo = '2026-12-01T09:00:00.000Z';
  const allBut = (n: number) => MIGRATIONS.slice(0, MIGRATIONS.length - n).map((migration) => ({ name: migration.name, migratedAt: longAgo }));

  it('an upgrade with new steps is not stuck the moment it is deployed; it is after 15 minutes of waiting on them', async () => {
    const clock = { now: '2027-01-04T09:00:00.000Z' };
    const marker = memoryMarker(clock);
    const first = await readiness(runnerWith(allBut(1)), MIGRATIONS, marker);
    expect(first).toMatchObject({ ready: false, startedAt: '2027-01-04T09:00:00.000Z' });
    expect(isStuck(first, Date.parse('2027-01-04T09:05:00.000Z'))).toBe(false);
    clock.now = '2027-01-04T09:16:00.000Z';
    const later = await readiness(runnerWith(allBut(1)), MIGRATIONS, marker);
    expect(later.startedAt).toBe('2027-01-04T09:00:00.000Z');
    expect(isStuck(later, Date.parse('2027-01-04T09:16:00.000Z'))).toBe(true);
  });

  it('a different set of pending steps (another deploy) starts its own clock; once ready nothing is dated', async () => {
    const clock = { now: '2027-01-04T09:00:00.000Z' };
    const marker = memoryMarker(clock);
    await readiness(runnerWith(allBut(1)), MIGRATIONS, marker);
    clock.now = '2027-01-05T10:00:00.000Z';
    expect((await readiness(runnerWith(allBut(2)), MIGRATIONS, marker)).startedAt).toBe('2027-01-05T10:00:00.000Z');
    expect(await readiness(runnerWith(allBut(0)), MIGRATIONS, marker)).toMatchObject({ ready: true, startedAt: null });
  });

  it('a marker that fails never stops the app: readiness still answers, just without a start time', async () => {
    const broken: SetupMarker = {
      since: async () => {
        throw new Error('the database said no');
      },
      clear: async () => undefined,
    };
    expect(await readiness(runnerWith(allBut(1)), MIGRATIONS, broken)).toMatchObject({ ready: false, startedAt: null });
  });

  it('the marker in Forge SQL is a row of store_lock, written once per pending set and read back after, with no DDL', async () => {
    const rows = new Map<string, { owner: string; expires_at: string }>();
    let tableExists = false;
    const runner = {
      async execute(sql: string, params: unknown[] = []) {
        if (!tableExists) throw Object.assign(new Error('no table'), { code: 'SQL_EXECUTION_ERROR', context: { debug: { code: 'ER_NO_SUCH_TABLE', errno: 1146 } } });
        if (sql.startsWith('SELECT')) {
          const row = rows.get(String(params[0]));
          return { rows: row ? [{ owner: row.owner, expires_at: row.expires_at }] : [] };
        }
        if (sql.startsWith('INSERT')) {
          if (rows.has(String(params[0]))) throw Object.assign(new Error('dup'), { code: 'SQL_EXECUTION_ERROR', context: { debug: { code: 'ER_DUP_ENTRY', errno: 1062, message: "Duplicate entry 'x' for key 'PRIMARY'" } } });
          rows.set(String(params[0]), { owner: String(params[1]), expires_at: String(params[2]) });
          return { rows: [] };
        }
        if (sql.startsWith('DELETE')) {
          rows.delete(String(params[0]));
          return { rows: [] };
        }
        throw new Error(sql);
      },
    };
    let now = '2027-01-04T09:00:00.000Z';
    const marker = sqlSetupMarker(runner as never, () => now);
    // Before any setup has run, the lock's table doesn't exist yet: no DDL here, just "now".
    expect(await marker.since('pending-a')).toBe('2027-01-04T09:00:00.000Z');
    tableExists = true;
    const since = await marker.since('pending-a');
    expect(Date.parse(since)).toBe(Date.parse('2027-01-04T09:00:00.000Z'));
    now = '2027-01-04T09:20:00.000Z';
    expect(Date.parse(await marker.since('pending-a'))).toBe(Date.parse('2027-01-04T09:00:00.000Z'));
    expect(Date.parse(await marker.since('pending-b'))).toBe(Date.parse('2027-01-04T09:20:00.000Z'));
    await marker.clear();
    expect(rows.size).toBe(0);
  });
});
