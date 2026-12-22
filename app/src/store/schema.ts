/**
 * The SQL the app's storage is built from (plan T-201), generated from the agreed description in
 * `shared/schema.ts` so the two can't drift (a test compares them).
 *
 * What the store adds to the shared description:
 *  - `row_revision` and `deleted` on every read table (T-005, rule 1). Catch-up writes a row only
 *    when its revision is newer than the one that last wrote it, and a removal is a tombstone
 *    with its revision, so two readers that overlap can never move data backward.
 *  - From v002, on read tables only the primary key is required: a removal that arrives before
 *    its row is a tombstone written from the key alone (Codex's review, 2). Live rows are always
 *    written whole by `applyAt`, and reads leave tombstones out.
 *  - A read table's other unique keys stay unique (holidays: one per desk and date). Re-adding a
 *    value whose row is a tombstone updates that row in place, new ID included, so live rows stay
 *    unique and the new ID wins (Codex's re-check, A).
 *
 * MIGRATIONS ARE NEVER EDITED ONCE SHIPPED. v001 was deployed to development (4.1.0, f1a977c), so
 * its SQL is pinned by a hash in the tests. Any change to a table is a new migration at the end
 * of the chain (v002, v003, ...), written so it upgrades a database that has the old shape.
 *
 * Column types: IDs and short text are `VARCHAR(n)`; longer text is `TEXT`; whole numbers
 * `BIGINT`; yes/no `BOOLEAN`; dates `DATE`; times `DATETIME(3)` in UTC; JSON `JSON`.
 * Every statement is `IF NOT EXISTS`, so the chain is safe to run again (T-005).
 */
import { SCHEMA, type TableName } from '../../shared/schema';

/** Tables that are only ever inserted into: their repositories have no `update`. */
export const APPEND_ONLY_TABLES = ['desk_revisions', 'audit_log'] as const satisfies readonly TableName[];
export type AppendOnlyTable = (typeof APPEND_ONLY_TABLES)[number];
export const isAppendOnly = (table: TableName): table is AppendOnlyTable => (APPEND_ONLY_TABLES as readonly string[]).includes(table);

/** Read tables: rebuilt from `desk_revisions` by catch-up, so each row carries its revision. */
export const READ_TABLES = [
  'teams',
  'reviewers',
  'absences',
  'holidays',
  'requests',
  'steps',
  'decisions',
  'decision_impacts',
] as const satisfies readonly TableName[];

export type ReadTable = (typeof READ_TABLES)[number];

export const isReadTable = (table: TableName): table is ReadTable => (READ_TABLES as readonly string[]).includes(table);

/** Text longer than this is stored as `TEXT`, not `VARCHAR`. */
const VARCHAR_LIMIT = 2000;

export type AnyColumn = { kind: string; nullable: boolean; max?: number };

/** The SQL type of one column. */
export function sqlType(column: AnyColumn): string {
  switch (column.kind) {
    case 'id':
    case 'text':
      return column.max !== undefined && column.max <= VARCHAR_LIMIT ? `VARCHAR(${column.max})` : 'TEXT';
    case 'int':
      return 'BIGINT';
    case 'bool':
      return 'BOOLEAN';
    case 'date':
      return 'DATE';
    case 'datetime':
      return 'DATETIME(3)';
    case 'json':
      return 'JSON';
    default:
      throw new Error(`No SQL type for column kind ${column.kind}`);
  }
}

/** The name of a unique key or index: `uq_desk_revisions_desk_id_retry_id`. Duplicate-key errors name it. */
export function keyName(prefix: 'uq' | 'ix', table: TableName, columns: readonly string[]): string {
  return `${prefix}_${table}_${columns.join('_')}`;
}

/** Every column of a table as stored, the store's own columns last. */
export function storedColumns(table: TableName): Array<[string, AnyColumn]> {
  const columns = Object.entries(SCHEMA[table].columns as Record<string, AnyColumn>);
  if (isReadTable(table)) {
    columns.push(['row_revision', { kind: 'int', nullable: false }], ['deleted', { kind: 'bool', nullable: false }]);
  }
  return columns;
}

interface Keys {
  primaryKey: readonly string[];
  unique?: readonly (readonly string[])[];
  indexes?: readonly (readonly string[])[];
}

export const keysOf = (table: TableName): Keys => SCHEMA[table] as Keys;

/**
 * `CREATE TABLE IF NOT EXISTS …` for one table, with its keys and indexes: the v001 shape, as
 * shipped. Frozen: change a table with a new migration, never here (the v001 hash test checks).
 */
export function createTableSql(table: TableName): string {
  const keys = keysOf(table);
  const lines = storedColumns(table).map(([name, column]) => {
    const defaults = name === 'deleted' ? ' DEFAULT FALSE' : name === 'row_revision' ? ' DEFAULT 0' : '';
    return `  ${name} ${sqlType(column)} ${column.nullable ? 'NULL' : 'NOT NULL'}${defaults}`;
  });
  lines.push(`  PRIMARY KEY (${keys.primaryKey.join(', ')})`);
  for (const unique of keys.unique ?? []) lines.push(`  UNIQUE KEY ${keyName('uq', table, unique)} (${unique.join(', ')})`);
  for (const index of keys.indexes ?? []) lines.push(`  KEY ${keyName('ix', table, index)} (${index.join(', ')})`);
  return `CREATE TABLE IF NOT EXISTS ${table} (\n${lines.join(',\n')}\n)`;
}

/** A read table's columns that v001 required and v002 lets be NULL: everything but the key and the store's own. */
export function relaxedColumns(table: ReadTable): Array<[string, AnyColumn]> {
  const primary = keysOf(table).primaryKey;
  return storedColumns(table).filter(([name, column]) => !column.nullable && !primary.includes(name) && name !== 'row_revision' && name !== 'deleted');
}

