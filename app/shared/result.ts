/**
 * The result envelope every resolver returns, and the error codes.
 *
 * A resolver never throws to the UI. It returns `{ ok: true, data }` or
 * `{ ok: false, error: { code, message, details? } }`. `message` is plain
 * words a person can read; `code` is what code branches on.
 */

export const ERROR_CODES = [
  'NOT_VISIBLE',
  'NOT_FOUND',
  'INCOMPLETE',
  'STALE',
  'NO_PERMISSION',
  'NOT_CONFIGURED',
  'SETTING_UP',
  'INVALID_INPUT',
  'TOO_LARGE',
  'FAILED',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

/** What each code means, in the words the UI shows when a resolver gives no better message. */
export const ERROR_MEANINGS: Readonly<Record<ErrorCode, string>> = {
  NOT_VISIBLE: "You can't see this request.",
  NOT_FOUND: "We couldn't find that.",
  INCOMPLETE: 'Some inputs are missing, so there is no date yet.',
  STALE: 'This changed since you looked.',
  NO_PERMISSION: "You don't have permission to do this.",
  NOT_CONFIGURED: "This space doesn't have a desk yet.",
  SETTING_UP: 'Honest Queue is still setting up. Try again in a minute.',
  INVALID_INPUT: "That input isn't valid.",
  TOO_LARGE: 'This desk is too large to plan in one go.',
  FAILED: 'Something went wrong. Try again.',
};

/** An error whose `details` are optional or absent. */
export interface AppError<C extends ErrorCode = ErrorCode, D = unknown> {
  code: C;
  message: string;
  details?: D;
}

/** An error that always carries typed `details` (for example `STALE` on accept). */
export interface AppErrorWith<C extends ErrorCode, D> {
  code: C;
  message: string;
  details: D;
}

export interface Ok<T> {
  ok: true;
  data: T;
}

export interface Err<E extends AppError = AppError> {
  ok: false;
  error: E;
}

export type Result<T, E extends AppError = AppError> = Ok<T> | Err<E>;

export function ok<T>(data: T): Ok<T> {
  return { ok: true, data };
}

export function err<C extends ErrorCode>(code: C, message?: string): Err<AppError<C, never>>;
export function err<C extends ErrorCode, D>(code: C, message: string | undefined, details: D): Err<AppErrorWith<C, D>>;
export function err<C extends ErrorCode, D>(code: C, message?: string, details?: D): Err<AppError<C, D>> {
  const error: AppError<C, D> = { code, message: message ?? ERROR_MEANINGS[code] };
  if (details !== undefined) error.details = details;
  return { ok: false, error };
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

/** True for anything shaped like the envelope. Use it on values that crossed the bridge. */
export function isResult(value: unknown): value is Result<unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { ok?: unknown; error?: { code?: unknown; message?: unknown } };
  if (candidate.ok === true) return 'data' in candidate;
  return (
    candidate.ok === false &&
    typeof candidate.error === 'object' &&
    candidate.error !== null &&
    isErrorCode(candidate.error.code) &&
    typeof candidate.error.message === 'string'
  );
}

/** `SETTING_UP` details: the database is being created just after install. */
export interface SettingUpDetails {
  retryAfterSeconds: number;
  /**
   * How far the storage setup got, when it is known: steps done of all of them, and whether it has
   * been pending over 15 minutes (stuck). The admin page shows it, with a button to try again.
   */
  progress?: { done: number; total: number; stuck: boolean };
}
