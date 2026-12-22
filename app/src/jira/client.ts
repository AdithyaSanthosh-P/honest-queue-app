/**
 * Talking to Jira and Jira Service Management (plan T-202): one small client every adapter uses.
 *
 *  - Every call names its actor: `user` (the person whose page or tool call this is, so Jira's own
 *    permissions apply) or `app` (background work with no user; the app holds wide rights, so a
 *    caller that acts for a person checks that person's rights first, T-004 decision 3).
 *  - A 429 is retried after the wait Jira asks for (`Retry-After`, seconds or a date), else a
 *    growing wait, within a budget that leaves room in a function's 25 seconds.
 *  - Failures come back as typed `JiraError`s, never thrown, so services answer in plain words.
 *
 * Paths are built with `path\`…\``, which keeps each value apart from the text around it: the
 * Forge adapter hands them to `route` (which escapes them), and tests see the encoded path.
 * Nothing here imports `@forge/api` at load time, so it is tested without the platform.
 */
import { err, ok, type AppError, type Err, type Result } from '../../shared';

export type Actor = 'user' | 'app';

export type PathValue = string | number | URLSearchParams;

/** A Jira path with its values kept apart from its text. */
export interface JiraPath {
  readonly strings: readonly string[];
  readonly values: readonly PathValue[];
}

/** `path\`/rest/api/3/issue/${key}/properties/${property}\``: values are escaped, never spliced in. */
export function path(strings: TemplateStringsArray, ...values: PathValue[]): JiraPath {
  return { strings: [...strings], values };
}

/** The path as it goes over the wire, for tests and logs. */
export function pathText(target: JiraPath): string {
  return target.strings.reduce((text, part, index) => {
    if (index === 0) return part;
    const value = target.values[index - 1];
    const encoded = value instanceof URLSearchParams ? value.toString() : encodeURIComponent(String(value));
    return `${text}${encoded}${part}`;
  }, '');
}

/** What the client needs from a response. */
export interface JiraResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

/** How a request leaves the app: Forge's `requestJira` on a site, a fake in tests. */
export interface JiraTransport {
  request(actor: Actor, target: JiraPath, init: { method: string; body?: string; headers: Record<string, string> }): Promise<JiraResponse>;
}

/** The real transport, loaded only when used. */
export async function forgeTransport(): Promise<JiraTransport> {
  const { asApp, asUser, route } = await import('@forge/api');
  return {
    async request(actor, target, init) {
      const template = Object.assign([...target.strings], { raw: [...target.strings] }) as unknown as TemplateStringsArray;
      const url = route(template, ...target.values);
      const client = actor === 'user' ? asUser() : asApp();
      return client.requestJira(url, init) as unknown as JiraResponse;
    },
  };
}

// ---------------------------------------------------------------- errors

export type JiraErrorKind =
  /** 400: Jira refused the request as written. */
  | 'bad-request'
  /** 401: no user session, or the app isn't allowed to act for them. */
  | 'unauthorized'
  /** 403: the actor may not do this. */
  | 'forbidden'
  /** 404: not there, or not visible to the actor (Jira doesn't say which). */
  | 'not-found'
  | 'conflict'
  /** 429 after every retry the budget allows. */
  | 'rate-limited'
  /** 5xx, a reply that isn't JSON, or Jira out of reach. */
  | 'failed';

export interface JiraError {
  kind: JiraErrorKind;
  status: number | null;
  /** Jira's own words, for logs only: never show it in a screen or a tool reply (security review, 7). */
  detail: string;
  /** For `rate-limited`: how long Jira asked to wait. */
  retryAfterSeconds?: number;
}

export type JiraResult<T> = { ok: true; status: number; data: T } | { ok: false; error: JiraError };

function kindOf(status: number): JiraErrorKind {
  if (status === 400) return 'bad-request';
  if (status === 401) return 'unauthorized';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'not-found';
  if (status === 409) return 'conflict';
  if (status === 429) return 'rate-limited';
  return 'failed';
}

/** Jira's error body (`errorMessages`, `errors`) in one line. */
export function errorDetail(body: unknown): string {
  const shape = body as { errorMessages?: unknown; errors?: unknown; message?: unknown } | null;
  if (shape === null || typeof shape !== 'object') return '';
  const messages = Array.isArray(shape.errorMessages) ? shape.errorMessages.map(String) : [];
  const fields =
    shape.errors !== null && typeof shape.errors === 'object'
      ? Object.entries(shape.errors as Record<string, unknown>).map(([field, text]) => `${field}: ${String(text)}`)
      : [];
  const single = typeof shape.message === 'string' ? [shape.message] : [];
  return [...messages, ...fields, ...single].join(' ');
}

