/**
 * The in-memory twin of `src/store/tables.ts` (plan T-201), for tests of the services built on
 * the store. Same interface, same rules: a primary or unique key refuses a second row and names
 * the key the way Forge SQL does; read tables write only newer revisions and keep removals as
 * tombstones (T-005, rule 1); rows are copied in and out, as they would cross the network.
 *
 * Controls for tests: `missingTables()` makes every call fail as a missing table does
 * (`ER_NO_SUCH_TABLE`), and `beforeWrite` lets a test pause or cut off a write half-way.
 */
import { SCHEMA, TABLE_NAMES, type Row, type TableName } from '../../shared/schema';
import { isAppendOnly, isReadTable, keyName, keysOf, type ReadTable } from '../../src/store/schema';
import type { MigrationLock } from '../../src/store/migrations';
import { tombstoneId, type FindOptions, type InsertResult, type ReadTableRepo, type Stored, type TableRepo, type Tables } from '../../src/store/tables';

type AnyRow = Record<string, unknown>;

const copy = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T));

export interface MemoryTables extends Tables {
  /** Every stored row of a table, removed rows included, for assertions. */
  dump(table: TableName): AnyRow[];
  /** From now on every call fails as if the tables didn't exist yet; `false` puts them back. */
  missingTables(missing?: boolean): void;
  /** Runs before each write; throw to cut the write off, or await to pause it. */
  beforeWrite: ((table: TableName, row: AnyRow) => Promise<void> | void) | null;
}

const duplicateError = (key: string, table: string) =>
  Object.assign(new Error('Duplicate entry'), {
    code: 'SQL_EXECUTION_ERROR',
    context: { debug: { code: 'ER_DUP_ENTRY', errno: 1062, message: `Duplicate entry for key '${table}.${key}'` } },
  });

const noTable = () =>
  Object.assign(new Error("Table doesn't exist"), { code: 'SQL_EXECUTION_ERROR', context: { debug: { code: 'ER_NO_SUCH_TABLE', errno: 1146 } } });

