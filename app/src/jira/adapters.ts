/**
 * The Jira and JSM calls the app makes (plan T-202), each a small typed function over the client.
 * Endpoints and shapes are the ones T-004 tested on the demo site (docs/spikes/T-004.md) and the
 * REST specs list; replies are read defensively, so an unexpected shape is a `failed` error, not a
 * crash.
 *
 * Who calls what as whom: reads for a page or a tool call run as `user`, so Jira's permissions
 * apply. Background work runs as `app`, and checks the person's rights with `checkPermissions`
 * first (T-004 decisions 3 and 6).
 */
import { path, type Actor, type JiraClient, type JiraResult } from './client';

const failed = <T>(detail: string): JiraResult<T> => ({ ok: false, error: { kind: 'failed', status: null, detail } });
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' ? value : typeof value === 'number' ? String(value) : null);

/**
 * A value inside JQL: wrapped in quotes, with backslashes and quotes escaped, so it can't change
 * the query (security review, 4). Use it for every value put into a JQL string.
 */
export function jqlString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** A Jira issue or request key, such as `DESK-102`: checked before any call (security review, 8). */
export function isIssueKey(value: string): boolean {
  return /^[A-Z][A-Z0-9_]{0,254}-[1-9][0-9]{0,17}$/.test(value);
}

/** Unwraps a `{ value }` box, used where the data itself may be `null`. */
function unbox<T>(result: JiraResult<{ value: T }>): JiraResult<T> {
  return result.ok ? { ok: true, status: result.status, data: result.data.value } : result;
}

function map<T, U>(result: JiraResult<T>, read: (data: T) => U | null, what: string): JiraResult<U> {
  if (!result.ok) return result;
  const value = read(result.data);
  return value === null ? failed(`Jira's reply for ${what} wasn't in the expected shape.`) : { ok: true, status: result.status, data: value };
}

// ---------------------------------------------------------------- JQL search

export interface FoundIssue {
  id: string;
  key: string;
  fields: Record<string, unknown>;
}

export interface SearchPage {
  issues: FoundIssue[];
  /** `null` on the last page. */
  nextPageToken: string | null;
}

/** One page of `POST /rest/api/3/search/jql`, asking only for `fields`. */
export async function searchJql(
  client: JiraClient,
  actor: Actor,
  request: { jql: string; fields: string[]; maxResults?: number; nextPageToken?: string | null },
): Promise<JiraResult<SearchPage>> {
  const body: Record<string, unknown> = { jql: request.jql, fields: request.fields, maxResults: request.maxResults ?? 100 };
  if (request.nextPageToken) body.nextPageToken = request.nextPageToken;
  return searchPage(client, actor, body);
}

async function searchPage(client: JiraClient, actor: Actor, body: Record<string, unknown>, deadline?: number): Promise<JiraResult<SearchPage>> {
  const result = await client.call<unknown>(actor, 'POST', path`/rest/api/3/search/jql`, body, { deadline });
  return map(
    result,
    (data) => {
      if (!isObject(data) || !Array.isArray(data.issues)) return null;
      const issues: FoundIssue[] = [];
      for (const issue of data.issues) {
        if (!isObject(issue) || text(issue.id) === null || text(issue.key) === null) return null;
        issues.push({ id: text(issue.id) as string, key: text(issue.key) as string, fields: isObject(issue.fields) ? issue.fields : {} });
      }
      const token = typeof data.nextPageToken === 'string' && data.isLast !== true ? data.nextPageToken : null;
      return { issues, nextPageToken: token };
    },
    'the search',
  );
}

/** Every page of a search, up to `maxIssues` (a desk plans at most 200 requests). */
/** How long a whole multi-page search may take, so a page call finishes inside its 25 seconds. */
export const SEARCH_BUDGET_MS = 15_000;

/**
 * The most issue IDs one search may name in `reconcileIssues` (developer.atlassian.com/cloud/jira/
 * platform/search-and-reconcile/: "API can accept a maximum of 50 reconcile issues").
 */
export const MAX_RECONCILE_ISSUES = 50;

/**
 * Issue IDs as `reconcileIssues` takes them: numbers (`array<integer>` in the REST reference for
 * POST /rest/api/3/search/jql). Only plain numeric IDs, at most `MAX_RECONCILE_ISSUES`.
 */
export function reconcilable(ids: readonly string[]): number[] {
  return ids.filter((id) => /^\d{1,15}$/.test(id)).slice(0, MAX_RECONCILE_ISSUES).map(Number);
}

