/**
 * Running the migration chain, and the lazy "setting up" check (plan T-201, T-005).
 *
 * RULE: NEVER EDIT A SHIPPED MIGRATION. From the first deploy on (development 4.1.0, f1a977c ran
 * v001), a change to a table is a new migration at the end of the chain (v002, v003, ...) that
 * upgrades a database with the old shape. A migration whose name has run is never run again, so
 * an edited one would report "ready" over tables that kept the old shape. The tests pin v001's
 * SQL by hash and check an upgrade from the old v001.
 *
 * Migrations run from the install event, the daily run, and lazily when a read finds a table
 * missing, always through `migrateOnce`, which holds one owned lock per installation. Until every
 * migration in `MIGRATIONS` has run, the store answers `SETTING_UP` with a wait, never a
 * half-ready read (T-005, rule 6).
 */
import { err, type Err, type AppErrorWith, type SettingUpDetails } from '../../shared';
import { MIGRATIONS, type Migration } from './schema';
import { createHash } from 'node:crypto';
import { classifySqlError, fromSqlDateTime, toSqlDateTime, type SqlRunner } from './sql';

/** The parts of `@forge/sql`'s `migrationRunner` this uses, so tests can pass their own. */
export interface MigrationRunnerLike {
  enqueue(name: string, statement: string): unknown;
  run(): Promise<string[]>;
  /** Forge's runner also says when each ran (`migratedAt`, @forge/sql migration.d.ts). */
  list(): Promise<Array<{ name: string; migratedAt?: Date | string }>>;
}

/** How long a caller should wait before asking again while the app sets up. */
export const SETTING_UP_RETRY_SECONDS = 30;

export const SETTING_UP_WORDS = 'Setting up Honest Queue. This takes 2 to 3 minutes the first time. Try again in a moment.';

export type SettingUp = Err<AppErrorWith<'SETTING_UP', SettingUpDetails>>;

export const settingUp = (progress?: SettingUpDetails['progress']): SettingUp =>
  err('SETTING_UP', SETTING_UP_WORDS, { retryAfterSeconds: SETTING_UP_RETRY_SECONDS, ...(progress ? { progress } : {}) });

/** The real runner, loaded only when used. */
export async function forgeMigrationRunner(): Promise<MigrationRunnerLike> {
  const { migrationRunner } = await import('@forge/sql');
  return migrationRunner;
}

/** Runs every migration not yet run, in order; answers the names it ran. */
export async function runMigrations(runner: MigrationRunnerLike, chain: readonly Migration[] = MIGRATIONS): Promise<string[]> {
  for (const migration of chain) runner.enqueue(migration.name, migration.statement);
  return runner.run();
}

export interface Readiness {
  ready: boolean;
  /** Names of migrations not run yet, in chain order. */
  pending: string[];
  /** Every migration that has run, in chain order (for the "report the migration list" check). */
  done: string[];
  /**
   * When this setup started. With a `SetupMarker` (every live caller): when the migrations pending
   * now were first seen pending, so an upgrade isn't "stuck" the moment it is deployed (coord, 14
   * Dec). Without one: when the first migration ran. `null` when there is nothing to date it by.
   */
  startedAt?: string | null;
}

/**
 * Remembers when the migrations pending now were first seen pending. `since(key)` answers the time
 * stored for this pending set, storing now if there is none or the set has changed; `clear()`
 * forgets it once the chain has run.
 */
export interface SetupMarker {
  since(key: string): Promise<string>;
  clear(): Promise<void>;
}

/** A short, fixed-length name for one set of pending migrations. */
const pendingKey = (pending: readonly string[]): string => createHash('sha256').update(pending.join('\n')).digest('hex');

/** A setup still pending this long after its first step is stuck: the admin page says so. */
export const SETUP_STUCK_MINUTES = 15;

/** Whether a setup that has started has been pending longer than `SETUP_STUCK_MINUTES`. */
export function isStuck(state: Readiness, nowMs: number = Date.now()): boolean {
  if (state.ready || !state.startedAt) return false;
  return nowMs - Date.parse(state.startedAt) > SETUP_STUCK_MINUTES * 60_000;
}

/** How far the setup got, for the "setting up" answer. */
export const progressOf = (state: Partial<Readiness> & { ready: boolean }): NonNullable<SettingUpDetails['progress']> => {
  const done = state.done?.length ?? 0;
  return { done, total: done + (state.pending?.length ?? 0), stuck: isStuck({ done: [], pending: [], ...state }) };
};

