/**
 * One repository per table (plan T-201), over any `SqlRunner`. The same `Tables` interface has an
 * in-memory twin in `test/mocks/memory-tables.ts`, and both pass the same behaviour tests.
 *
 * Read tables (see `READ_TABLES`) are written only through `applyAt` and `removeAt`, which never
 * move a row backward: a write lands only when its revision is newer than the row's (T-005,
 * rule 1). Their reads leave out removed rows. A removal that arrives before its row still
 * leaves a tombstone (Codex's review, 2).
 *
 * `desk_revisions` and `audit_log` are append-only: their repositories have no `update` (review, 5).
 * Every column name is checked against the schema before it reaches SQL (review, 6).
 */
import { createHash } from 'node:crypto';
import { TABLE_NAMES, type Row, type TableName } from '../../shared/schema';
import { isAppendOnly, isReadTable, keysOf, storedColumns, type AppendOnlyTable, type ReadTable } from './schema';
import { affectedRows, classifySqlError, columnKind, decodeRow, toSqlValue, type SqlRunner, type SqlValue } from './sql';

/** A read table's row, with the revision that last wrote it. */
export type Stored<T extends TableName> = Row<T> & (T extends ReadTable ? { row_revision: number; deleted: boolean } : unknown);

export type InsertResult = { ok: true } | { ok: false; duplicate: string };

/**
 * A removed row of a read table. It may hold only its key: a removal that arrived before its row
 * is written from the key alone (re-check, E).
 */
export type Tombstone<T extends TableName> = { [C in keyof Row<T>]: Row<T>[C] | null } & { row_revision: number; deleted: true };

export interface FindOptions<T extends TableName> {
  orderBy?: ReadonlyArray<readonly [keyof Row<T> & string, 'asc' | 'desc']>;
  limit?: number;
  /** Only rows whose column is above this value: a number, or a date-time in the ISO form the app writes. */
  above?: { column: keyof Row<T> & string; value: number | string };
  /** Only rows whose column holds one of these values (`IN`); an empty list finds nothing. */
  anyOf?: { column: keyof Row<T> & string; values: readonly (string | number)[] };
}

export interface TableRepo<T extends TableName> {
  /** A new row. A duplicate names the key: `PRIMARY` or a unique key such as `uq_desk_revisions_desk_id_retry_id`. */
  insert(row: Row<T>): Promise<InsertResult>;
  find(where: Partial<Row<T>>, options?: FindOptions<T>): Promise<Array<Stored<T>>>;
  /** Sets columns on matching rows; answers how many changed. `where` may compare one number column with `below`. */
  update(where: Partial<Row<T>>, set: Partial<Row<T>>, below?: { column: keyof Row<T> & string; value: number }): Promise<number>;
  /**
   * Takes away matching rows whose column is below a value (a date-time compares as text, which
   * orders correctly in the ISO form the app writes); answers how many went. Only for working
   * tables such as `previews`: never on the append-only history or a read table.
   */
  removeBefore(where: Partial<Row<T>>, before: { column: keyof Row<T> & string; value: string | number }): Promise<number>;
}

export interface ReadTableRepo<T extends ReadTable> extends Omit<TableRepo<T>, 'insert' | 'update' | 'removeBefore'> {
  /** Live rows and tombstones together, for catch-up and tests. */
  findWithRemoved(where: Partial<Row<T>>, options?: FindOptions<T>): Promise<Array<Stored<T> | Tombstone<T>>>;
  /** Writes the row as of `revision`, unless a newer revision already wrote it. */
  applyAt(revision: number, row: Row<T>): Promise<void>;
  /** Marks the row removed as of `revision`, unless a newer revision already wrote it. */
  removeAt(revision: number, key: Partial<Row<T>>): Promise<void>;
}

export type AppendOnlyRepo<T extends AppendOnlyTable> = Omit<TableRepo<T>, 'update' | 'removeBefore'>;

export type Tables = {
  [T in TableName]: T extends ReadTable ? ReadTableRepo<T> : T extends AppendOnlyTable ? AppendOnlyRepo<T> : TableRepo<T>;
};

// ---------------------------------------------------------------- SQL

function whereSql(table: TableName, where: Record<string, unknown>): { sql: string; params: SqlValue[] } {
  const parts: string[] = [];
  const params: SqlValue[] = [];
  for (const [name, value] of Object.entries(where)) {
    if (value === undefined) continue;
    columnKind(table, name); // refuses a name that isn't a column (review, 6)
    if (value === null) parts.push(`${name} IS NULL`);
    else {
      parts.push(`${name} = ?`);
      params.push(toSqlValue(columnKind(table, name), value));
    }
  }
  return { sql: parts.length === 0 ? '' : ` WHERE ${parts.join(' AND ')}`, params };
}