/**
 * Every page of a search. `reconcileIssues`: issues the search must answer for as Jira holds them
 * now, not as its search index last saw them. Jira's search doesn't promise to show a write at once;
 * naming known issues here does, for those issues only (Atlassian, "Search After Write with Search
 * And Reconcile"). Same endpoint and scope as any search.
 */
export async function searchAll(
  client: JiraClient,
  actor: Actor,
  request: { jql: string; fields: string[]; maxIssues: number; budgetMs?: number; reconcileIssues?: readonly number[] },
): Promise<JiraResult<{ issues: FoundIssue[]; truncated: boolean }>> {
  const cap = Math.max(0, Math.floor(request.maxIssues)); // security review, 9
  // One deadline for the whole search, shared by every page and its retries (security review, 5).
  const deadline = client.now() + (request.budgetMs ?? SEARCH_BUDGET_MS);
  const issues: FoundIssue[] = [];
  const seen = new Set<string>();
  let token: string | null = null;
  for (let page = 0; page < 50; page += 1) {
    if (client.now() >= deadline) return failed('The search ran out of time.');
    const body: Record<string, unknown> = { jql: request.jql, fields: request.fields, maxResults: Math.max(1, Math.min(100, cap - issues.length + 1)) };
    if (token !== null) body.nextPageToken = token;
    if (request.reconcileIssues !== undefined && request.reconcileIssues.length > 0) body.reconcileIssues = request.reconcileIssues.slice(0, MAX_RECONCILE_ISSUES);
    const result = await searchPage(client, actor, body, deadline);
    if (!result.ok) return result;
    issues.push(...result.data.issues);
    token = result.data.nextPageToken;
    if (issues.length > cap) return { ok: true, status: result.status, data: { issues: issues.slice(0, cap), truncated: true } };
    if (token === null) return { ok: true, status: result.status, data: { issues, truncated: false } };
    if (seen.has(token)) return failed('Jira gave the same page twice.');
    seen.add(token);
  }
  return { ok: true, status: 200, data: { issues, truncated: true } };
}

// ---------------------------------------------------------------- service desks and queues

export interface ServiceDesk {
  id: string;
  projectId: string;
  projectKey: string;
  projectName: string;
}

export interface Queue {
  id: string;
  name: string;
  jql: string;
}

/** Reads every page of a JSM list (`values`, `isLastPage`, `start`, `limit`). */
async function allPages<T>(
  client: JiraClient,
  actor: Actor,
  page: (start: number) => ReturnType<typeof path>,
  read: (item: unknown) => T | null,
  what: string,
): Promise<JiraResult<T[]>> {
  const items: T[] = [];
  let start = 0;
  for (let round = 0; round < 50; round += 1) {
    const result = await client.call<unknown>(actor, 'GET', page(start));
    if (!result.ok) return result;
    const data = result.data;
    if (!isObject(data) || !Array.isArray(data.values)) return failed(`Jira's reply for ${what} wasn't in the expected shape.`);
    for (const value of data.values) {
      const item = read(value);
      if (item === null) return failed(`Jira's reply for ${what} wasn't in the expected shape.`);
      items.push(item);
    }
    if (data.isLastPage !== false || data.values.length === 0) return { ok: true, status: result.status, data: items };
    start += data.values.length;
  }
  return { ok: true, status: 200, data: items };
}

/** `GET /rest/servicedeskapi/servicedesk`: the service spaces the actor can see. */
export function listServiceDesks(client: JiraClient, actor: Actor): Promise<JiraResult<ServiceDesk[]>> {
  return allPages(
    client,
    actor,
    (start) => path`/rest/servicedeskapi/servicedesk?${new URLSearchParams({ start: String(start), limit: '50' })}`,
    (item) => {
      if (!isObject(item)) return null;
      const id = text(item.id);
      const projectId = text(item.projectId);
      const projectKey = text(item.projectKey);
      if (id === null || projectId === null || projectKey === null) return null;
      return { id, projectId, projectKey, projectName: text(item.projectName) ?? projectKey };
    },
    'the service spaces',
  );
}

