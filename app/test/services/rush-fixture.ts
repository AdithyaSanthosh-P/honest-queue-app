/**
 * A small service desk for the rush alert and the Automation action: three requests, the app's
 * comments, Jira's search and fresh reads, and a desk with one reviewer.
 */
import type { Caller, ResolverName, ResultOf } from '../../shared';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import type { AlertJob } from '../../src/services/alert/service';
import { deskService } from '../../src/services/desk/service';
import { createFakeJira, type FakeCall } from '../mocks/fake-jira';
import { createMemoryTables } from '../mocks/memory-tables';

export const SPACE = '10000';
export const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };
export const APP = 'app-1';

export interface Issue {
  id: string;
  key: string;
  summary: string;
  duedate: string | null;
  priority: string;
  restricted?: boolean;
  /** Defaults to the desk's service space. */
  projectId?: string;
  projectType?: string;
}

interface Comment {
  id: string;
  body: unknown;
  jsdPublic: boolean;
  author: { accountId: string };
}

export function setup() {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const issues: Issue[] = [
    { id: '1001', key: 'DESK-1', summary: 'Globex DPA', duedate: '2027-01-05', priority: 'Medium' },
    { id: '1002', key: 'DESK-2', summary: 'Initech SOW', duedate: '2027-01-06', priority: 'Medium' },
    { id: '1009', key: 'DESK-9', summary: 'RUSH: Acquisition NDA', duedate: '2027-01-05', priority: 'Medium' },
  ];
  const comments = new Map<string, Comment[]>();
  const lose = { commentReply: false, commentStatus: 0 };
  let nextComment = 1;
  // Notes are posted to the issue ID; comments are kept per key, as Jira would.
  const keyOf = (path: string) => {
    const ref = /issue\/([A-Z]+-\d+|\d+)\//.exec(path)?.[1] ?? '';
    return issues.find((issue) => issue.id === ref)?.key ?? ref;
  };
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, (call: FakeCall) => {
    const jql = String((call.body as { jql: string }).jql);
    const ids = /id in \(([^)]*)\)/.exec(jql)?.[1]?.split(',').map((id) => id.trim().replace(/"/g, ''));
    const found = ids ? issues.filter((issue) => ids.includes(issue.id)) : issues;
    return {
      status: 200,
      body: {
        issues: found.map((issue) => ({
          id: issue.id,
          key: issue.key,
          fields: {
            summary: issue.summary,
            duedate: issue.duedate,
            priority: { name: issue.priority },
            security: issue.restricted ? { id: '1', name: 'Board only' } : null,
            project: { id: issue.projectId ?? SPACE },
          },
        })),
        isLast: true,
      },
    };
  });
  jira.on('GET', /\/rest\/api\/3\/issue\/\d+\?/, (call: FakeCall) => {
    const id = /issue\/(\d+)\?/.exec(call.path)?.[1];
    const issue = issues.find((candidate) => candidate.id === id);
    if (!issue) return { status: 404 };
    const project = { id: issue.projectId ?? SPACE, projectTypeKey: issue.projectType ?? 'service_desk' };
    return { status: 200, body: { id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, priority: { name: issue.priority }, project } } };
  });
  jira.on('GET', /\/rest\/api\/3\/myself$/, (call: FakeCall) => ({ status: 200, body: { accountId: call.actor === 'app' ? APP : LEAD.accountId, displayName: 'Someone', timeZone: 'UTC' } }));
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [] } });
  jira.on('GET', /\/comment\?/, (call: FakeCall) => {
    const list = [...(comments.get(keyOf(call.path)) ?? [])].reverse();
    return { status: 200, body: { comments: list, total: list.length } };
  });
  jira.on('POST', /\/rest\/api\/3\/issue\/([A-Z]+-\d+|\d+)\/comment$/, (call: FakeCall) => {
    if (lose.commentStatus) return { status: lose.commentStatus, body: { errorMessages: ['refused'] } };
    const key = keyOf(call.path);
    const comment: Comment & { created: string } = { id: String(nextComment++), body: (call.body as { body: unknown }).body, jsdPublic: false, author: { accountId: APP }, created: new Date(clock).toISOString() };
    comments.set(key, [...(comments.get(key) ?? []), comment]);
    if (lose.commentReply) {
      lose.commentReply = false;
      return { status: 500, body: { errorMessages: ['lost'] } };
    }
    return { status: 201, body: { id: comment.id } };
  });

  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => false };
  let clock = Date.parse('2027-01-04T09:00:00.000Z');
  let ids = 0;
  const client = jiraClient(jira, { sleep: async () => undefined });
  const base = { tables: db, jira: client, now: () => new Date((clock += 1000)).toISOString(), newId: (prefix: string) => `${prefix}-${(ids += 1)}` };
  const services = deskService({ ...base, rights });
  const call = async <K extends ResolverName>(name: K, request: unknown): Promise<ResultOf<K>> =>
    (services[name] as (request: unknown, caller: Caller) => Promise<ResultOf<K>>)(request, LEAD);
  const queued: Array<{ job: AlertJob; concurrencyKey: string; delaySeconds?: number }> = [];
  const deps = { ...base, enqueue: async (job: AlertJob, concurrencyKey: string, delaySeconds?: number) => void queued.push({ job, concurrencyKey, ...(delaySeconds === undefined ? {} : { delaySeconds }) }) };
  const notes = (key: string) => (comments.get(key) ?? []).map((comment) => JSON.stringify(comment.body));
  const advance = (minutes: number) => {
    clock += minutes * 60_000;
  };
  return { db, jira, issues, comments, lose, call, deps, queued, notes, advance };
}

export type Setup = ReturnType<typeof setup>;

export const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

/** One reviewer, Ana; DESK-1 and DESK-2 placed (Legal 1 day each); the rush DESK-9 waiting, sized or not. */
export async function desk(t: Setup, rushSized = true, placed: string[] = ['1001', '1002']) {
  const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
  unwrap(await t.call('syncDesk', { deskId }));
  const made = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }, { kind: 'add-reviewer', team: 'team-2', displayName: 'Ana', accountId: null }] }));
  const [team] = made.createdIds as string[];
  const sized = rushSized ? [...placed, '1009'] : placed;
  unwrap(await t.call('editDesk', { deskId, edits: sized.map((id) => ({ kind: 'set-steps', request: id, steps: [{ team, days: 1, reviewer: null }] })) }));
  for (const id of placed) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
  return { deskId };
}