/** Which migrations have run. A missing migrations table means none have. */
export async function readiness(runner: MigrationRunnerLike, chain: readonly Migration[] = MIGRATIONS, marker?: SetupMarker): Promise<Readiness> {
  let listed: Array<{ name: string; migratedAt?: Date | string }>;
  try {
    listed = await runner.list();
  } catch (error) {
    if (classifySqlError(error).kind !== 'no-table') throw error;
    listed = [];
  }
  const ran = new Set(listed.map((migration) => migration.name));
  const pending = chain.filter((migration) => !ran.has(migration.name)).map((migration) => migration.name);
  const done = chain.filter((migration) => ran.has(migration.name)).map((migration) => migration.name);
  const times = listed
    .map((migration) => (migration.migratedAt instanceof Date ? migration.migratedAt.toISOString() : migration.migratedAt))
    .filter((at): at is string => typeof at === 'string' && !Number.isNaN(Date.parse(at)))
    .sort();
  if (marker !== undefined) {
    // No write once ready: a later deploy's pending set has another key, so an old row never dates it.
    if (pending.length === 0) return { ready: true, pending, done, startedAt: null };
    // The marker only dates the setup: a problem with it must never stop a read (no start time, so not "stuck").
    let startedAt: string | null = null;
    try {
      startedAt = await marker.since(pendingKey(pending));
    } catch (error) {
      console.error('[store] could not date the storage setup:', describeError(error));
    }
    return { ready: false, pending, done, startedAt };
  }
  return { ready: pending.length === 0, pending, done, startedAt: times[0] ?? null };
}

/**
 * Runs `work` against the store once the whole migration chain has run (Codex's review, 3):
 * until then, or when a table turns out to be missing, it answers `SETTING_UP` and starts the
 * migrations. `startMigrations` must not wait for them: it pushes a job, or runs them and ignores
 * the outcome, and the caller retries after the suggested wait. A column added later gets its own
 * migration at the end of the chain, so no read selects it before its `ALTER` has run.
 */
export async function withStore<R>(work: () => Promise<R>, startMigrations: () => void | Promise<void>, ready: () => Promise<Readiness>): Promise<R | SettingUp> {
  // Awaited: a Forge function can be frozen once it answers, so nothing may be left running after
  // the reply. Starting is only a queue push; the queue consumer runs the chain (on-site, 13 Dec).
  const start = async () => {
    try {
      await startMigrations();
    } catch (error) {
      // Best effort; the daily run and the next read try again.
      console.error('[store] could not start the storage setup:', describeError(error));
    }
  };
  try {
    const state = await ready();
    if (!state.ready) {
      await start();
      // With how far it got, so the admin page can show a stuck setup (coord).
      return settingUp(progressOf(state));
    }
    return await work();
  } catch (error) {
    if (classifySqlError(error).kind !== 'no-table') throw error;
    await start();
    return settingUp();
  }
}

/** An error's kind and first words, for logs: SQL errors name tables and columns, never request content. */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const code = (error as { code?: unknown }).code;
  return `${error.name}${typeof code === 'string' ? ` ${code}` : ''}: ${error.message.slice(0, 200)}`;
}

/** The queue job that runs the migration chain in the consumer, which has 15 minutes, not 25 s. */
export interface MigrateJob extends Record<string, unknown> {
  kind: 'migrate';
  requeues?: number;
}

/** One storage setup at a time per site. */
export const MIGRATE_CONCURRENCY_KEY = 'hq-migrate';

/** Puts the storage setup on the app's queue (hq-mirror; the consumer tells jobs apart by `kind`). */
export async function queueMigrations(job: MigrateJob = { kind: 'migrate' }, delayInSeconds?: number): Promise<void> {
  const { Queue } = await import('@forge/events');
  await new Queue({ key: 'hq-mirror' }).push({
    body: job,
    ...(delayInSeconds === undefined ? {} : { delayInSeconds }),
    concurrency: { key: MIGRATE_CONCURRENCY_KEY, limit: 1 },
  });
}

// ---------------------------------------------------------------- one migrator at a time

/** How long a migration run may hold the lock: a queue consumer gets 15 minutes. */
export const LOCK_MINUTES = 15;

/** One lock per installation, so two first loads can't both run the chain (review, 4). */
export interface MigrationLock {
  /** Takes the lock for `owner` if it is free or its holder's time ran out; answers whether it did. */
  take(nowIso: string, owner: string): Promise<boolean>;
  /** Frees the lock only if `owner` still holds it: a stalled run can't free a newer holder's (re-check, B). */
  release(owner: string): Promise<void>;
  held(): Promise<boolean>;
}

export type MigrateOutcome =
  | { kind: 'ran'; names: string[] }
  /** Another run holds the lock, or the DDL limit was reached: try again later. */
  | { kind: 'busy' };

/** The DDL limit (25 statements a minute) answers 429 or says so, also when the SDK wraps it in a `cause` (re-check, C). */
export function isThrottled(error: unknown, depth = 0): boolean {
  const shape = error as { responseDetails?: { status?: unknown }; message?: unknown; cause?: unknown } | null;
  if (shape === null || typeof shape !== 'object' || depth > 5) return false;
  if (shape.responseDetails?.status === 429 || /too many|rate limit|throttl/i.test(String(shape.message ?? ''))) return true;
  return shape.cause !== undefined && isThrottled(shape.cause, depth + 1);
}

/** Readiness for one invocation: once the chain has run it is not asked again; "not ready" is (re-check, C). */
export function cachedReadiness(runner: MigrationRunnerLike, chain: readonly Migration[] = MIGRATIONS, marker?: SetupMarker): () => Promise<Readiness> {
  let ready: Readiness | null = null;
  return async () => {
    if (ready !== null) return ready;
    const answer = await readiness(runner, chain, marker);
    if (answer.ready) ready = answer;
    return answer;
  };
}