/** `GET /rest/servicedeskapi/servicedesk/{id}/queue`: each queue with its JQL (T-004: the JQL is how the desk reads requests). */
export function listQueues(client: JiraClient, actor: Actor, serviceDeskId: string): Promise<JiraResult<Queue[]>> {
  return allPages(
    client,
    actor,
    (start) => path`/rest/servicedeskapi/servicedesk/${serviceDeskId}/queue?${new URLSearchParams({ start: String(start), limit: '50' })}`,
    (item) => {
      if (!isObject(item)) return null;
      const id = text(item.id);
      const name = text(item.name);
      const jql = text(item.jql);
      return id === null || name === null || jql === null ? null : { id, name, jql };
    },
    'the queues',
  );
}

/**
 * `GET /rest/servicedeskapi/request/{key}` as the user: whether this person can see the customer
 * request in the portal (a reporter, a participant, or shared with their organisation). A 404 means
 * no, which the access rules (T-203) read as `NOT_VISIBLE`.
 */
export async function canSeeRequest(client: JiraClient, requestKey: string): Promise<JiraResult<{ visible: boolean; issueId: string | null }>> {
  if (!isIssueKey(requestKey)) return { ok: true, status: 400, data: { visible: false, issueId: null } };
  const result = await client.call<unknown>('user', 'GET', path`/rest/servicedeskapi/request/${requestKey}`);
  if (!result.ok) {
    if (result.error.kind === 'not-found' || result.error.kind === 'forbidden') return { ok: true, status: result.error.status ?? 404, data: { visible: false, issueId: null } };
    return result;
  }
  return map(result, (data) => (isObject(data) ? { visible: true, issueId: text(data.issueId) } : null), 'the request');
}

/**
 * The one way the portal reads a property (security review, 3): Jira must first show the request
 * to the signed-in user, and only then is the property read as the app, by the issue ID Jira gave,
 * never by a key from a payload.
 */
export async function readPropertyIfVisible<T>(
  client: JiraClient,
  requestKey: string,
  propertyKey: string,
): Promise<JiraResult<{ visible: false } | { visible: true; issueId: string; value: T | null }>> {
  const seen = await canSeeRequest(client, requestKey);
  if (!seen.ok) return seen;
  if (!seen.data.visible || seen.data.issueId === null) return { ok: true, status: seen.status, data: { visible: false } };
  const issueId = seen.data.issueId;
  const property = await getIssueProperty<T>(client, 'app', issueId, propertyKey);
  if (!property.ok) return property;
  return { ok: true, status: property.status, data: { visible: true, issueId, value: property.data } };
}

// ---------------------------------------------------------------- users

export interface JiraUser {
  accountId: string;
  displayName: string;
  avatarUrl: string | null;
}

function readUser(item: unknown): JiraUser | null {
  if (!isObject(item)) return null;
  const accountId = text(item.accountId);
  if (accountId === null) return null;
  const avatars = isObject(item.avatarUrls) ? item.avatarUrls : {};
  return { accountId, displayName: text(item.displayName) ?? 'Someone', avatarUrl: text(avatars['48x48']) ?? text(avatars['24x24']) };
}

/** `GET /rest/api/3/myself`. */
export async function myself(client: JiraClient, actor: Actor): Promise<JiraResult<JiraUser & { accountType: string | null; timeZone: string | null }>> {
  const result = await client.call<unknown>(actor, 'GET', path`/rest/api/3/myself`);
  return map(
    result,
    (data) => {
      const user = readUser(data);
      const record = data as Record<string, unknown>;
      return user === null ? null : { ...user, accountType: text(record.accountType), timeZone: text(record.timeZone) };
    },
    'the signed-in user',
  );
}

/** `GET /rest/api/3/user/assignable/search`: people who can be assigned in a space, for picking reviewers and leads. */
export async function searchAssignableUsers(client: JiraClient, actor: Actor, projectKey: string, query: string): Promise<JiraResult<JiraUser[]>> {
  const params = new URLSearchParams({ project: projectKey, query, maxResults: '20' });
  const result = await client.call<unknown>(actor, 'GET', path`/rest/api/3/user/assignable/search?${params}`);
  return map(
    result,
    (data) => {
      if (!Array.isArray(data)) return null;
      const users = data.map(readUser);
      return users.every((user) => user !== null) ? (users as JiraUser[]) : null;
    },
    'the people search',
  );
}