/** v002 for one column: NULL-able from now on. One column per statement, as Forge promises no more (re-check, F1). */
export function relaxColumnSql(table: ReadTable, name: string, column: AnyColumn): string {
  return `ALTER TABLE ${table} MODIFY COLUMN ${name} ${sqlType(column)} NULL`;
}

/** Whether a stored column must have a value, after every migration has run. */
export function isRequired(table: TableName, name: string): boolean {
  const column = storedColumns(table).find(([candidate]) => candidate === name)?.[1];
  if (!column || column.nullable) return false;
  if (!isReadTable(table)) return true;
  return keysOf(table).primaryKey.includes(name) || name === 'row_revision' || name === 'deleted';
}

export interface Migration {
  /** Never renamed once released: the runner records which names have run. */
  name: string;
  statement: string;
}

/** The tables v001 created, as shipped. A table added later is created by its own migration. */
export const V001_TABLES = [
  'desks',
  'teams',
  'reviewers',
  'absences',
  'holidays',
  'requests',
  'steps',
  'proposals',
  'previews',
  'desk_revisions',
  'decisions',
  'decision_impacts',
  'mirror_status',
  'audit_log',
  'seed_registry',
] as const satisfies readonly TableName[];

/** v001, as shipped to development (4.1.0): one CREATE per table. Frozen, and pinned by a hash in the tests. */
export const V001_MIGRATIONS: readonly Migration[] = V001_TABLES.map((table, index) => ({
  name: `v001_${String(index + 1).padStart(2, '0')}_create_${table}`,
  statement: createTableSql(table),
}));

/**
 * v002: read tables require only their key, so a removal can be a key-only tombstone. One
 * statement per column, each its own checkpoint: the first install's chain spans more than a
 * minute of the 25-DDL limit, and a throttled run answers busy and carries on later.
 */
export const V002_MIGRATIONS: readonly Migration[] = READ_TABLES.flatMap((table) =>
  relaxedColumns(table).map(([name, column]) => ({ name: `v002_${table}_${name}`, statement: relaxColumnSql(table, name, column) })),
);

/** The tables v003 creates (wave 2, feature B): new tables only, so nothing that holds data is touched. */
export const V003_TABLES = ['customer_messages'] as const satisfies readonly TableName[];

/** v003: one CREATE per new table, at the end of the chain. Pinned by its hash once shipped. */
export const V003_MIGRATIONS: readonly Migration[] = V003_TABLES.map((table, index) => ({
  name: `v003_${String(index + 1).padStart(2, '0')}_create_${table}`,
  statement: createTableSql(table),
}));

/** The tables v004 creates (wave 2, J follow-up): the Automation action's reused answers. */
export const V004_TABLES = ['automation_results'] as const satisfies readonly TableName[];

/** v004: one CREATE per new table, at the end of the chain. Pinned by its hash once shipped. */
export const V004_MIGRATIONS: readonly Migration[] = V004_TABLES.map((table, index) => ({
  name: `v004_${String(index + 1).padStart(2, '0')}_create_${table}`,
  statement: createTableSql(table),
}));

/** The tables v005 creates (wave 2, D): the promise ledger behind the promise dashboard. */
export const V005_TABLES = ['promise_ledger'] as const satisfies readonly TableName[];

/** v005: one CREATE per new table, at the end of the chain. Pinned by its hash once shipped. */
export const V005_MIGRATIONS: readonly Migration[] = V005_TABLES.map((table, index) => ({
  name: `v005_${String(index + 1).padStart(2, '0')}_create_${table}`,
  statement: createTableSql(table),
}));

/**
 * v008 (review of D, SHOULD 2): an index on requests(issue_id). The trigger, the alert and the
 * ledger look a request up by its issue on every event; v001 only indexed the key. (v006 is lane
 * L6's; v007 is L1's portal slots.) TiDB accepts IF NOT EXISTS on CREATE INDEX, so a re-run is safe.
 */
export const V008_MIGRATIONS: readonly Migration[] = [
  { name: 'v008_01_index_requests_issue_id', statement: 'CREATE INDEX IF NOT EXISTS ix_requests_issue_id ON requests (issue_id)' },
];

/** The tables v007 creates (wave 2, E; v005 is L2's, v006 is L6's): the portal's offered dates and the customers' picks. */
export const V007_TABLES = ['slot_offers', 'slot_picks'] as const satisfies readonly TableName[];

/** v007: one CREATE per new table, at the end of the chain. Pinned by its hash once shipped. */
export const V007_MIGRATIONS: readonly Migration[] = V007_TABLES.map((table, index) => ({
  name: `v007_${String(index + 1).padStart(2, '0')}_create_${table}`,
  statement: createTableSql(table),
}));

/** The tables v006 creates (coord's review of B, item 7): earlier customer message drafts. */
export const V006_TABLES = ['customer_message_drafts'] as const satisfies readonly TableName[];

/** v006: one CREATE per new table, at the end of the chain. Pinned by its hash once shipped. */
export const V006_MIGRATIONS: readonly Migration[] = V006_TABLES.map((table, index) => ({
  name: `v006_${String(index + 1).padStart(2, '0')}_create_${table}`,
  statement: createTableSql(table),
}));

/** The one migration chain, in order. A later change is a new entry at the end, never an edit to a shipped one. */
export const MIGRATIONS: readonly Migration[] = [...V001_MIGRATIONS, ...V002_MIGRATIONS, ...V003_MIGRATIONS, ...V004_MIGRATIONS, ...V005_MIGRATIONS, ...V007_MIGRATIONS, ...V008_MIGRATIONS, ...V006_MIGRATIONS];