export function createMemoryTables(): MemoryTables {
  const data = new Map<TableName, AnyRow[]>(TABLE_NAMES.map((table) => [table, []]));
  let missing = false;
  const state: { beforeWrite: MemoryTables['beforeWrite'] } = { beforeWrite: null };

  const check = () => {
    if (missing) throw noTable();
  };
  const sameKey = (columns: readonly string[], a: AnyRow, b: AnyRow) =>
    columns.every((column) => a[column] === b[column]) && columns.every((column) => a[column] !== null && a[column] !== undefined);
  const matches = (row: AnyRow, where: AnyRow) =>
    Object.entries(where).every(([column, value]) => value === undefined || (value === null ? row[column] === null : row[column] === value));
  const columnsOf = (table: TableName) => Object.keys(SCHEMA[table].columns);

  function repo<T extends TableName>(table: T, withRemoved = false): TableRepo<T> {
    const rows = () => data.get(table) as AnyRow[];
    const keys = keysOf(table);
    return {
      async insert(row): Promise<InsertResult> {
        check();
        const incoming = copy(row) as AnyRow;
        for (const column of columnsOf(table)) if (!(column in incoming)) throw new Error(`${table}.${column} is missing`);
        await state.beforeWrite?.(table, incoming);
        // From here to the push there is no await: the key check and the write are one step, as in SQL.
        check();
        if (rows().some((existing) => sameKey(keys.primaryKey, existing, incoming))) return { ok: false, duplicate: 'PRIMARY' };
        for (const unique of keys.unique ?? []) {
          // SQL lets many rows have NULL in a unique key; so does this.
          if (rows().some((existing) => sameKey(unique, existing, incoming))) return { ok: false, duplicate: keyName('uq', table, unique) };
        }
        if (isReadTable(table)) Object.assign(incoming, { row_revision: 0, deleted: false });
        rows().push(incoming);
        return { ok: true };
      },
      async find(where, options: FindOptions<T> = {}) {
        check();
        let found = rows().filter((row) => matches(row, where as AnyRow));
        if (isReadTable(table) && !withRemoved) found = found.filter((row) => row.deleted !== true);
        if (options.anyOf) {
          const { column, values } = options.anyOf;
          found = found.filter((row) => values.includes(row[column] as string | number));
        }
        if (options.above) {
          const { column, value } = options.above;
          found = found.filter((row) => (row[column] as number | string) > value);
        }
        for (const [column, way] of [...(options.orderBy ?? [])].reverse()) {
          found = [...found].sort((a, b) => {
            const left = a[column] as string | number;
            const right = b[column] as string | number;
            const order = left < right ? -1 : left > right ? 1 : 0;
            return way === 'desc' ? -order : order;
          });
        }
        if (options.limit !== undefined) found = found.slice(0, Math.max(0, Math.floor(options.limit)));
        return copy(found) as Array<Stored<T>>;
      },
      async update(where, set, below) {
        check();
        const changes = Object.fromEntries(Object.entries(copy(set) as AnyRow).filter(([, value]) => value !== undefined));
        if (Object.keys(changes).length === 0) return 0;
        await state.beforeWrite?.(table, { ...(where as AnyRow), ...changes });
        // After any pause, the predicate, the key checks and the change happen together, as in SQL (review, 7).
        check();
        const targets = rows().filter(
          (row) => matches(row, where as AnyRow) && (!below || (row[below.column] as number) < below.value),
        );
        // Every key, composite ones included, is checked across the whole table as it would be after the change (re-check, D).
        const after = rows().map((row) => (targets.includes(row) ? { ...row, ...changes } : row));
        for (const unique of [keys.primaryKey, ...(keys.unique ?? [])]) {
          if (!unique.some((column) => column in changes)) continue;
          for (const [index, row] of after.entries()) {
            if (after.some((other, at) => at !== index && sameKey(unique, other, row))) {
              throw duplicateError(unique === keys.primaryKey ? 'PRIMARY' : keyName('uq', table, unique), table);
            }
          }
        }
        for (const target of targets) Object.assign(target, changes);
        return targets.length;
      },
      async removeBefore(where, before) {
        check();
        if (isAppendOnly(table) || isReadTable(table)) throw new Error(`${table} keeps its rows: nothing is taken away from it.`);
        await state.beforeWrite?.(table, { ...(where as AnyRow) });
        check();
        const all = rows();
        const going = all.filter((row) => matches(row, where as AnyRow) && (row[before.column] as string | number) < before.value);
        data.set(table, all.filter((row) => !going.includes(row)));
        return going.length;
      },
    };
  }

  function readRepo<T extends ReadTable>(table: T): ReadTableRepo<T> {
    const base = repo(table);
    const rows = () => data.get(table) as AnyRow[];
    const primary = keysOf(table).primaryKey;
    const uniques = keysOf(table).unique ?? [];
    return {
      find: base.find,
      findWithRemoved: repo(table, true).find as ReadTableRepo<T>['findWithRemoved'],
      async applyAt(revision, row) {
        check();
        const incoming = copy(row) as AnyRow;
        await state.beforeWrite?.(table, { ...incoming, row_revision: revision });
        // Read again after any pause: another reader may have written meanwhile. Same rules as SQL:
        // every row the write could land on, by its ID or by another unique key, must be older;
        // a row moving away from its unique value leaves a tombstone there; the row holding the
        // value takes the new ID (re-check, A1 and A2).
        const byId = rows().find((candidate) => sameKey(primary, candidate, incoming));
        const byUnique = rows().filter((candidate) => uniques.some((unique) => sameKey(unique, candidate, incoming)));
        if ([byId, ...byUnique].some((existing) => existing !== undefined && (existing.row_revision as number) >= revision)) return;
        if (byId !== undefined && uniques.length > 0 && uniques.some((unique) => unique.some((name) => byId[name] !== incoming[name]))) {
          Object.assign(byId, {
            [primary[0]]: tombstoneId(table, uniques[0].map((name) => byId[name])),
            deleted: true,
            row_revision: revision,
          });
        }
        const target = byUnique[0] ?? rows().find((candidate) => sameKey(primary, candidate, incoming));
        if (!target) {
          rows().push({ ...incoming, row_revision: revision, deleted: false });
          return;
        }
        Object.assign(target, incoming, { row_revision: revision, deleted: false });
      },
      async removeAt(revision, key) {
        check();
        const given = Object.keys(key as AnyRow).filter((name) => (key as AnyRow)[name] !== undefined);
        if (given.length !== primary.length || !primary.every((name) => (key as AnyRow)[name] !== undefined && (key as AnyRow)[name] !== null)) {
          throw new Error(`Removing from ${table} needs its whole primary key (${primary.join(', ')}) and nothing else.`);
        }
        await state.beforeWrite?.(table, { ...(key as AnyRow), deleted: true, row_revision: revision });
        const existing = rows().find((row) => sameKey(primary, row, key as AnyRow));
        // Not there yet: keep a tombstone of the key, so a delayed older write stays hidden (review, 2).
        if (!existing) {
          // Every other column is null, as SQL stores it (re-check, E).
          const empty = Object.fromEntries(Object.keys(SCHEMA[table].columns).map((name) => [name, null]));
          rows().push({ ...empty, ...copy(key as AnyRow), row_revision: revision, deleted: true });
        }
        else if ((existing.row_revision as number) < revision) Object.assign(existing, { deleted: true, row_revision: revision });
      },
    };
  }

  const appendOnly = <T extends TableName>(full: TableRepo<T>) => ({ insert: full.insert, find: full.find });
  const tables = Object.fromEntries(
    TABLE_NAMES.map((table) => [table, isReadTable(table) ? readRepo(table) : isAppendOnly(table) ? appendOnly(repo(table)) : repo(table)]),
  ) as unknown as Tables;
  Object.assign(tables, {
    dump: (table: TableName) => copy(data.get(table) ?? []),
    missingTables: (value = true) => {
      missing = value;
    },
  });
  // A test sets `beforeWrite` on the returned object; the repositories read it from `state`.
  Object.defineProperty(tables, 'beforeWrite', {
    get: () => state.beforeWrite,
    set: (hook: MemoryTables['beforeWrite']) => {
      state.beforeWrite = hook;
    },
  });
  return tables as MemoryTables;
}