/** `GET /rest/api/3/user/bulk`: people by account ID (at most 100), for showing a desk's leads by name. */
export async function usersById(client: JiraClient, actor: Actor, accountIds: readonly string[]): Promise<JiraResult<JiraUser[]>> {
  const ids = [...new Set(accountIds)].slice(0, 100);
  if (ids.length === 0) return { ok: true, status: 200, data: [] };
  const params = new URLSearchParams({ maxResults: String(ids.length) });
  for (const id of ids) params.append('accountId', id);
  const result = await client.call<unknown>(actor, 'GET', path`/rest/api/3/user/bulk?${params}`);
  return map(
    result,
    (data) => {
      if (!isObject(data) || !Array.isArray(data.values)) return null;
      const users = data.values.map(readUser);
      return users.every((user) => user !== null) ? (users as JiraUser[]) : null;
    },
    'the people',
  );
}

// ---------------------------------------------------------------- comments (the internal note)

/** Plain paragraphs as Atlassian Document Format. */
export function paragraphs(lines: readonly string[]): Record<string, unknown> {
  return {
    type: 'doc',
    version: 1,
    content: lines.map((line) => ({ type: 'paragraph', content: line === '' ? [] : [{ type: 'text', text: line }] })),
  };
}

/** Every piece of text in an ADF document, joined, for finding a marker. */
export function adfText(node: unknown): string {
  if (!isObject(node)) return '';
  const own = typeof node.text === 'string' ? node.text : '';
  const children = Array.isArray(node.content) ? node.content.map(adfText).join(' ') : '';
  return `${own} ${children}`.trim();
}

/**
 * The newest note holding `marker` (the decision ID) that the app itself wrote as an internal note
 * (`jsdPublic: false`). A customer quoting the ID in a public comment, or an agent's note, doesn't
 * count, so it can't stop the app's own note from being written (security review, 1).
 */
export async function findNoteWithMarker(client: JiraClient, issueKey: string, marker: string, appAccountId: string): Promise<JiraResult<{ commentId: string } | null>> {
  // Every page, newest first, so a busy request with more than one page of comments still finds the
  // note (security review of T-206, 7). Capped, so a request with thousands of comments can't stall a job.
  let lastStatus = 200;
  for (let startAt = 0, page = 0; page < NOTE_PAGES; page += 1) {
    const params = new URLSearchParams({ startAt: String(startAt), maxResults: String(NOTE_PAGE_SIZE), orderBy: '-created' });
    const result = await client.call<unknown>('app', 'GET', path`/rest/api/3/issue/${issueKey}/comment?${params}`);
    const read = unbox(
      map(
        result,
        (data) => {
          if (!isObject(data) || !Array.isArray(data.comments)) return null;
          const found = data.comments.find(
            (comment) =>
              isObject(comment) &&
              comment.jsdPublic === false &&
              isObject(comment.author) &&
              comment.author.accountId === appAccountId &&
              adfText(comment.body).includes(marker),
          );
          const total = typeof data.total === 'number' ? data.total : null;
          return { value: { found: isObject(found) && text(found.id) !== null ? (text(found.id) as string) : null, count: data.comments.length, total } };
        },
        'the notes',
      ),
    );
    if (!read.ok) return read;
    lastStatus = read.status;
    if (read.data.found !== null) return { ok: true, status: read.status, data: { commentId: read.data.found } };
    startAt += read.data.count;
    if (read.data.count === 0 || (read.data.total !== null ? startAt >= read.data.total : read.data.count < NOTE_PAGE_SIZE)) break;
  }
  return { ok: true, status: lastStatus, data: null };
}

/** Comments read per page when looking for the app's note, and the most pages read. */
export const NOTE_PAGE_SIZE = 100;
export const NOTE_PAGES = 20;

/**
 * Writes the app's internal note for one decision, once (security review, 2): it looks for its own
 * note with `marker` first, and after any failure looks again, because Jira may have saved the
 * note even though the reply was an error. The marker is always in the note's text.
 * `POST /rest/api/3/issue/{key}/comment` with `sd.public.comment` `{ internal: true }`: only agents
 * see it (T-004: `jsdPublic: false`).
 */
