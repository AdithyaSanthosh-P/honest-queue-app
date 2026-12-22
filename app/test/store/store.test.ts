/**
 * The store (plan T-201): the SQL generated from the shared description, how Forge SQL's errors
 * and values are read, the table repositories (SQL statements, and the in-memory twin's rules),
 * the revisions rules from T-005, and the migration chain with the lazy "setting up" check.
 * Run with `npm test -- store`.
 */
import { describe, expect, it, vi } from 'vitest';
import { SCHEMA, TABLE_NAMES, type TableName } from '../../shared/schema';
import {
  cachedReadiness,
  isThrottled,
  LOCK_TABLE_SQL,
  migrateOnce,
  readiness,
  runMigrations,
  SETTING_UP_RETRY_SECONDS,
  sqlMigrationLock,
  withStore,
  type MigrationRunnerLike,
} from '../../src/store/migrations';
import { RETRY_KEY, revisions } from '../../src/store/revisions';
import { createHash } from 'node:crypto';
import {
  createTableSql,
  isReadTable,
  isRequired,
  MIGRATIONS,
  isAppendOnly,
  READ_TABLES,
  sqlType,
  storedColumns,
  V001_MIGRATIONS,
  V001_TABLES,
  V002_MIGRATIONS,
  V003_MIGRATIONS,
  V003_TABLES,
  V004_MIGRATIONS,
  V004_TABLES,
  V005_MIGRATIONS,
  V005_TABLES,
  V008_MIGRATIONS,
  V007_MIGRATIONS,
  V007_TABLES,
  V006_MIGRATIONS,
  V006_TABLES,
} from '../../src/store/schema';
import { classifySqlError, decodeRow, fromSqlDateTime, fromSqlValue, toSqlDateTime, toSqlValue, type SqlRunner, type SqlValue } from '../../src/store/sql';
import { sqlTables } from '../../src/store/tables';
import { createMemoryLock, createMemoryTables, rowOf } from '../mocks/memory-tables';

/** v001's SQL as shipped to development (4.1.0, f1a977c). Never change this; add a migration instead. */
const V001_SHA256 = '6c21b834af7e481146d7b3677629ed8662939265ac3b6a9793a49fa51f003430';

/** v002's SQL as shipped (29 statements), pinned when v003 was added so it can't move either. */
const V002_SHA256 = 'ae747936232de9bb7849a9f25d83affb6af6f9bd98be34a478d160452d8bc707';

/** v003's SQL as shipped to development (5.11.0), pinned when v004 was added. */
const V003_SHA256 = '0133adf7758b6f9cb1e05492c8d30471e93aff3bdea8c0ea392600727f4b4f17';

/** v004's SQL as shipped to development (5.12.0), pinned when v005, v006 and v007 were added. */
const V004_SHA256 = '3fda2f59a5f7ded2f78b1ab1cf62b610b10bd292e53836f8cf7778fa09a448a5';

const chainHash = (chain: readonly { name: string; statement: string }[]) =>
  createHash('sha256').update(chain.map((migration) => `${migration.name}\n${migration.statement}`).join('\n;\n')).digest('hex');

/** Errors shaped as the T-005 spike saw them on the demo site. */
const duplicate = (key: string) =>
  Object.assign(new Error('SQL error'), {
    code: 'SQL_EXECUTION_ERROR',
    context: { debug: { code: 'ER_DUP_ENTRY', errno: 1062, message: `Duplicate entry 'x' for key '${key}'` } },
  });
const noTable = () => Object.assign(new Error('SQL error'), { code: 'SQL_EXECUTION_ERROR', context: { debug: { code: 'ER_NO_SUCH_TABLE', errno: 1146 } } });

// ---------------------------------------------------------------- the schema

describe('store schema', () => {
  it('has one IF NOT EXISTS migration per shared table, in a fixed order, within the DDL limit', () => {
    expect(V001_MIGRATIONS.map((migration) => migration.statement.match(/CREATE TABLE IF NOT EXISTS (\w+)/)?.[1])).toEqual(V001_TABLES);
    // Every shared table is created exactly once: by v001 as shipped, or by the migration that added it.
    expect([...V001_TABLES, ...V003_TABLES, ...V004_TABLES, ...V005_TABLES, ...V007_TABLES, ...V006_TABLES]).toEqual(TABLE_NAMES);
    expect(MIGRATIONS.slice(0, V001_MIGRATIONS.length)).toEqual(V001_MIGRATIONS);
    expect(new Set(MIGRATIONS.map((migration) => migration.name)).size).toBe(MIGRATIONS.length);
    expect(MIGRATIONS[0].name).toBe('v001_01_create_desks');
    // Forge SQL allows 25 DDL statements a minute (T-005): the first install's chain takes more than a
    // minute; each statement is its own checkpoint, and a throttled run answers busy and carries on later.
    expect(V001_MIGRATIONS.length).toBeLessThanOrEqual(25);
  });

  it('stores every shared column with its type and nullability, and adds row_revision and deleted to read tables only', () => {
    for (const table of TABLE_NAMES) {
      const sql = createTableSql(table);
      for (const [name, column] of Object.entries(SCHEMA[table].columns as Record<string, { kind: string; nullable: boolean; max?: number }>)) {
        // v001's CREATE keeps the shared nullability, as shipped; v002 relaxes read tables.
        expect(sql).toContain(`  ${name} ${sqlType(column)} ${column.nullable ? 'NULL' : 'NOT NULL'}`);
      }
      expect(sql.includes('row_revision BIGINT NOT NULL DEFAULT 0')).toBe(isReadTable(table));
      expect(sql.includes('deleted BOOLEAN NOT NULL DEFAULT FALSE')).toBe(isReadTable(table));
    }
    expect(READ_TABLES).not.toContain('desk_revisions');
  });

  it('names keys so a duplicate can be told apart, and stores times as UTC DATETIME(3)', () => {
    const revisions = createTableSql('desk_revisions');
    expect(revisions).toContain('PRIMARY KEY (desk_id, revision)');
    expect(revisions).toContain(`UNIQUE KEY ${RETRY_KEY} (desk_id, retry_id)`);
    expect(revisions).toContain('created_at DATETIME(3) NOT NULL');
    expect(revisions).toContain('order_json JSON NOT NULL');
    expect(createTableSql('desks')).toContain('queue_jql VARCHAR(2000) NOT NULL');
    expect(createTableSql('desks')).toContain('UNIQUE KEY uq_desks_project_id (project_id)');
    expect(createTableSql('decisions')).toContain('KEY ix_decisions_desk_id_approved_at (desk_id, approved_at)');
  });
});

// ---------------------------------------------------------------- errors and values