const columnList = (table: TableName) => storedColumns(table).map(([name]) => name);

function sqlRepo<T extends TableName>(runner: SqlRunner, table: T, withRemoved = false): TableRepo<T> {
  const names = columnList(table);
  return {
    async insert(row) {
      const own = names.filter((name) => name !== 'row_revision' && name !== 'deleted');
      const values = own.map((name) => toSqlValue(columnKind(table, name), (row as Record<string, unknown>)[name]));
      try {
        await runner.execute(`INSERT INTO ${table} (${own.join(', ')}) VALUES (${own.map(() => '?').join(', ')})`, values);
        return { ok: true };
      } catch (error) {
        const failure = classifySqlError(error);
        if (failure.kind === 'duplicate') return { ok: false, duplicate: failure.key };
        throw error;
      }
    },
    async find(where, options = {}) {
      const filter = { ...(where as Record<string, unknown>) };
      if (isReadTable(table) && !withRemoved) filter.deleted = false;
      const filtered = whereSql(table, filter);
      let sql = filtered.sql;
      const params = [...filtered.params];
      if (options.anyOf) {
        const kind = columnKind(table, options.anyOf.column);
        if (options.anyOf.values.length === 0) return [];
        sql = `${sql === '' ? ' WHERE' : `${sql} AND`} ${options.anyOf.column} IN (${options.anyOf.values.map(() => '?').join(', ')})`;
        params.push(...options.anyOf.values.map((value) => toSqlValue(kind, value)));
      }
      if (options.above) {
        columnKind(table, options.above.column);
        sql = `${sql === '' ? ' WHERE' : `${sql} AND`} ${options.above.column} > ?`;
        params.push(options.above.value);
      }
      for (const [name] of options.orderBy ?? []) columnKind(table, name);
      const order = options.orderBy?.length ? ` ORDER BY ${options.orderBy.map(([name, way]) => `${name} ${way === 'desc' ? 'DESC' : 'ASC'}`).join(', ')}` : '';
      const limit = options.limit !== undefined ? ` LIMIT ${Math.max(0, Math.floor(options.limit))}` : '';
      const result = await runner.execute(`SELECT ${names.join(', ')} FROM ${table}${sql}${order}${limit}`, params);
      return ((result.rows as Array<Record<string, unknown>>) ?? []).map((raw) => decodeRow(table, raw) as Stored<T>);
    },
    async update(where, set, below) {
      const assignments = Object.entries(set as Record<string, unknown>).filter(([, value]) => value !== undefined);
      if (assignments.length === 0) return 0;
      const setSql = assignments.map(([name]) => `${name} = ?`).join(', ');
      const setParams = assignments.map(([name, value]) => toSqlValue(columnKind(table, name), value));
      const filter = whereSql(table, where as Record<string, unknown>);
      let sql = filter.sql;
      const params = [...setParams, ...filter.params];
      if (below) {
        columnKind(table, below.column);
        sql = `${sql === '' ? ' WHERE' : `${sql} AND`} ${below.column} < ?`;
        params.push(below.value);
      }
      return affectedRows(await runner.execute(`UPDATE ${table} SET ${setSql}${sql}`, params));
    },
    async removeBefore(where, before) {
      if (isAppendOnly(table) || isReadTable(table)) throw new Error(`${table} keeps its rows: nothing is taken away from it.`);
      const filter = whereSql(table, where as Record<string, unknown>);
      const kind = columnKind(table, before.column);
      const sql = `${filter.sql === '' ? ' WHERE' : `${filter.sql} AND`} ${before.column} < ?`;
      return affectedRows(await runner.execute(`DELETE FROM ${table}${sql}`, [...filter.params, toSqlValue(kind, before.value)]));
    },
  };
}

