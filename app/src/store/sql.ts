/**
 * Talking to Forge SQL (plan T-201): one small interface the repositories use, the real adapter
 * over `@forge/sql`, how its errors are told apart, and how values cross the boundary.
 *
 * Findings from spike T-005 this relies on:
 *  - a duplicate key fails with `context.debug.code` `ER_DUP_ENTRY` (errno 1062) and a message
 *    naming the key: `…for key 'desk_revisions.PRIMARY'` or `…for key 'desk_revisions.uq_…'`;
 *  - a missing table fails with `ER_NO_SUCH_TABLE` (errno 1146): the "setting up" signal;
 *  - JSON columns come back parsed; `DATETIME(3)` comes back as `2026-12-11 19:24:18.281` (UTC).
 */
import type { TableName } from '../../shared/schema';
import { storedColumns } from './schema';

/** What a statement returns: rows for a read, a count for a write. */
export interface SqlResult {
  rows: unknown;
}

/** The one thing the repositories need from a database. */
export interface SqlRunner {
  execute(query: string, params: readonly SqlValue[]): Promise<SqlResult>;
}

export type SqlValue = string | number | boolean | null;

/** The real database: `@forge/sql`, loaded only when used, so tests never touch it. */
export async function forgeRunner(): Promise<SqlRunner> {
  const { sql } = await import('@forge/sql');
  return {
    execute: (query, params) => sql.prepare<unknown>(query).bindParams(...(params as SqlValue[])).execute() as Promise<SqlResult>,
  };
}

/** How many rows a write changed. */
export function affectedRows(result: SqlResult): number {
  const rows = result.rows as { affectedRows?: unknown } | null;
  return rows !== null && typeof rows === 'object' && typeof rows.affectedRows === 'number' ? rows.affectedRows : 0;
}

// ---------------------------------------------------------------- errors

export type SqlFailure =
  /** A row with that key exists. `key` is `PRIMARY` or a unique key's name. */
  | { kind: 'duplicate'; key: string }
  /** The table isn't there yet: the app is still setting up. */
  | { kind: 'no-table' }
  | { kind: 'other' };

/** Tells a duplicate key and a missing table apart from everything else. */
export function classifySqlError(error: unknown): SqlFailure {
  const shape = error as { code?: unknown; errno?: unknown; message?: unknown; context?: { debug?: { code?: unknown; errno?: unknown; message?: unknown } } } | null;
  if (shape === null || typeof shape !== 'object') return { kind: 'other' };
  const debug = shape.context?.debug ?? {};
  const code = debug.code ?? shape.code;
  const errno = debug.errno ?? shape.errno;
  const message = String(debug.message ?? shape.message ?? '');
  if (code === 'ER_NO_SUCH_TABLE' || errno === 1146) return { kind: 'no-table' };
  if (code === 'ER_DUP_ENTRY' || errno === 1062) {
    const named = /for key '([^']+)'/.exec(message)?.[1] ?? '';
    return { kind: 'duplicate', key: named.slice(named.lastIndexOf('.') + 1) || 'PRIMARY' };
  }
  return { kind: 'other' };
}

// ---------------------------------------------------------------- values

/** `2027-01-04T09:00:00.000Z` becomes `2027-01-04 09:00:00.000`, as `DATETIME(3)` takes it (UTC). */
export function toSqlDateTime(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Not a date and time: ${iso}`);
  return parsed.toISOString().replace('T', ' ').replace('Z', '');
}

/** `2027-01-04 09:00:00.000` (UTC) becomes `2027-01-04T09:00:00.000Z`. */
export function fromSqlDateTime(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  const text = String(value);
  const iso = text.includes('T') ? text : `${text.replace(' ', 'T')}${/[zZ]|[+-]\d\d:?\d\d$/.test(text) ? '' : 'Z'}`;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) throw new Error(`Not a date and time from the database: ${text}`);
  return parsed.toISOString();
}

function fromSqlDate(value: unknown): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

/** One value on its way into the database. */
export function toSqlValue(kind: string, value: unknown): SqlValue {
  if (value === null || value === undefined) return null;
  switch (kind) {
    case 'json':
      return JSON.stringify(value);
    case 'datetime':
      return toSqlDateTime(String(value));
    case 'bool':
      return Boolean(value);
    case 'int':
      return Number(value);
    default:
      return String(value);
  }
}

/** One value on its way out of the database. */
export function fromSqlValue(kind: string, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  switch (kind) {
    case 'json':
      return typeof value === 'string' ? JSON.parse(value) : value;
    case 'datetime':
      return fromSqlDateTime(value);
    case 'date':
      return fromSqlDate(value);
    case 'bool':
      return value === true || value === 1 || value === '1';
    case 'int':
      return typeof value === 'number' ? value : Number(value);
    default:
      return String(value);
  }
}

/** A whole row read from a table, with every column turned back into its TypeScript value. */
export function decodeRow(table: TableName, raw: Record<string, unknown>): Record<string, unknown> {
  const row: Record<string, unknown> = {};
  for (const [name, column] of storedColumns(table)) row[name] = fromSqlValue(column.kind, raw[name]);
  return row;
}

/** The kind of one stored column, for encoding a value of it. */
export function columnKind(table: TableName, name: string): string {
  const found = storedColumns(table).find(([column]) => column === name);
  if (!found) throw new Error(`${table} has no column ${name}`);
  return found[1].kind;
}
