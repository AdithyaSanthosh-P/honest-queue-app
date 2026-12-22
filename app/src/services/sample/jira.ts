/**
 * The Jira calls only the sample desk makes (plan T-208), each one as tested on the demo site in
 * T-004 (docs/spikes/T-004.md) and each covered by a scope the app already has:
 *
 * | Call | Scope |
 * |---|---|
 * | `POST /rest/api/3/project` (service space from the legal template) | manage:jira-configuration |
 * | `GET …/servicedesk/{id}/requesttype`, `…/requesttype/{id}/field` | read:servicedesk-request |
 * | `POST /rest/servicedeskapi/request` | write:servicedesk-request |
 * | `PUT /rest/api/3/issue/{key}` (label, due date), `DELETE /rest/api/3/issue/{id}` | write:jira-work |
 *
 * The app never deletes a space (Astra's final review, finding 1): a space can hold work that isn't
 * the sample's, so "Remove sample data" deletes only the requests it recorded making and leaves the
 * space for a Jira admin, who must check it before deleting it (the app can't see every request).
 */
import { jqlString, searchJql } from '../../jira/adapters';
import { path, type JiraClient, type JiraResult } from '../../jira/client';
import { descriptionOf, SAMPLE_LABEL, SPACE_TEMPLATE, spaceName, type FixtureRequest } from './fixture';

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : typeof value === 'number' ? String(value) : null);

function shapeless<T>(what: string): JiraResult<T> {
  return { ok: false, error: { kind: 'failed', status: 200, detail: `Jira's reply for ${what} wasn't in the expected shape.` } };
}

export interface CreatedSpace {
  projectId: string;
  projectKey: string;
}

/** Creates a service space as the app, led by `leadAccountId`. Takes about 23 s (T-004): run it from the queue. */
export async function createSpace(jira: JiraClient, key: string, leadAccountId: string): Promise<JiraResult<CreatedSpace>> {
  const created = await jira.call<unknown>('app', 'POST', path`/rest/api/3/project`, {
    key,
    name: spaceName(key),
    projectTypeKey: 'service_desk',
    projectTemplateKey: SPACE_TEMPLATE,
    description: 'Made by Honest Queue\'s "Create sample desk". Remove it with "Remove sample data" on Get started.',
    assigneeType: 'UNASSIGNED',
    leadAccountId,
  });
  if (!created.ok) return created;
  const projectId = isObject(created.data) ? text(created.data.id) : null;
  const projectKey = isObject(created.data) ? text(created.data.key) : null;
  if (projectId === null || projectKey === null) return shapeless('the new space');
  return { ok: true, status: created.status, data: { projectId, projectKey } };
}

export interface RequestType {
  id: string;
  name: string;
}

export interface RequestField {
  fieldId: string;
  required: boolean;
  /** `jiraSchema.type`: `string`, `date`, `number`, `option`, ... */
  type: string | null;
  /** The first value a select field allows, if it has a list. */
  firstValid: string | null;
}

export async function requestTypes(jira: JiraClient, serviceDeskId: string): Promise<JiraResult<RequestType[]>> {
  const result = await jira.call<unknown>('app', 'GET', path`/rest/servicedeskapi/servicedesk/${serviceDeskId}/requesttype?${new URLSearchParams({ limit: '50' })}`);
  if (!result.ok) return result;
  if (!isObject(result.data) || !Array.isArray(result.data.values)) return shapeless('the request types');
  const types: RequestType[] = [];
  for (const value of result.data.values) {
    const id = isObject(value) ? text(value.id) : null;
    if (id !== null) types.push({ id, name: text((value as Record<string, unknown>).name) ?? id });
  }
  return { ok: true, status: result.status, data: types };
}

export async function requestFields(jira: JiraClient, serviceDeskId: string, requestTypeId: string): Promise<JiraResult<RequestField[]>> {
  const result = await jira.call<unknown>('app', 'GET', path`/rest/servicedeskapi/servicedesk/${serviceDeskId}/requesttype/${requestTypeId}/field`);
  if (!result.ok) return result;
  if (!isObject(result.data) || !Array.isArray(result.data.requestTypeFields)) return shapeless('the request fields');
  const fields: RequestField[] = [];
  for (const value of result.data.requestTypeFields) {
    if (!isObject(value)) continue;
    const fieldId = text(value.fieldId);
    if (fieldId === null) continue;
    const valid = Array.isArray(value.validValues) ? value.validValues : [];
    fields.push({
      fieldId,
      required: value.required === true,
      type: isObject(value.jiraSchema) ? text(value.jiraSchema.type) : null,
      firstValid: isObject(valid[0]) ? text(valid[0].value) : null,
    });
  }
  return { ok: true, status: result.status, data: fields };
}