describe('Forge SQL errors and values', () => {
  it('tells a duplicate key (and which), a missing table and anything else apart', () => {
    expect(classifySqlError(duplicate('desk_revisions.PRIMARY'))).toEqual({ kind: 'duplicate', key: 'PRIMARY' });
    expect(classifySqlError(duplicate(`desk_revisions.${RETRY_KEY}`))).toEqual({ kind: 'duplicate', key: RETRY_KEY });
    expect(classifySqlError(noTable())).toEqual({ kind: 'no-table' });
    expect(classifySqlError({ errno: 1146 })).toEqual({ kind: 'no-table' });
    expect(classifySqlError(new Error('timed out'))).toEqual({ kind: 'other' });
    expect(classifySqlError(null)).toEqual({ kind: 'other' });
  });

  it('turns times into UTC DATETIME(3) text and back, and reads values as they come back', () => {
    expect(toSqlDateTime('2027-01-04T09:00:00.000Z')).toBe('2027-01-04 09:00:00.000');
    expect(toSqlDateTime('2027-01-04T14:30:00.000+05:30')).toBe('2027-01-04 09:00:00.000');
    expect(fromSqlDateTime('2026-12-11 19:24:18.281')).toBe('2026-12-11T19:24:18.281Z');
    expect(fromSqlDateTime(new Date('2027-01-04T09:00:00.000Z'))).toBe('2027-01-04T09:00:00.000Z');
    expect(() => toSqlDateTime('not a time')).toThrow();
    expect(fromSqlValue('json', '{"a":1}')).toEqual({ a: 1 });
    expect(fromSqlValue('json', { a: 1 })).toEqual({ a: 1 });
    expect(fromSqlValue('bool', 1)).toBe(true);
    expect(fromSqlValue('bool', 0)).toBe(false);
    expect(fromSqlValue('date', new Date('2027-01-04T00:00:00.000Z'))).toBe('2027-01-04');
    expect(fromSqlValue('int', '42')).toBe(42);
    expect(fromSqlValue('text', null)).toBeNull();
    expect(toSqlValue('json', ['a'])).toBe('["a"]');
    expect(toSqlValue('bool', 1)).toBe(true);
    expect(toSqlValue('datetime', null)).toBeNull();
    const row = decodeRow('teams', { team_id: 't', desk_id: 'd', name: 'Legal', sort: '2', row_revision: '3', deleted: 0 });
    expect(row).toEqual({ team_id: 't', desk_id: 'd', name: 'Legal', sort: 2, row_revision: 3, deleted: false });
  });
});

// ---------------------------------------------------------------- SQL repositories

function recordingRunner(answer: (query: string) => unknown = () => ({ rows: [] })): SqlRunner & { calls: Array<{ query: string; params: readonly SqlValue[] }> } {
  const calls: Array<{ query: string; params: readonly SqlValue[] }> = [];
  return {
    calls,
    async execute(query, params) {
      calls.push({ query, params });
      const result = answer(query);
      if (result instanceof Error) throw result;
      return result as { rows: unknown };
    },
  };
}

describe('SQL repositories', () => {
  it('insert sends every column as a parameter, encoded, and reports a duplicate by key name', async () => {
    const runner = recordingRunner(() => duplicate(`desk_revisions.${RETRY_KEY}`));
    const tables = sqlTables(runner);
    const row = rowOf('desk_revisions', { desk_id: 'd', revision: 2, order_json: ['10101'], created_at: '2027-01-04T09:00:00.000Z', retry_id: 'r1' });
    expect(await tables.desk_revisions.insert(row)).toEqual({ ok: false, duplicate: RETRY_KEY });
    const [call] = runner.calls;
    expect(call.query).toMatch(/^INSERT INTO desk_revisions \(desk_id, revision, kind, order_json, .*\) VALUES \(\?(, \?)+\)$/);
    expect(call.params).toContain('["10101"]');
    expect(call.params).toContain('2027-01-04 09:00:00.000');
    expect(call.params.length).toBe(Object.keys(SCHEMA.desk_revisions.columns).length);
  });

  it('insert lets a missing table or any other failure through, for the caller to handle', async () => {
    await expect(sqlTables(recordingRunner(() => noTable())).desks.insert(rowOf('desks', {}))).rejects.toMatchObject({ context: { debug: { code: 'ER_NO_SUCH_TABLE' } } });
    await expect(sqlTables(recordingRunner(() => new Error('timed out'))).desks.insert(rowOf('desks', {}))).rejects.toThrow('timed out');
  });

  it('find filters (NULL as IS NULL), hides removed rows of read tables, orders, pages, and decodes', async () => {
    const runner = recordingRunner(() => ({ rows: [{ team_id: 't', desk_id: 'd', name: 'Legal', sort: 1, row_revision: 2, deleted: 0 }] }));
    const tables = sqlTables(runner);
    const teams = await tables.teams.find({ desk_id: 'd' }, { orderBy: [['sort', 'asc']], limit: 5 });
    expect(teams).toEqual([{ team_id: 't', desk_id: 'd', name: 'Legal', sort: 1, row_revision: 2, deleted: false }]);
    expect(runner.calls[0].query).toBe(
      'SELECT team_id, desk_id, name, sort, row_revision, deleted FROM teams WHERE desk_id = ? AND deleted = ? ORDER BY sort ASC LIMIT 5',
    );
    expect(runner.calls[0].params).toEqual(['d', false]);
    await tables.desk_revisions.find({ desk_id: 'd', retry_id: null }, { above: { column: 'revision', value: 3 }, orderBy: [['revision', 'desc']] });
    expect(runner.calls[1].query).toMatch(/FROM desk_revisions WHERE desk_id = \? AND retry_id IS NULL AND revision > \? ORDER BY revision DESC$/);
    expect(runner.calls[1].params).toEqual(['d', 3]);
  });

  it('update sets columns, can require a number column below a value, and answers how many rows changed', async () => {
    const runner = recordingRunner(() => ({ rows: { affectedRows: 1 } }));
    const changed = await sqlTables(runner).desks.update({ desk_id: 'd' }, { projected_revision: 4 }, { column: 'projected_revision', value: 4 });
    expect(changed).toBe(1);
    expect(runner.calls[0].query).toBe('UPDATE desks SET projected_revision = ? WHERE desk_id = ? AND projected_revision < ?');
    expect(runner.calls[0].params).toEqual([4, 'd', 4]);
    expect(await sqlTables(runner).desks.update({ desk_id: 'd' }, {})).toBe(0);
  });

  it('applyAt writes each column only for a newer revision, and moves row_revision last; removeAt is a guarded tombstone', async () => {
    const runner = recordingRunner(() => ({ rows: { affectedRows: 1 } }));
    const tables = sqlTables(runner);
    await tables.teams.applyAt(3, { team_id: 't', desk_id: 'd', name: 'Legal', sort: 1 });
    const { query, params } = runner.calls[0];
    expect(query).toMatch(/^INSERT INTO teams \(team_id, desk_id, name, sort, row_revision, deleted\) VALUES \(\?, \?, \?, \?, \?, FALSE\) ON DUPLICATE KEY UPDATE /);
    expect(query).toContain('name = IF(row_revision < VALUES(row_revision), VALUES(name), name)');
    expect(query).toContain('deleted = IF(row_revision < VALUES(row_revision), VALUES(deleted), deleted)');
    expect(query).not.toContain('team_id = IF');
    expect(query.endsWith('row_revision = GREATEST(row_revision, VALUES(row_revision))')).toBe(true);
    expect(params).toEqual(['t', 'd', 'Legal', 1, 3]);
    // removeAt is an upsert of the key now (review, 2): tested in "T-201 review fixes".
  });
});

// ---------------------------------------------------------------- the in-memory twin