/** The app's errors a Jira failure can become. */
export type JiraAppError = Err<AppError<'NO_PERMISSION' | 'NOT_FOUND' | 'INVALID_INPUT' | 'FAILED'>>;

/** A Jira failure as the app's own error, in plain words. */
export function toAppError(error: JiraError): JiraAppError {
  switch (error.kind) {
    case 'unauthorized':
    case 'forbidden':
      return err('NO_PERMISSION', "Jira says you don't have permission for this.");
    case 'not-found':
      return err('NOT_FOUND', "Jira couldn't find that, or you can't see it.");
    case 'rate-limited':
      return err('FAILED', 'Jira is busy right now. Try again in a minute.');
    case 'bad-request':
    case 'conflict':
      return err('INVALID_INPUT', 'Jira refused that change.');
    default:
      return err('FAILED', "Couldn't reach Jira. Try again.");
  }
}

// ---------------------------------------------------------------- the client

export interface RetryPolicy {
  /** Retries after the first try. */
  retries: number;
  /** Longest single wait. */
  maxWaitMs: number;
  /** Most waiting in all, so the function finishes inside its 25 seconds. */
  budgetMs: number;
  /** The first wait when Jira names none; doubles each time. */
  baseMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { retries: 3, maxWaitMs: 5_000, budgetMs: 10_000, baseMs: 500 };

/** `Retry-After` in milliseconds: seconds, or an HTTP date; `null` when absent or unreadable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | null {
  if (header === null || header.trim() === '') return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(header);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

export interface CallOptions {
  /** When a whole operation of several calls must finish (from `now()`): no retry waits past it (security review, 5). */
  deadline?: number;
}

export interface JiraClient {
  /** One call. `body` is sent as JSON. A 2xx answers its JSON (or `null` when empty). */
  call<T>(actor: Actor, method: string, target: JiraPath, body?: unknown, options?: CallOptions): Promise<JiraResult<T>>;
  /** The client's clock, for operations that share one deadline. */
  now(): number;
}

export function jiraClient(
  transport: JiraTransport,
  options: { retry?: RetryPolicy; sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): JiraClient {
  const retry = options.retry ?? DEFAULT_RETRY;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = options.now ?? (() => Date.now());
  return {
    now,
    async call<T>(actor: Actor, method: string, target: JiraPath, body?: unknown, callOptions: CallOptions = {}): Promise<JiraResult<T>> {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      const init = { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) };
      let waited = 0;
      for (let attempt = 0; ; attempt += 1) {
        let response: JiraResponse;
        try {
          response = await transport.request(actor, target, init);
        } catch (error) {
          return { ok: false, error: { kind: 'failed', status: null, detail: error instanceof Error ? error.message : 'Jira out of reach' } };
        }
        const text = await response.text().catch(() => '');
        let parsed: unknown = null;
        if (text.trim() !== '') {
          try {
            parsed = JSON.parse(text);
          } catch {
            if (response.status >= 200 && response.status < 300) {
              return { ok: false, error: { kind: 'failed', status: response.status, detail: 'Jira answered with something that is not JSON.' } };
            }
          }
        }
        if (response.status >= 200 && response.status < 300) return { ok: true, status: response.status, data: parsed as T };
        if (response.status === 429) {
          const asked = retryAfterMs(response.headers.get('Retry-After'), now());
          const wait = Math.min(asked ?? retry.baseMs * 2 ** attempt, retry.maxWaitMs);
          const beforeDeadline = callOptions.deadline === undefined || now() + wait < callOptions.deadline;
          if (attempt < retry.retries && waited + wait <= retry.budgetMs && beforeDeadline && (asked === null || asked <= retry.maxWaitMs)) {
            await sleep(wait);
            waited += wait;
            continue;
          }
          return {
            ok: false,
            error: { kind: 'rate-limited', status: 429, detail: errorDetail(parsed), retryAfterSeconds: Math.ceil((asked ?? wait) / 1000) },
          };
        }
        return { ok: false, error: { kind: kindOf(response.status), status: response.status, detail: errorDetail(parsed) } };
      }
    },
  };
}

/** A successful result's data, or the app's error for the failure. */
export function orAppError<T>(result: JiraResult<T>): Result<T, AppError<'NO_PERMISSION' | 'NOT_FOUND' | 'INVALID_INPUT' | 'FAILED'>> {
  return result.ok ? ok(result.data) : toAppError(result.error);
}