function sqlReadRepo<T extends ReadTable>(runner: SqlRunner, table: T): ReadTableRepo<T> {
  const base = sqlRepo(runner, table);
  const own = columnList(table).filter((name) => name !== 'row_revision' && name !== 'deleted');
  const primary = new Set(keysOf(table).primaryKey);
  // With a second unique key (holidays), a re-add can land on a tombstone through that key: then
  // the key columns move too, so the new ID wins (re-check, A).
  const moves = (keysOf(table).unique ?? []).length > 0;
  return {
    find: base.find,
    findWithRemoved: sqlRepo(runner, table, true).find as ReadTableRepo<T>['findWithRemoved'],
    async applyAt(revision, row) {
      const incoming = row as Record<string, unknown>;
      if (moves) {
        // A table with a second unique key (holidays): look at every row this write could land on,
        // by its ID or by that key. An older write than any of them never wins, whatever its ID;
        // and a row moving away from its old value leaves a tombstone there (re-check, A1).
        const uniques = keysOf(table).unique ?? [];
        const [pk] = keysOf(table).primaryKey;
        const clauses = [`${pk} = ?`, ...uniques.map((unique) => `(${unique.map((name) => `${name} = ?`).join(' AND ')})`)];
        const params = [toSqlValue(columnKind(table, pk), incoming[pk]), ...uniques.flatMap((unique) => unique.map((name) => toSqlValue(columnKind(table, name), incoming[name])))];
        const result = await runner.execute(`SELECT ${columnList(table).join(', ')} FROM ${table} WHERE ${clauses.join(' OR ')}`, params);
        const found = (Array.isArray(result.rows) ? (result.rows as Array<Record<string, unknown>>) : []).map((raw) => decodeRow(table, raw));
        if (found.some((existing) => (existing.row_revision as number) >= revision)) return;
        const same = found.find((existing) => existing[pk] === incoming[pk]);
        const movedAway = same !== undefined && uniques.some((unique) => unique.some((name) => same[name] !== incoming[name]));
        if (same !== undefined && movedAway) {
          await runner.execute(`UPDATE ${table} SET ${pk} = ?, deleted = TRUE, row_revision = ? WHERE ${pk} = ? AND row_revision < ?`, [
            tombstoneId(table, uniques[0].map((name) => same[name])),
            revision,
            toSqlValue(columnKind(table, pk), incoming[pk]),
            revision,
          ]);
        }
      }
      const values = own.map((name) => toSqlValue(columnKind(table, name), incoming[name]));
      // Every column is set only when this revision is newer; `row_revision` goes last, because
      // MySQL assigns left to right and the comparisons must read the old value (T-005, rule 1).
      const newer = 'row_revision < VALUES(row_revision)';
      const updates = [...own.filter((name) => moves || !primary.has(name)), 'deleted'].map((name) => `${name} = IF(${newer}, VALUES(${name}), ${name})`);
      updates.push('row_revision = GREATEST(row_revision, VALUES(row_revision))');
      await runner.execute(
        `INSERT INTO ${table} (${own.join(', ')}, row_revision, deleted) VALUES (${own.map(() => '?').join(', ')}, ?, FALSE) ON DUPLICATE KEY UPDATE ${updates.join(', ')}`,
        [...values, revision],
      );
    },
    async removeAt(revision, key) {
      // An upsert of the key: a tombstone even when the row isn't there yet (review, 2).
      const columns = [...primary];
      const values = keyValues(table, columns, key as Record<string, unknown>);
      await runner.execute(
        `INSERT INTO ${table} (${columns.join(', ')}, row_revision, deleted) VALUES (${columns.map(() => '?').join(', ')}, ?, TRUE) ON DUPLICATE KEY UPDATE deleted = IF(row_revision < VALUES(row_revision), TRUE, deleted), row_revision = GREATEST(row_revision, VALUES(row_revision))`,
        [...values, revision],
      );
    },
  };
}

/**
 * The ID of the tombstone a row leaves on the unique value it moved away from: the same for the
 * same table and value, so two readers that overlap write the same tombstone.
 */
export function tombstoneId(table: TableName, values: readonly unknown[]): string {
  return `~${createHash('sha1').update(`${table}|${values.map(String).join('|')}`).digest('hex')}`;
}

/** The values of exactly the primary key's columns, in order; anything else is refused. */
export function keyValues(table: TableName, columns: readonly string[], key: Record<string, unknown>): SqlValue[] {
  const given = Object.keys(key).filter((name) => key[name] !== undefined);
  if (given.length !== columns.length || !columns.every((name) => key[name] !== undefined && key[name] !== null)) {
    throw new Error(`Removing from ${table} needs its whole primary key (${columns.join(', ')}) and nothing else.`);
  }
  return columns.map((name) => toSqlValue(columnKind(table, name), key[name]));
}

/** The repository without `update` or `removeBefore`, for an append-only table (review, 5). */
function appendOnly<T extends TableName>(repo: TableRepo<T>): Omit<TableRepo<T>, 'update' | 'removeBefore'> {
  return { insert: repo.insert, find: repo.find };
}

/** Every table's repository over one database. */
export function sqlTables(runner: SqlRunner): Tables {
  const entries = TABLE_NAMES.map((table) => [
    table,
    isReadTable(table) ? sqlReadRepo(runner, table) : isAppendOnly(table) ? appendOnly(sqlRepo(runner, table)) : sqlRepo(runner, table),
  ]);
  return Object.fromEntries(entries) as Tables;
}