export async function addInternalNote(
  client: JiraClient,
  issueKey: string,
  marker: string,
  lines: readonly string[],
  options: { appAccountId?: string } = {},
): Promise<JiraResult<{ commentId: string; created: boolean }>> {
  let appAccountId = options.appAccountId;
  if (appAccountId === undefined) {
    const me = await myself(client, 'app');
    if (!me.ok) return me;
    appAccountId = me.data.accountId;
  }
  const existing = await findNoteWithMarker(client, issueKey, marker, appAccountId);
  if (!existing.ok) return existing;
  if (existing.data !== null) return { ok: true, status: existing.status, data: { commentId: existing.data.commentId, created: false } };
  const withMarker = lines.some((line) => line.includes(marker)) ? lines : [...lines, '', `Honest Queue record ${marker}`];
  const body = { body: paragraphs(withMarker), properties: [{ key: 'sd.public.comment', value: { internal: true } }] };
  const posted = await client.call<unknown>('app', 'POST', path`/rest/api/3/issue/${issueKey}/comment`, body);
  if (posted.ok) {
    const id = isObject(posted.data) ? text(posted.data.id) : null;
    if (id !== null) return { ok: true, status: posted.status, data: { commentId: id, created: true } };
  }
  // Failed, or answered without an ID: Jira may still have saved it. Look before anyone retries.
  const after = await findNoteWithMarker(client, issueKey, marker, appAccountId);
  if (after.ok && after.data !== null) return { ok: true, status: after.status, data: { commentId: after.data.commentId, created: true } };
  return posted.ok ? failed("Jira's reply for the new note wasn't in the expected shape.") : posted;
}

// ---------------------------------------------------------------- issue properties

/** `GET /rest/api/3/issue/{key}/properties/{property}`; `null` when the issue has none. */
export async function getIssueProperty<T>(client: JiraClient, actor: Actor, issueKey: string, propertyKey: string): Promise<JiraResult<T | null>> {
  const result = await client.call<unknown>(actor, 'GET', path`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`);
  if (!result.ok && result.error.kind === 'not-found') return { ok: true, status: 404, data: null };
  return unbox(map(result, (data) => (isObject(data) && 'value' in data ? { value: data.value as T } : null), 'the property'));
}

/** Issue property values are limited to 32,768 characters (research §1). */
export const PROPERTY_MAX_CHARACTERS = 32_768;

/** `PUT /rest/api/3/issue/{key}/properties/{property}` with the value as JSON. */
export async function setIssueProperty(client: JiraClient, actor: Actor, issueKey: string, propertyKey: string, value: unknown): Promise<JiraResult<null>> {
  if (value === undefined) return { ok: false, error: { kind: 'bad-request', status: null, detail: 'No property value to write.' } };
  if (JSON.stringify(value).length > PROPERTY_MAX_CHARACTERS) return { ok: false, error: { kind: 'bad-request', status: null, detail: 'The property value is over 32,768 characters.' } };
  const result = await client.call<unknown>(actor, 'PUT', path`/rest/api/3/issue/${issueKey}/properties/${propertyKey}`, value);
  return result.ok ? { ok: true, status: result.status, data: null } : result;
}

// ---------------------------------------------------------------- permissions

export const PROJECT_PERMISSIONS = ['BROWSE_PROJECTS', 'SERVICEDESK_AGENT', 'ADMINISTER_PROJECTS'] as const;
export type ProjectPermission = (typeof PROJECT_PERMISSIONS)[number];

/**
 * `GET /rest/api/3/mypermissions` for the signed-in user: which of the permissions they hold, in one space
 * (by key or ID) or, with no space, globally (such as `ADMINISTER`).
 */
export async function myPermissions(
  client: JiraClient,
  space: string | { projectKey?: string; projectId?: string },
  permissions: readonly string[],
): Promise<JiraResult<Record<string, boolean>>> {
  const scope = typeof space === 'string' ? { projectKey: space } : space;
  const params = new URLSearchParams();
  if (scope.projectKey) params.set('projectKey', scope.projectKey);
  else if (scope.projectId) params.set('projectId', scope.projectId);
  params.set('permissions', permissions.join(','));
  // Always as the user: as the app it would report the app's own wide rights (T-004; security review, 10).
  const result = await client.call<unknown>('user', 'GET', path`/rest/api/3/mypermissions?${params}`);
  return map(
    result,
    (data) => {
      if (!isObject(data) || !isObject(data.permissions)) return null;
      const held = data.permissions;
      // A permission Jira leaves out is not held: fail closed.
      return Object.fromEntries(permissions.map((name) => [name, isObject(held[name]) && held[name].havePermission === true]));
    },
    'the permissions',
  );
}

/**
 * `POST /rest/api/3/permissions/check` for another person, run as the app (the app may check anyone;
 * a user needs Administer Jira to). Answers which project permissions they hold in the space, and
 * which global ones.
 */