/**
 * The field values for one sample request: summary and description, then every other field the
 * request type requires, filled by its type (T-004: a judge's site can require other fields than
 * ours). Answers the names of required fields it can't fill, so the step can say which.
 */
export function fieldValues(request: FixtureRequest, fields: readonly RequestField[]): { values: Record<string, unknown>; unfillable: string[] } {
  const values: Record<string, unknown> = { summary: request.summary, description: descriptionOf(request) };
  const unfillable: string[] = [];
  for (const field of fields) {
    if (!field.required || field.fieldId in values) continue;
    if (field.firstValid !== null) values[field.fieldId] = field.type === 'array' ? [{ id: field.firstValid }] : { id: field.firstValid };
    else if (field.type === 'date') values[field.fieldId] = request.deadline;
    else if (field.type === 'string') values[field.fieldId] = request.summary;
    else if (field.type === 'number') values[field.fieldId] = 1;
    else unfillable.push(field.fieldId);
  }
  return { values, unfillable };
}

export interface CreatedRequest {
  issueId: string;
  issueKey: string;
}

/** Raises one customer request as the app (T-004: never the plain issue call, which makes no request). */
export async function createRequest(jira: JiraClient, serviceDeskId: string, requestTypeId: string, values: Record<string, unknown>): Promise<JiraResult<CreatedRequest>> {
  const created = await jira.call<unknown>('app', 'POST', path`/rest/servicedeskapi/request`, { serviceDeskId, requestTypeId, requestFieldValues: values });
  if (!created.ok) return created;
  const issueId = isObject(created.data) ? text(created.data.issueId) : null;
  const issueKey = isObject(created.data) ? text(created.data.issueKey) : null;
  if (issueId === null || issueKey === null) return shapeless('the new request');
  return { ok: true, status: created.status, data: { issueId, issueKey } };
}

/** Sets the promised date (Jira's due date, which the desk reads) and the sample label. */
export function labelAndDue(jira: JiraClient, issueKey: string, due: string): Promise<JiraResult<unknown>> {
  return jira.call('app', 'PUT', path`/rest/api/3/issue/${issueKey}`, { fields: { duedate: due, labels: [SAMPLE_LABEL] } });
}

export function deleteIssue(jira: JiraClient, issueId: string): Promise<JiraResult<unknown>> {
  return jira.call('app', 'DELETE', path`/rest/api/3/issue/${issueId}`);
}

/** A space by key, as the app sees it (`GET /rest/api/3/project/{key}`, read:jira-work); `null` if there is none. */
export async function spaceByKey(jira: JiraClient, key: string): Promise<JiraResult<{ projectId: string; projectKey: string; name: string } | null>> {
  const found = await jira.call<unknown>('app', 'GET', path`/rest/api/3/project/${key}`);
  if (!found.ok) return found.error.kind === 'not-found' ? { ok: true, status: 404, data: null } : found;
  const projectId = isObject(found.data) ? text(found.data.id) : null;
  if (projectId === null) return shapeless('the space');
  return { ok: true, status: found.status, data: { projectId, projectKey: key, name: text((found.data as Record<string, unknown>).name) ?? key } };
}

/**
 * The IDs of requests still in a space, as the app sees them, up to `limit`: what Remove tells the
 * admin is left in the sample space. Never used to pick anything to delete. Jira's search can lag,
 * so it may still list requests deleted moments ago: the caller leaves out the ones it deleted.
 */
export async function requestsLeftIn(jira: JiraClient, projectKey: string, limit = 50): Promise<JiraResult<{ issueIds: string[]; more: boolean }>> {
  const found = await searchJql(jira, 'app', { jql: `project = ${jqlString(projectKey)} ORDER BY created ASC`, fields: ['summary'], maxResults: limit });
  if (!found.ok) return found;
  return { ok: true, status: found.status, data: { issueIds: found.data.issues.map((issue) => issue.id), more: found.data.nextPageToken !== null || found.data.issues.length > limit } };
}