/** A row with every column, from the given values and plain defaults, for tests. */
export function rowOf<T extends TableName>(table: T, values: Partial<Row<T>>): Row<T> {
  const defaults: AnyRow = {};
  for (const [name, column] of Object.entries(SCHEMA[table].columns as Record<string, { kind: string; nullable: boolean }>)) {
    if (column.nullable) defaults[name] = null;
    else if (column.kind === 'int') defaults[name] = 0;
    else if (column.kind === 'bool') defaults[name] = false;
    else if (column.kind === 'json') defaults[name] = [];
    else if (column.kind === 'date') defaults[name] = '2027-01-04';
    else if (column.kind === 'datetime') defaults[name] = '2027-01-04T09:00:00.000Z';
    else defaults[name] = `${name}-1`;
  }
  return { ...defaults, ...values } as Row<T>;
}

/** The in-memory twin of the migration lock: owned, expiring, and freed only by its owner, like the real one. */
export function createMemoryLock(minutes = 15): MigrationLock {
  let holder: { owner: string; expiresAt: number } | null = null;
  return {
    async take(nowIso, owner) {
      const now = new Date(nowIso).getTime();
      if (holder !== null && holder.expiresAt > now) return false;
      holder = { owner, expiresAt: now + minutes * 60_000 };
      return true;
    },
    async release(owner) {
      if (holder?.owner === owner) holder = null;
    },
    async held() {
      return holder !== null;
    },
  };
}