export async function checkPermissions(
  client: JiraClient,
  request: { accountId: string; projectId: string; projectPermissions: readonly string[]; globalPermissions?: readonly string[]; issueIds?: readonly string[] },
): Promise<JiraResult<{ project: Record<string, boolean>; global: Record<string, boolean>; issues: Record<string, string[]> }>> {
  const projectId = Number(request.projectId);
  if (!Number.isSafeInteger(projectId)) return { ok: false, error: { kind: 'bad-request', status: null, detail: 'The space ID is not a number.' } };
  const body = {
    accountId: request.accountId,
    // With issue IDs, issue security counts too: the reply lists only the issues the account may open (up to 1000).
    projectPermissions: [
      {
        permissions: [...request.projectPermissions],
        projects: [projectId],
        ...(request.issueIds && request.issueIds.length > 0 ? { issues: request.issueIds.map(Number).filter(Number.isSafeInteger).slice(0, 1000) } : {}),
      },
    ],
    globalPermissions: [...(request.globalPermissions ?? [])],
  };
  const result = await client.call<unknown>('app', 'POST', path`/rest/api/3/permissions/check`, body);
  return map(
    result,
    (data) => {
      if (!isObject(data) || !Array.isArray(data.projectPermissions) || !Array.isArray(data.globalPermissions)) return null;
      const granted = new Set(
        data.projectPermissions
          .filter((entry) => isObject(entry) && Array.isArray(entry.projects) && entry.projects.map(Number).includes(projectId))
          .map((entry) => String((entry as Record<string, unknown>).permission)),
      );
      const global = new Set(data.globalPermissions.map(String));
      const issues: Record<string, string[]> = Object.fromEntries(
        request.projectPermissions.map((name) => [
          name,
          (data.projectPermissions as unknown[])
            .filter((entry): entry is Record<string, unknown> => isObject(entry) && entry.permission === name && Array.isArray(entry.issues))
            .flatMap((entry) => (entry.issues as unknown[]).map(String)),
        ]),
      );
      return {
        issues,
        project: Object.fromEntries(request.projectPermissions.map((name) => [name, granted.has(name)])),
        global: Object.fromEntries((request.globalPermissions ?? []).map((name) => [name, global.has(name)])),
      };
    },
    'the permission check',
  );
}

// ---------------------------------------------------------------- a request's text (intake, T-207)

export interface IssueText {
  key: string;
  summary: string;
  description: string;
  /** Oldest first. */
  comments: Array<{ id: string; author: string; created: string; body: string; restricted: boolean }>;
}

/** The most comments read for proposing steps: the newest ones, put back in order. */
export const INTAKE_COMMENTS = 100;

/**
 * `GET /rest/api/3/issue/{id}` with the summary and description, then the newest comments, as the
 * user: what they can see is what the parser reads. Rich text becomes plain text.
 */
export async function readIssueText(client: JiraClient, issueId: string, actor: Actor = 'user'): Promise<JiraResult<IssueText>> {
  const issue = await client.call<unknown>(actor, 'GET', path`/rest/api/3/issue/${issueId}?${new URLSearchParams({ fields: 'summary,description' })}`);
  if (!issue.ok) return issue;
  const data = issue.data;
  if (!isObject(data) || !isObject(data.fields) || text(data.key) === null) return failed("Jira's reply for the request wasn't in the expected shape.");
  const fields = data.fields;
  const params = new URLSearchParams({ startAt: '0', maxResults: String(INTAKE_COMMENTS), orderBy: '-created' });
  const found = await client.call<unknown>(actor, 'GET', path`/rest/api/3/issue/${issueId}/comment?${params}`);
  if (!found.ok) return found;
  const raw = isObject(found.data) && Array.isArray(found.data.comments) ? found.data.comments : [];
  const comments = raw
    .filter(isObject)
    .map((comment) => ({
      id: text(comment.id) ?? '',
      author: isObject(comment.author) ? (text(comment.author.displayName) ?? 'Someone') : 'Someone',
      created: text(comment.created) ?? '',
      body: typeof comment.body === 'string' ? comment.body : adfText(comment.body),
      // Shown only to a role or group: anyone reading as the app must leave it out.
      restricted: comment.visibility !== undefined && comment.visibility !== null,
    }))
    .filter((comment) => comment.id !== '')
    .reverse();
  return {
    ok: true,
    status: issue.status,
    data: {
      key: text(data.key) as string,
      summary: text(fields.summary) ?? '',
      description: typeof fields.description === 'string' ? fields.description : adfText(fields.description),
      comments,
    },
  };
}