/** A token naming one migration run, for the lock. */
function newOwner(): string {
  const random = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID;
  return random ? random.call((globalThis as { crypto: unknown }).crypto) : `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** Runs the chain under the lock: the run for the install event, the daily run and the lazy check. */
export async function migrateOnce(
  runner: MigrationRunnerLike,
  lock: MigrationLock,
  now: () => string = () => new Date().toISOString(),
  chain: readonly Migration[] = MIGRATIONS,
): Promise<MigrateOutcome> {
  const owner = newOwner();
  if (!(await lock.take(now(), owner))) return { kind: 'busy' };
  try {
    return { kind: 'ran', names: await runMigrations(runner, chain) };
  } catch (error) {
    if (isThrottled(error)) return { kind: 'busy' };
    throw error;
  } finally {
    await lock.release(owner);
  }
}

/** The lock's own table, outside the chain because the chain runs under it. */
export const LOCK_TABLE_SQL =
  'CREATE TABLE IF NOT EXISTS store_lock (\n  lock_name VARCHAR(32) NOT NULL,\n  owner VARCHAR(64) NOT NULL,\n  expires_at DATETIME(3) NOT NULL,\n  PRIMARY KEY (lock_name)\n)';

/** The lock in Forge SQL: one row, taken by insert, freed by removing it, stolen only once expired. */
export function sqlMigrationLock(runner: SqlRunner, ddl: (statement: string) => Promise<unknown>): MigrationLock {
  const name = 'migrations';
  const free = 'DELETE FROM store_lock WHERE lock_name = ?';
  return {
    async take(nowIso, owner) {
      await ddl(LOCK_TABLE_SQL);
      const expires = toSqlDateTime(new Date(new Date(nowIso).getTime() + LOCK_MINUTES * 60_000).toISOString());
      const insert = () => runner.execute('INSERT INTO store_lock (lock_name, owner, expires_at) VALUES (?, ?, ?)', [name, owner, expires]);
      try {
        await insert();
        return true;
      } catch (error) {
        if (classifySqlError(error).kind !== 'duplicate') throw error;
      }
      // Held: free it only if its time ran out, then try once more.
      await runner.execute(`${free} AND expires_at < ?`, [name, toSqlDateTime(nowIso)]);
      try {
        await insert();
        return true;
      } catch (error) {
        if (classifySqlError(error).kind === 'duplicate') return false;
        throw error;
      }
    },
    async release(owner) {
      await runner.execute(`${free} AND owner = ?`, [name, owner]);
    },
    async held() {
      const result = await runner.execute('SELECT lock_name FROM store_lock WHERE lock_name = ?', [name]);
      return Array.isArray(result.rows) && result.rows.length > 0;
    },
  };
}

/**
 * The setup marker in Forge SQL: one row of `store_lock` (the lock's own table, outside the chain),
 * `lock_name` 'setup-pending', `owner` the pending set's key, `expires_at` when it was first seen.
 * Reads cost one SELECT while a setup is pending; once ready nothing is read or written.
 */
export function sqlSetupMarker(runner: SqlRunner, now: () => string = () => new Date().toISOString()): SetupMarker {
  const name = 'setup-pending';
  const read = async (): Promise<{ owner: string; since: string } | null> => {
    const result = await runner.execute('SELECT owner, expires_at FROM store_lock WHERE lock_name = ?', [name]);
    const row = Array.isArray(result.rows) ? (result.rows[0] as { owner?: unknown; expires_at?: unknown } | undefined) : undefined;
    return row && typeof row.owner === 'string' ? { owner: row.owner, since: fromSqlDateTime(row.expires_at) } : null;
  };
  return {
    async since(key) {
      // No DDL here: it would spend the 25-a-minute DDL budget the setup itself needs. The lock
      // creates store_lock when a setup runs; until then there is nothing to date, so: just now.
      let found: { owner: string; since: string } | null;
      try {
        found = await read();
      } catch (error) {
        if (classifySqlError(error).kind === 'no-table') return now();
        throw error;
      }
      if (found !== null && found.owner === key) return found.since;
      if (found !== null) await runner.execute('DELETE FROM store_lock WHERE lock_name = ? AND owner = ?', [name, found.owner]);
      const at = now();
      try {
        await runner.execute('INSERT INTO store_lock (lock_name, owner, expires_at) VALUES (?, ?, ?)', [name, key, toSqlDateTime(at)]);
        return at;
      } catch (error) {
        if (classifySqlError(error).kind !== 'duplicate') throw error;
        // Another call wrote it first: theirs is the time.
        return (await read())?.since ?? at;
      }
    },
    async clear() {
      await runner.execute('DELETE FROM store_lock WHERE lock_name = ?', [name]);
    },
  };
}

/** The live setup marker, loaded on first use. */
export async function forgeSetupMarker(): Promise<SetupMarker> {
  const { forgeRunner } = await import('./sql');
  return sqlSetupMarker(await forgeRunner());
}