describe('in-memory tables', () => {
  it('refuse a second row on the primary key or a unique key, naming it, and allow NULL in a unique key', async () => {
    const db = createMemoryTables();
    const row = rowOf('desk_revisions', { desk_id: 'd', revision: 1, retry_id: null });
    expect(await db.desk_revisions.insert(row)).toEqual({ ok: true });
    expect(await db.desk_revisions.insert(row)).toEqual({ ok: false, duplicate: 'PRIMARY' });
    expect(await db.desk_revisions.insert({ ...row, revision: 2 })).toEqual({ ok: true });
    expect(await db.desk_revisions.insert({ ...row, revision: 3, retry_id: 'r' })).toEqual({ ok: true });
    expect(await db.desk_revisions.insert({ ...row, revision: 4, retry_id: 'r' })).toEqual({ ok: false, duplicate: RETRY_KEY });
  });

  it('copy rows in and out, and refuse a row with a column missing', async () => {
    const db = createMemoryTables();
    const row = rowOf('desk_revisions', { desk_id: 'd', revision: 1, order_json: ['a'] });
    await db.desk_revisions.insert(row);
    row.order_json.push('changed outside');
    const [stored] = await db.desk_revisions.find({ desk_id: 'd' });
    expect(stored.order_json).toEqual(['a']);
    stored.order_json.push('changed again');
    expect((await db.desk_revisions.find({ desk_id: 'd' }))[0].order_json).toEqual(['a']);
    const partial = { desk_id: 'd' } as unknown as Parameters<typeof db.desks.insert>[0];
    await expect(db.desks.insert(partial)).rejects.toThrow('is missing');
  });

  it('read tables write only newer revisions and keep removals as tombstones', async () => {
    const db = createMemoryTables();
    await db.teams.applyAt(2, { team_id: 't', desk_id: 'd', name: 'Legal', sort: 1 });
    await db.teams.applyAt(1, { team_id: 't', desk_id: 'd', name: 'Old name', sort: 1 });
    expect((await db.teams.find({ team_id: 't' }))[0]).toMatchObject({ name: 'Legal', row_revision: 2 });
    await db.teams.removeAt(3, { team_id: 't' });
    expect(await db.teams.find({ team_id: 't' })).toEqual([]);
    expect(await db.teams.findWithRemoved({ team_id: 't' })).toMatchObject([{ deleted: true, row_revision: 3 }]);
    // An older write after the removal can't bring it back; a newer one can.
    await db.teams.applyAt(2, { team_id: 't', desk_id: 'd', name: 'Legal', sort: 1 });
    expect(await db.teams.find({ team_id: 't' })).toEqual([]);
    await db.teams.applyAt(4, { team_id: 't', desk_id: 'd', name: 'Legal again', sort: 1 });
    expect((await db.teams.find({ team_id: 't' }))[0]).toMatchObject({ name: 'Legal again', deleted: false, row_revision: 4 });
  });

  it('T-005 rule 1: a catch-up paused half-way through revision 2 never overwrites what revision 3 wrote', async () => {
    const db = createMemoryTables();
    let release: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    db.beforeWrite = async (table, row) => {
      if (table === 'teams' && row.row_revision === 2 && row.name === 'Privacy (rev 2)') await paused;
    };
    // Reader A starts applying revision 2 and stops mid-write.
    const readerA = db.teams.applyAt(2, { team_id: 't', desk_id: 'd', name: 'Privacy (rev 2)', sort: 1 });
    // Reader B applies revisions 2 and 3 in full.
    db.beforeWrite = null;
    await db.teams.applyAt(2, { team_id: 't', desk_id: 'd', name: 'Privacy (rev 2, B)', sort: 1 });
    await db.teams.applyAt(3, { team_id: 't', desk_id: 'd', name: 'Privacy and data (rev 3)', sort: 1 });
    release();
    await readerA;
    expect((await db.teams.find({ team_id: 't' }))[0]).toMatchObject({ name: 'Privacy and data (rev 3)', row_revision: 3 });
  });

  it('T-005 rule 1: a crash between two catch-up writes leaves rows that applying the revision again completes', async () => {
    const db = createMemoryTables();
    const applyRevision2 = async () => {
      await db.teams.applyAt(2, { team_id: 'legal', desk_id: 'd', name: 'Legal', sort: 1 });
      await db.teams.applyAt(2, { team_id: 'privacy', desk_id: 'd', name: 'Privacy', sort: 2 });
    };
    db.beforeWrite = (table, row) => {
      if (row.team_id === 'privacy') throw new Error('cut off');
    };
    await expect(applyRevision2()).rejects.toThrow('cut off');
    expect((await db.teams.find({ desk_id: 'd' })).map((team) => team.team_id)).toEqual(['legal']);
    db.beforeWrite = null;
    await applyRevision2();
    await applyRevision2();
    expect((await db.teams.find({ desk_id: 'd' }, { orderBy: [['sort', 'asc']] })).map((team) => team.name)).toEqual(['Legal', 'Privacy']);
    expect(db.dump('teams')).toHaveLength(2);
  });

  it('a missing table fails every call the way Forge SQL does', async () => {
    const db = createMemoryTables();
    db.missingTables();
    await expect(db.desks.find({})).rejects.toSatisfy((error: unknown) => classifySqlError(error).kind === 'no-table');
    db.missingTables(false);
    expect(await db.desks.find({})).toEqual([]);
  });
});

// ---------------------------------------------------------------- revisions

describe('desk revisions', () => {
  const revision = (number: number, retry: string | null = null) =>
    rowOf('desk_revisions', { desk_id: 'd', revision: number, kind: 'accept', retry_id: retry, retry_hash: retry === null ? null : `hash-${retry}` });

  it('the current revision is the highest one, and later revisions come back oldest first', async () => {
    const store = revisions(createMemoryTables());
    expect(await store.latest('d')).toBeNull();
    for (const number of [1, 2, 3]) expect(await store.append(revision(number))).toEqual({ kind: 'saved' });
    expect((await store.latest('d'))?.revision).toBe(3);
    expect((await store.after('d', 1, 10)).map((row) => row.revision)).toEqual([2, 3]);
    expect((await store.after('d', 0, 1)).map((row) => row.revision)).toEqual([1]);
  });

  it('two writers of the same revision: one is saved, the other learns the desk moved on', async () => {
    const store = revisions(createMemoryTables());
    await store.append(revision(1));
    const [first, second] = await Promise.all([store.append(revision(2, 'lead-a')), store.append(revision(2, 'lead-b'))]);
    expect([first.kind, second.kind].sort()).toEqual(['revision-taken', 'saved']);
  });

  it('T-005 rule 2: a real retry aimed at a revision that now exists is found as a retry, never as "the desk moved on"', async () => {
    const store = revisions(createMemoryTables());
    await store.append(revision(1));
    await store.append(revision(2, 'r1'));
    // The same accept sent again: it collides on the revision and on the retry key.
    const again = await store.append(revision(2, 'r1'));
    expect(again).toMatchObject({ kind: 'retry-taken', existing: { revision: 2, retry_hash: 'hash-r1' } });
    // The same retry ID aimed at a newer revision collides only on the retry key.
    expect(await store.append(revision(3, 'r1'))).toMatchObject({ kind: 'retry-taken', existing: { revision: 2 } });
    expect(await store.byRetryId('d', 'r1')).toMatchObject({ revision: 2 });
    expect(await store.byRetryId('d', 'unknown')).toBeNull();
  });
});

// ---------------------------------------------------------------- migrations

/** The chain counts as run: for tests of what happens after it. */
const alwaysReady = async () => ({ ready: true, pending: [], done: [] });

function fakeRunner(): MigrationRunnerLike & { ran: string[]; failList?: unknown } {
  const queue: Array<{ name: string; statement: string }> = [];
  const runner = {
    ran: [] as string[],
    failList: undefined as unknown,
    enqueue(name: string, statement: string) {
      queue.push({ name, statement });
      return runner;
    },
    async run() {
      const fresh = queue.filter((migration) => !runner.ran.includes(migration.name)).map((migration) => migration.name);
      runner.ran.push(...fresh);
      queue.length = 0;
      return fresh;
    },
    async list() {
      if (runner.failList) throw runner.failList;
      return runner.ran.map((name) => ({ name }));
    },
  };
  return runner;
}

describe('migrations and "setting up"', () => {
  it('runs the whole chain once, in order; running again runs nothing; two runs at once run each once', async () => {
    const runner = fakeRunner();
    expect(await runMigrations(runner)).toEqual(MIGRATIONS.map((migration) => migration.name));
    expect(await runMigrations(runner)).toEqual([]);
    const other = fakeRunner();
    await Promise.all([runMigrations(other), runMigrations(other)]);
    expect(other.ran).toEqual(MIGRATIONS.map((migration) => migration.name));
  });

  it('reports which migrations have run; none when the migrations table is not there yet', async () => {
    const runner = fakeRunner();
    runner.failList = noTable();
    expect(await readiness(runner)).toEqual({ ready: false, pending: MIGRATIONS.map((migration) => migration.name), done: [], startedAt: null });
    runner.failList = undefined;
    await runMigrations(runner, MIGRATIONS.slice(0, 3));
    const partly = await readiness(runner);
    expect(partly.ready).toBe(false);
    expect(partly.done).toEqual(MIGRATIONS.slice(0, 3).map((migration) => migration.name));
    await runMigrations(runner);
    expect((await readiness(runner)).ready).toBe(true);
    runner.failList = new Error('timed out');
    await expect(readiness(runner)).rejects.toThrow('timed out');
  });

  it('a missing table answers SETTING_UP with a wait and starts the migrations; other failures are not hidden', async () => {
    const db = createMemoryTables();
    db.missingTables();
    const start = vi.fn();
    const answer = await withStore(() => db.desks.find({}), start, alwaysReady);
    expect(answer).toEqual({
      ok: false,
      error: { code: 'SETTING_UP', message: expect.any(String), details: { retryAfterSeconds: SETTING_UP_RETRY_SECONDS } },
    });
    expect(start).toHaveBeenCalledTimes(1);
    // Starting the migrations failing doesn't change the answer.
    expect(await withStore(() => db.desks.find({}), () => {
      throw new Error('queue full');
    }, alwaysReady)).toMatchObject({ ok: false, error: { code: 'SETTING_UP' } });
    db.missingTables(false);
    expect(await withStore(() => db.desks.find({}), start, alwaysReady)).toEqual([]);
    await expect(withStore(() => Promise.reject(new Error('timed out')), start, alwaysReady)).rejects.toThrow('timed out');
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('every table can be written and read through the in-memory twin with a full row', async () => {
    const db = createMemoryTables();
    for (const table of TABLE_NAMES as TableName[]) {
      if (isReadTable(table)) continue;
      const repo = (db as unknown as Record<string, { insert: (row: unknown) => Promise<{ ok: boolean }> }>)[table];
      expect(await repo.insert(rowOf(table, {})), table).toEqual({ ok: true });
    }
    expect(storedColumns('steps').map(([name]) => name).slice(-2)).toEqual(['row_revision', 'deleted']);
  });
});

// ---------------------------------------------------------------- Codex's review of T-201

describe('T-201 review fixes', () => {
  it('1/A. re-adding a holiday on a removed date updates that row in place: the new ID wins and live rows stay unique', async () => {
    expect(createTableSql('holidays')).toContain('UNIQUE KEY uq_holidays_desk_id_holiday_date (desk_id, holiday_date)');
    const db = createMemoryTables();
    await db.holidays.applyAt(1, { holiday_id: 'H1', desk_id: 'd', holiday_date: '2027-01-18', name: 'Company day' });
    await db.holidays.removeAt(2, { holiday_id: 'H1' });
    await db.holidays.applyAt(3, { holiday_id: 'H2', desk_id: 'd', holiday_date: '2027-01-18', name: 'Company day' });
    expect((await db.holidays.find({ desk_id: 'd' })).map((row) => row.holiday_id)).toEqual(['H2']);
    expect(db.dump('holidays').filter((row) => row.holiday_date === '2027-01-18')).toHaveLength(1);
    await db.holidays.removeAt(4, { holiday_id: 'H2' });
    expect(await db.holidays.find({ desk_id: 'd' })).toEqual([]);
    // An older write can't take the date back.
    await db.holidays.applyAt(3, { holiday_id: 'H3', desk_id: 'd', holiday_date: '2027-01-18', name: 'Old' });
    expect(await db.holidays.find({ desk_id: 'd' })).toEqual([]);
    // In SQL the upsert of a table with a second unique key also moves the ID, guarded the same way.
    const runner = recordingRunner(() => ({ rows: { affectedRows: 1 } }));
    await sqlTables(runner).holidays.applyAt(3, { holiday_id: 'H2', desk_id: 'd', holiday_date: '2027-01-18', name: 'Company day' });
    const upsert = runner.calls.find((call) => call.query.startsWith('INSERT INTO holidays'));
    expect(upsert?.query).toContain('holiday_id = IF(row_revision < VALUES(row_revision), VALUES(holiday_id), holiday_id)');
    await sqlTables(runner).teams.applyAt(3, { team_id: 't', desk_id: 'd', name: 'Legal', sort: 1 });
    expect(runner.calls[runner.calls.length - 1].query).toMatch(/^INSERT INTO teams /);
    expect(runner.calls[runner.calls.length - 1].query).not.toContain('team_id = IF');
  });

  it('2. removing a row that is not there yet still leaves a tombstone, so a delayed older write stays hidden', async () => {
    const db = createMemoryTables();
    await db.teams.removeAt(3, { team_id: 't' });
    await db.teams.applyAt(2, { team_id: 't', desk_id: 'd', name: 'Legal', sort: 1 });
    expect(await db.teams.find({ team_id: 't' })).toEqual([]);
    // In SQL the removal is an upsert of the key, guarded the same way.
    const runner = recordingRunner(() => ({ rows: { affectedRows: 1 } }));
    await sqlTables(runner).teams.removeAt(3, { team_id: 't' });
    expect(runner.calls[0].query).toBe(
      'INSERT INTO teams (team_id, row_revision, deleted) VALUES (?, ?, TRUE) ON DUPLICATE KEY UPDATE deleted = IF(row_revision < VALUES(row_revision), TRUE, deleted), row_revision = GREATEST(row_revision, VALUES(row_revision))',
    );
    expect(runner.calls[0].params).toEqual(['t', 3]);
    // From v002 only the key is required on read tables, so a tombstone can be written from the key alone.
    expect(V002_MIGRATIONS.filter((migration) => migration.name.startsWith('v002_teams_')).map((migration) => migration.statement)).toEqual([
      'ALTER TABLE teams MODIFY COLUMN desk_id VARCHAR(64) NULL',
      'ALTER TABLE teams MODIFY COLUMN name VARCHAR(80) NULL',
      'ALTER TABLE teams MODIFY COLUMN sort BIGINT NULL',
    ]);
    expect(isRequired('teams', 'team_id')).toBe(true);
    expect(isRequired('teams', 'name')).toBe(false);
    expect(isRequired('desks', 'project_key')).toBe(true);
    await expect(sqlTables(runner).teams.removeAt(4, { name: 'Legal' } as never)).rejects.toThrow('primary key');
  });

  it('3. no work runs until the whole migration chain has run; then it does', async () => {
    const db = createMemoryTables();
    const runner = fakeRunner();
    await runMigrations(runner, MIGRATIONS.slice(0, 3));
    const work = vi.fn(() => db.desks.find({}));
    const start = vi.fn();
    expect(await withStore(work, start, () => readiness(runner))).toMatchObject({ ok: false, error: { code: 'SETTING_UP' } });
    expect(work).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledTimes(1);
    await runMigrations(runner);
    expect(await withStore(work, start, () => readiness(runner))).toEqual([]);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('4. two first loads at once run the chain once: the second finds the lock and is told to wait', async () => {
    const runner = slowRunner();
    const lockDb = createMemoryLock();
    const [a, b] = await Promise.all([migrateOnce(runner, lockDb), migrateOnce(runner, lockDb)]);
    expect([a.kind, b.kind].sort()).toEqual(['busy', 'ran']);
    expect(runner.statementsRun).toBe(MIGRATIONS.length);
    // After the first finishes, a later call runs nothing new.
    expect(await migrateOnce(runner, lockDb)).toEqual({ kind: 'ran', names: [] });
    // A lock left behind by a run that died expires.
    const stale = createMemoryLock();
    await stale.take('2027-01-04T09:00:00.000Z', 'run-that-died');
    expect((await migrateOnce(fakeRunner(), stale, () => '2027-01-04T09:20:00.000Z')).kind).toBe('ran');
    // Throttled by the DDL limit: release the lock and answer busy, to try again later.
    const throttled = fakeRunner();
    throttled.run = () => Promise.reject(Object.assign(new Error('Too many DDL statements'), { responseDetails: { status: 429 } }));
    const lock = createMemoryLock();
    expect((await migrateOnce(throttled, lock)).kind).toBe('busy');
    expect(await lock.held()).toBe(false);
  });

  it('4b. the SQL lock: taken by insert; when held, freed only if expired, then tried once more', async () => {
    const ddl = vi.fn(async () => undefined);
    let held = true;
    const runner = recordingRunner((query) => {
      if (query.startsWith('INSERT INTO store_lock')) {
        if (held) return duplicate('store_lock.PRIMARY');
        held = true;
        return { rows: { affectedRows: 1 } };
      }
      if (query.includes('expires_at <')) held = false; // the holder's time ran out
      return { rows: { affectedRows: 1 } };
    });
    const lock = sqlMigrationLock(runner, ddl);
    expect(await lock.take('2027-01-04T09:30:00.000Z', 'me')).toBe(true);
    expect(ddl).toHaveBeenCalledWith(LOCK_TABLE_SQL);
    const expiredCheck = runner.calls.find((call) => call.query.includes('expires_at <'));
    expect(expiredCheck?.params).toEqual(['migrations', '2027-01-04 09:30:00.000']);
    expect(runner.calls.filter((call) => call.query.startsWith('INSERT INTO store_lock'))[1].params).toEqual(['migrations', 'me', '2027-01-04 09:45:00.000']);
    // Held by someone whose time has not run out: not taken.
    const busy = sqlMigrationLock(recordingRunner((query) => (query.startsWith('INSERT') ? duplicate('store_lock.PRIMARY') : { rows: { affectedRows: 0 } })), ddl);
    expect(await busy.take('2027-01-04T09:30:00.000Z', 'me')).toBe(false);
  });

  it('5. the append-only tables have no update', () => {
    for (const tables of [createMemoryTables(), sqlTables(recordingRunner())]) {
      expect('update' in tables.desk_revisions).toBe(false);
      expect('update' in tables.audit_log).toBe(false);
      expect('update' in tables.desks).toBe(true);
    }
  });

  it('6. every column name is checked against the schema before any SQL is sent', async () => {
    const runner = recordingRunner();
    const tables = sqlTables(runner);
    await expect(tables.desks.find({ 'desk_id = desk_id OR 1': null } as never)).rejects.toThrow('desks has no column');
    await expect(tables.desks.find({}, { orderBy: [['created_at; something else', 'asc']] as never })).rejects.toThrow('desks has no column');
    await expect(tables.desk_revisions.find({}, { above: { column: 'revision > 0 OR 1' as never, value: 1 } })).rejects.toThrow('has no column');
    await expect(tables.desks.update({ desk_id: 'd' }, { projected_revision: 2 }, { column: 'x' as never, value: 1 })).rejects.toThrow('has no column');
    expect(runner.calls).toHaveLength(0);
  });

  it('7. the twin applies a guarded update after any pause, and refuses one that breaks a unique key', async () => {
    const db = createMemoryTables();
    await db.desks.insert(rowOf('desks', { desk_id: 'd', project_id: 'p1', projected_revision: 1 }));
    await db.desks.insert(rowOf('desks', { desk_id: 'e', project_id: 'p2', projected_revision: 1 }));
    let release: () => void = () => undefined;
    const paused = new Promise<void>((resolve) => {
      release = resolve;
    });
    db.beforeWrite = async (table, row) => {
      if (table === 'desks' && row.projected_revision === 2) await paused;
    };
    const slow = db.desks.update({ desk_id: 'd' }, { projected_revision: 2 }, { column: 'projected_revision', value: 2 });
    db.beforeWrite = null;
    await db.desks.update({ desk_id: 'd' }, { projected_revision: 3 }, { column: 'projected_revision', value: 3 });
    release();
    expect(await slow).toBe(0);
    expect((await db.desks.find({ desk_id: 'd' }))[0].projected_revision).toBe(3);
    await expect(db.desks.update({ desk_id: 'e' }, { project_id: 'p1' })).rejects.toSatisfy(
      (error: unknown) => classifySqlError(error).kind === 'duplicate',
    );
  });
});

/** A runner whose `run` takes a moment, as the real one does, and records each statement. */
function slowRunner(): MigrationRunnerLike & { statementsRun: number } {
  const ran: string[] = [];
  let queue: string[] = [];
  const runner = {
    statementsRun: 0,
    enqueue(name: string) {
      queue.push(name);
      return runner;
    },
    async run() {
      const batch = queue;
      queue = [];
      const fresh: string[] = [];
      for (const name of batch) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        if (!ran.includes(name)) {
          runner.statementsRun += 1;
          ran.push(name);
          fresh.push(name);
        }
      }
      return fresh;
    },
    async list() {
      return ran.map((name) => ({ name }));
    },
  };
  return runner;
}

// ---------------------------------------------------------------- Codex's re-check of T-201 (round 2)

describe('T-201 round 2', () => {
  it('F. v001 is frozen as shipped to development: its SQL hash is pinned; changes come as v002', () => {
    const shipped = createHash('sha256').update(V001_MIGRATIONS.map((migration) => `${migration.name}\n${migration.statement}`).join('\n;\n')).digest('hex');
    expect(shipped).toBe(V001_SHA256);
    for (const migration of V002_MIGRATIONS) expect(migration.statement).toMatch(/^ALTER TABLE \w+ MODIFY COLUMN /);
  });

  it('F. an install that ran only the old v001 upgrades by running exactly the later migrations (v002, then v003), then reads', async () => {
    const runner = fakeRunner();
    await runMigrations(runner, V001_MIGRATIONS);
    const later = [...V002_MIGRATIONS, ...V003_MIGRATIONS, ...V004_MIGRATIONS, ...V005_MIGRATIONS, ...V007_MIGRATIONS, ...V008_MIGRATIONS, ...V006_MIGRATIONS].map((migration) => migration.name);
    expect((await readiness(runner)).pending).toEqual(later);
    expect(await runMigrations(runner)).toEqual(later);
    expect((await readiness(runner)).ready).toBe(true);
  });

  it('v003 (wave 2, B): v001 and v002 stay byte-identical; the new table is created by v003 alone, at the end of the chain', () => {
    expect(chainHash(V001_MIGRATIONS)).toBe(V001_SHA256);
    expect(chainHash(V002_MIGRATIONS)).toBe(V002_SHA256);
    expect(V001_TABLES).not.toContain('customer_messages');
    expect(V003_TABLES).toEqual(['customer_messages']);
    expect(V003_MIGRATIONS.map((migration) => migration.name)).toEqual(['v003_01_create_customer_messages']);
  });

  it('v004 (wave 2, J follow-up): v001 to v003 stay as shipped; the result table is created by v004 alone, at the end', () => {
    expect(chainHash(V001_MIGRATIONS)).toBe(V001_SHA256);
    expect(chainHash(V002_MIGRATIONS)).toBe(V002_SHA256);
    expect(chainHash(V003_MIGRATIONS)).toBe(V003_SHA256);
    expect(V004_TABLES).toEqual(['automation_results']);
    expect(MIGRATIONS.slice(0, MIGRATIONS.length - V005_MIGRATIONS.length - V007_MIGRATIONS.length - V008_MIGRATIONS.length - V006_MIGRATIONS.length)).toEqual([...V001_MIGRATIONS, ...V002_MIGRATIONS, ...V003_MIGRATIONS, ...V004_MIGRATIONS]);
    expect(V004_MIGRATIONS.map((migration) => migration.name)).toEqual(['v004_01_create_automation_results']);
    expect(V004_MIGRATIONS[0].statement).toMatch(/^CREATE TABLE IF NOT EXISTS automation_results /);
  });

  it('v003 only creates its own table: no statement alters, drops or empties a table that may hold data', () => {
    for (const migration of V003_MIGRATIONS) {
      expect(migration.statement).toMatch(/^CREATE TABLE IF NOT EXISTS customer_messages \(/);
      expect(migration.statement).not.toMatch(/\b(ALTER|DROP|TRUNCATE|DELETE|UPDATE|INSERT|RENAME)\b/i);
      for (const table of V001_TABLES) expect(migration.statement).not.toMatch(new RegExp(`\\b${table}\\b`));
    }
    const created = createTableSql('customer_messages');
    expect(created).toContain('PRIMARY KEY (decision_id, issue_id)');
    expect(created).toContain('draft_text VARCHAR(2000) NOT NULL');
    expect(created).toContain('sent_text TEXT NULL');
    expect(created).not.toContain('row_revision');
  });

  it('an install that ran v001 and v002 and holds data upgrades by running exactly v003, v004 and then v005; its rows are kept and the new tables work', async () => {
    const runner = fakeRunner();
    await runMigrations(runner, [...V001_MIGRATIONS, ...V002_MIGRATIONS]);
    expect((await readiness(runner)).ready).toBe(false);
    expect((await readiness(runner)).pending).toEqual([...V003_MIGRATIONS, ...V004_MIGRATIONS, ...V005_MIGRATIONS, ...V007_MIGRATIONS, ...V008_MIGRATIONS, ...V006_MIGRATIONS].map((migration) => migration.name));
    // The data an existing install holds, in the twin.
    const db = createMemoryTables();
    expect(await db.desks.insert(rowOf('desks', { desk_id: 'desk-1', project_id: '10000' }))).toEqual({ ok: true });
    expect(await db.desk_revisions.insert(rowOf('desk_revisions', { desk_id: 'desk-1', revision: 1, kind: 'created' }))).toEqual({ ok: true });
    expect(await runMigrations(runner)).toEqual([...V003_MIGRATIONS, ...V004_MIGRATIONS, ...V005_MIGRATIONS, ...V007_MIGRATIONS, ...V008_MIGRATIONS, ...V006_MIGRATIONS].map((migration) => migration.name));
    expect((await readiness(runner)).ready).toBe(true);
    // Running the chain again does nothing.
    expect(await runMigrations(runner)).toEqual([]);
    expect(await db.desks.find({ desk_id: 'desk-1' })).toHaveLength(1);
    expect(await db.desk_revisions.find({ desk_id: 'desk-1' })).toHaveLength(1);
    expect(await db.customer_messages.insert(rowOf('customer_messages', { decision_id: 'dec-1', issue_id: '1004', desk_id: 'desk-1' }))).toEqual({ ok: true });
    expect(await db.customer_messages.insert(rowOf('customer_messages', { decision_id: 'dec-1', issue_id: '1004', desk_id: 'desk-1' }))).toEqual({ ok: false, duplicate: 'PRIMARY' });
  });

  it('v007 (wave 2, E; v005 is L2\'s, v006 L6\'s): v001 to v004 stay as shipped; the slot tables are created by v007 alone, between v005 and v008', () => {
    expect(chainHash(V001_MIGRATIONS)).toBe(V001_SHA256);
    expect(chainHash(V002_MIGRATIONS)).toBe(V002_SHA256);
    expect(chainHash(V003_MIGRATIONS)).toBe(V003_SHA256);
    expect(chainHash(V004_MIGRATIONS)).toBe(V004_SHA256);
    expect(V007_TABLES).toEqual(['slot_offers', 'slot_picks']);
    expect(V007_MIGRATIONS.map((migration) => migration.name)).toEqual(['v007_01_create_slot_offers', 'v007_02_create_slot_picks']);
    // The chain ends v007, v008, then L6's v006 (appended after v008 because main merged first).
    const tail = MIGRATIONS.slice(-(V007_MIGRATIONS.length + V008_MIGRATIONS.length + V006_MIGRATIONS.length));
    expect(tail).toEqual([...V007_MIGRATIONS, ...V008_MIGRATIONS, ...V006_MIGRATIONS]);
    for (const migration of V007_MIGRATIONS) expect(migration.statement).toMatch(/^CREATE TABLE IF NOT EXISTS slot_(offers|picks) /);
  });

  it('an install on v004 (development 5.12.0 to 5.15.0) upgrades by running v005, v007 and v008; one pick per request', async () => {
    const runner = fakeRunner();
    await runMigrations(runner, [...V001_MIGRATIONS, ...V002_MIGRATIONS, ...V003_MIGRATIONS, ...V004_MIGRATIONS]);
    expect(await runMigrations(runner)).toEqual([...V005_MIGRATIONS, ...V007_MIGRATIONS, ...V008_MIGRATIONS, ...V006_MIGRATIONS].map((migration) => migration.name));
    expect((await readiness(runner)).ready).toBe(true);
    const db = createMemoryTables();
    expect(await db.slot_picks.insert(rowOf('slot_picks', { issue_id: '1009', desk_id: 'desk-1' }))).toEqual({ ok: true });
    expect(await db.slot_picks.insert(rowOf('slot_picks', { issue_id: '1009', desk_id: 'desk-1' }))).toEqual({ ok: false, duplicate: 'PRIMARY' });
  });

  it('an install on v003 (development 5.11.0) upgrades by running v004, v005, v007 and v008, and its rows are kept', async () => {
    const runner = fakeRunner();
    await runMigrations(runner, [...V001_MIGRATIONS, ...V002_MIGRATIONS, ...V003_MIGRATIONS]);
    const later = [...V004_MIGRATIONS, ...V005_MIGRATIONS, ...V007_MIGRATIONS, ...V008_MIGRATIONS, ...V006_MIGRATIONS].map((migration) => migration.name);
    expect((await readiness(runner)).pending).toEqual(later);
    const db = createMemoryTables();
    expect(await db.customer_messages.insert(rowOf('customer_messages', { decision_id: 'dec-1', issue_id: '1004', desk_id: 'desk-1' }))).toEqual({ ok: true });
    expect(await runMigrations(runner)).toEqual(later);
    expect((await readiness(runner)).ready).toBe(true);
    expect(await db.customer_messages.find({ decision_id: 'dec-1' })).toHaveLength(1);
    expect(await db.automation_results.insert(rowOf('automation_results', { issue_id: '1009', fingerprint: 'f' }))).toEqual({ ok: true });
    expect(await db.automation_results.insert(rowOf('automation_results', { issue_id: '1009', fingerprint: 'f' }))).toEqual({ ok: false, duplicate: 'PRIMARY' });
  });

  it('v005 (wave 2, D): v001 to v004 stay as shipped; the promise ledger is created by v005 alone, right after v004', () => {
    expect(chainHash(V001_MIGRATIONS)).toBe(V001_SHA256);
    expect(chainHash(V002_MIGRATIONS)).toBe(V002_SHA256);
    expect(chainHash(V003_MIGRATIONS)).toBe(V003_SHA256);
    expect(chainHash(V004_MIGRATIONS)).toBe(V004_SHA256);
    expect(V005_TABLES).toEqual(['promise_ledger']);
    expect(MIGRATIONS.slice(0, MIGRATIONS.length - V007_MIGRATIONS.length - V008_MIGRATIONS.length - V006_MIGRATIONS.length)).toEqual([...V001_MIGRATIONS, ...V002_MIGRATIONS, ...V003_MIGRATIONS, ...V004_MIGRATIONS, ...V005_MIGRATIONS]);
    expect(V005_MIGRATIONS.map((migration) => migration.name)).toEqual(['v005_01_create_promise_ledger']);
    const [created] = V005_MIGRATIONS;
    expect(created.statement).toMatch(/^CREATE TABLE IF NOT EXISTS promise_ledger \(/);
    expect(created.statement).not.toMatch(/\b(ALTER|DROP|TRUNCATE|DELETE|UPDATE|INSERT|RENAME)\b/i);
    expect(created.statement).toContain('PRIMARY KEY (desk_id, issue_id)');
    expect(created.statement).toContain('first_promised DATE NULL');
    expect(created.statement).toContain('resolved_on DATE NULL');
  });

  it('v008 (review of D, SHOULD 2): one index on requests(issue_id), which every lookup of a request by its issue uses; nothing else', () => {
    expect(V008_MIGRATIONS).toEqual([{ name: 'v008_01_index_requests_issue_id', statement: 'CREATE INDEX IF NOT EXISTS ix_requests_issue_id ON requests (issue_id)' }]);
    // v006 (L6) was added after v008 in the chain, so v008 is now second to last.
    expect(MIGRATIONS.at(-1 - V006_MIGRATIONS.length)).toEqual(V008_MIGRATIONS[0]);
  });

  it('an install on v004 upgrades by running exactly v005, v007 and v008; its rows are kept and the ledger takes one row per request on a desk', async () => {
    const runner = fakeRunner();
    await runMigrations(runner, [...V001_MIGRATIONS, ...V002_MIGRATIONS, ...V003_MIGRATIONS, ...V004_MIGRATIONS]);
    expect((await readiness(runner)).pending).toEqual(['v005_01_create_promise_ledger', ...V007_MIGRATIONS.map((migration) => migration.name), 'v008_01_index_requests_issue_id', ...V006_MIGRATIONS.map((migration) => migration.name)]);
    const db = createMemoryTables();
    expect(await db.automation_results.insert(rowOf('automation_results', { issue_id: '1009', fingerprint: 'f' }))).toEqual({ ok: true });
    expect(await runMigrations(runner)).toEqual(['v005_01_create_promise_ledger', ...V007_MIGRATIONS.map((migration) => migration.name), 'v008_01_index_requests_issue_id', ...V006_MIGRATIONS.map((migration) => migration.name)]);
    expect((await readiness(runner)).ready).toBe(true);
    expect(await db.automation_results.find({ issue_id: '1009' })).toHaveLength(1);
    expect(await db.promise_ledger.insert(rowOf('promise_ledger', { desk_id: 'desk-1', issue_id: '1009' }))).toEqual({ ok: true });
    expect(await db.promise_ledger.insert(rowOf('promise_ledger', { desk_id: 'desk-1', issue_id: '1009' }))).toEqual({ ok: false, duplicate: 'PRIMARY' });
  });

  it("customer_message_drafts is a working table, so Remove can clear a sample's draft text (coord, 14 Dec)", async () => {
    expect(isAppendOnly('customer_message_drafts')).toBe(false);
    expect((SCHEMA.customer_message_drafts as { appendOnly?: boolean }).appendOnly).not.toBe(true);
    const db = createMemoryTables();
    await db.customer_message_drafts.insert(rowOf('customer_message_drafts', { draft_id: 'd-1', decision_id: 'dec-1', issue_id: '1004', replaced_at: '2027-01-04T09:00:00.000Z' }));
    expect(await db.customer_message_drafts.removeBefore({ issue_id: '1004' }, { column: 'replaced_at', value: '9999-12-31T23:59:59.999Z' })).toBe(1);
  });

  it('v006 (coord, B item 7): earlier migrations unchanged; the draft history table is created by v006 alone, touching nothing else', async () => {
    expect(chainHash(V001_MIGRATIONS)).toBe(V001_SHA256);
    expect(chainHash(V002_MIGRATIONS)).toBe(V002_SHA256);
    expect(chainHash(V003_MIGRATIONS)).toBe(V003_SHA256);
    expect(chainHash(V004_MIGRATIONS)).toBe(V004_SHA256);
    expect(V006_TABLES).toEqual(['customer_message_drafts']);
    expect(V006_MIGRATIONS.map((migration) => migration.name)).toEqual(['v006_01_create_customer_message_drafts']);
    for (const migration of V006_MIGRATIONS) {
      expect(migration.statement).toMatch(/^CREATE TABLE IF NOT EXISTS customer_message_drafts \(/);
      expect(migration.statement).not.toMatch(/\b(ALTER|DROP|TRUNCATE|DELETE|UPDATE|INSERT|RENAME)\b/i);
    }
    // An install that ran everything before upgrades by running exactly v006, and keeps its rows.
    const runner = fakeRunner();
    await runMigrations(runner, [...V001_MIGRATIONS, ...V002_MIGRATIONS, ...V003_MIGRATIONS, ...V004_MIGRATIONS, ...V005_MIGRATIONS, ...V007_MIGRATIONS, ...V008_MIGRATIONS]);
    expect((await readiness(runner)).pending).toEqual(V006_MIGRATIONS.map((migration) => migration.name));
    const db = createMemoryTables();
    expect(await db.customer_messages.insert(rowOf('customer_messages', { decision_id: 'dec-1', issue_id: '1004', desk_id: 'desk-1' }))).toEqual({ ok: true });
    expect(await runMigrations(runner)).toEqual(V006_MIGRATIONS.map((migration) => migration.name));
    expect(await db.customer_messages.find({ decision_id: 'dec-1' })).toHaveLength(1);
    expect(await db.customer_message_drafts.insert(rowOf('customer_message_drafts', { draft_id: 'd-1', decision_id: 'dec-1', issue_id: '1004' }))).toEqual({ ok: true });
  });

  it('B. a lock is released only by its owner: a stalled holder whose lock was taken over cannot free the new holder\'s', async () => {
    const lock = createMemoryLock();
    expect(await lock.take('2027-01-04T09:00:00.000Z', 'A')).toBe(true);
    // A stalls past 15 minutes; B takes over.
    expect(await lock.take('2027-01-04T09:16:00.000Z', 'B')).toBe(true);
    await lock.release('A');
    expect(await lock.held()).toBe(true);
    expect(await lock.take('2027-01-04T09:17:00.000Z', 'C')).toBe(false);
    await lock.release('B');
    expect(await lock.take('2027-01-04T09:18:00.000Z', 'C')).toBe(true);
    // In SQL, release names the owner.
    const runner = recordingRunner(() => ({ rows: { affectedRows: 1 } }));
    await sqlMigrationLock(runner, async () => undefined).release('owner-1');
    expect(runner.calls[0].query.endsWith('WHERE lock_name = ? AND owner = ?')).toBe(true);
    expect(runner.calls[0].params).toEqual(['migrations', 'owner-1']);
  });

  it('C. a throttled run is recognised when the SDK wraps it in a cause; "ready" is read once per invocation', async () => {
    const wrapped = Object.assign(new Error('Migration failed'), { cause: Object.assign(new Error('x'), { responseDetails: { status: 429 } }) });
    expect(isThrottled(wrapped)).toBe(true);
    expect(isThrottled(Object.assign(new Error('Migration failed'), { cause: new Error('syntax') }))).toBe(false);
    const runner = fakeRunner();
    await runMigrations(runner);
    const list = vi.spyOn(runner, 'list');
    const ready = cachedReadiness(runner);
    await ready();
    await ready();
    expect(list).toHaveBeenCalledTimes(1);
    // Not ready is never kept: the next read asks again.
    const fresh = fakeRunner();
    const freshList = vi.spyOn(fresh, 'list');
    const notYet = cachedReadiness(fresh);
    expect((await notYet()).ready).toBe(false);
    await notYet();
    expect(freshList).toHaveBeenCalledTimes(2);
  });

  it('D. the twin refuses an update that would give two rows the same composite primary key', async () => {
    const db = createMemoryTables();
    await db.mirror_status.insert(rowOf('mirror_status', { decision_id: 'dec', issue_id: '1' }));
    await db.mirror_status.insert(rowOf('mirror_status', { decision_id: 'dec', issue_id: '2' }));
    await expect(db.mirror_status.update({ decision_id: 'dec' }, { issue_id: '3' })).rejects.toSatisfy(
      (error: unknown) => classifySqlError(error).kind === 'duplicate',
    );
    expect(db.dump('mirror_status').map((row) => row.issue_id).sort()).toEqual(['1', '2']);
  });

  it('E. removed rows come back only through findWithRemoved, typed as tombstones that may have only their key', async () => {
    const db = createMemoryTables();
    await db.teams.removeAt(2, { team_id: 't' });
    const [tombstone] = await db.teams.findWithRemoved({ team_id: 't' });
    expect(tombstone).toMatchObject({ team_id: 't', deleted: true, row_revision: 2 });
    expect(tombstone.name ?? null).toBeNull();
    expect(await db.teams.find({ team_id: 't' })).toEqual([]);
  });
});

// ---------------------------------------------------------------- the last round (3) before merge

describe('T-201 round 3', () => {
  const holiday = (holiday_id: string, holiday_date: string) => ({ holiday_id, desk_id: 'd', holiday_date, name: 'Company day' });

  it('A1. a holiday removed, re-added under a new ID, then moved, never comes back from an old replay', async () => {
    const db = createMemoryTables();
    await db.holidays.applyAt(1, holiday('H1', '2027-01-18'));
    await db.holidays.removeAt(2, { holiday_id: 'H1' });
    await db.holidays.applyAt(3, holiday('H2', '2027-01-18'));
    await db.holidays.applyAt(4, holiday('H2', '2027-01-25'));
    // A slow reader replays revision 1.
    await db.holidays.applyAt(1, holiday('H1', '2027-01-18'));
    expect((await db.holidays.find({ desk_id: 'd' })).map((row) => [row.holiday_id, row.holiday_date])).toEqual([['H2', '2027-01-25']]);
    // The date H2 left keeps a tombstone at revision 4.
    expect((await db.holidays.findWithRemoved({ desk_id: 'd', holiday_date: '2027-01-18' }))[0]).toMatchObject({ deleted: true, row_revision: 4 });
  });

  it('A2. an upsert that matches one row by ID and another by date leaves one live holiday on that date', async () => {
    const db = createMemoryTables();
    await db.holidays.applyAt(1, holiday('H1', '2027-01-18'));
    await db.holidays.applyAt(2, holiday('H2', '2027-01-25'));
    await db.holidays.removeAt(3, { holiday_id: 'H1' });
    // H2 moves onto the date H1 left: matches H2 by ID and H1's tombstone by date.
    await db.holidays.applyAt(4, holiday('H2', '2027-01-18'));
    const live = await db.holidays.find({ desk_id: 'd' });
    expect(live.map((row) => [row.holiday_id, row.holiday_date])).toEqual([['H2', '2027-01-18']]);
    const all = db.dump('holidays');
    expect(all.filter((row) => row.holiday_date === '2027-01-18')).toHaveLength(1);
    expect(new Set(all.map((row) => row.holiday_id)).size).toBe(all.length);
    // An older write than the date's row loses, whatever its ID.
    await db.holidays.applyAt(3, holiday('H9', '2027-01-18'));
    expect((await db.holidays.find({ desk_id: 'd' })).map((row) => row.holiday_id)).toEqual(['H2']);
  });

  it('A1 in SQL: a move reads the rows first, skips an older write, and leaves a tombstone on the old date', async () => {
    const queries: string[] = [];
    const runner = recordingRunner((query) => {
      queries.push(query);
      if (query.startsWith('SELECT')) return { rows: [{ holiday_id: 'H2', desk_id: 'd', holiday_date: '2027-01-18', name: 'Company day', row_revision: 3, deleted: 0 }] };
      return { rows: { affectedRows: 1 } };
    });
    await sqlTables(runner).holidays.applyAt(4, holiday('H2', '2027-01-25'));
    expect(queries[0]).toMatch(/^SELECT .* FROM holidays WHERE holiday_id = \? OR \(desk_id = \? AND holiday_date = \?\)$/);
    expect(queries.some((query) => query.startsWith('UPDATE holidays SET holiday_id = ?, deleted = TRUE, row_revision = ? WHERE holiday_id = ? AND row_revision < ?'))).toBe(true);
    expect(queries[queries.length - 1]).toMatch(/^INSERT INTO holidays .* ON DUPLICATE KEY UPDATE /);
    // An older write than a matching row sends nothing after the read.
    const older = recordingRunner((query) =>
      query.startsWith('SELECT') ? { rows: [{ holiday_id: 'H2', desk_id: 'd', holiday_date: '2027-01-18', name: 'x', row_revision: 5, deleted: 0 }] } : { rows: { affectedRows: 1 } },
    );
    await sqlTables(older).holidays.applyAt(4, holiday('H2', '2027-01-25'));
    expect(older.calls).toHaveLength(1);
  });

  it('F1. v002 changes one column per statement, each its own checkpoint', () => {
    for (const migration of V002_MIGRATIONS) {
      expect(migration.statement).toMatch(/^ALTER TABLE \w+ MODIFY COLUMN \w+ [A-Z]+(\(\d+\))? NULL$/);
    }
    expect(V002_MIGRATIONS.map((migration) => migration.name)).toContain('v002_holidays_name');
    expect(new Set(V002_MIGRATIONS.map((migration) => migration.name)).size).toBe(V002_MIGRATIONS.length);
  });

  it('E. a key-only tombstone in the twin has null in its other columns, not undefined', async () => {
    const db = createMemoryTables();
    await db.teams.removeAt(2, { team_id: 't' });
    const [tombstone] = await db.teams.findWithRemoved({ team_id: 't' });
    expect(tombstone).toEqual({ team_id: 't', desk_id: null, name: null, sort: null, row_revision: 2, deleted: true });
  });
});
