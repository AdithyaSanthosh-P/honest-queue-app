/**
 * The live half of T-202's Verify: one call per adapter on a site, logged. Every call is a read (a
 * GET or a search), so it changes nothing and is safe on any site. Wire it to a development-only
 * resolver or trigger, run it once on the demo site, and paste the lines into the plan.
 *
 * It reports status codes and counts only, never content from Jira, so the log holds nothing private.
 */
import { canSeeRequest, findNoteWithMarker, getIssueProperty, jqlString, listQueues, listServiceDesks, myPermissions, myself, searchAssignableUsers, searchJql } from './adapters';
import type { JiraClient, JiraResult } from './client';

export interface LiveLine {
  adapter: string;
  actor: 'user' | 'app';
  outcome: string;
}

const outcome = (result: JiraResult<unknown>, describe: (data: unknown) => string): string =>
  result.ok ? `${result.status} ${describe(result.data)}` : `${result.error.status ?? 'no reply'} ${result.error.kind}`;

const count = (data: unknown): string => (Array.isArray(data) ? `${data.length} found` : 'ok');

/** One read per adapter, in a service space the caller names (for example `CLSD` and an issue in it). */
export async function liveCheck(client: JiraClient, target: { projectKey: string; issueKey: string }): Promise<LiveLine[]> {
  const lines: LiveLine[] = [];
  const add = (adapter: string, actor: 'user' | 'app', text: string) => lines.push({ adapter, actor, outcome: text });

  add('myself', 'user', outcome(await myself(client, 'user'), () => 'ok'));
  const app = await myself(client, 'app');
  const desks = await listServiceDesks(client, 'app');
  add('listServiceDesks', 'app', outcome(desks, count));
  const desk = desks.ok ? desks.data.find((candidate) => candidate.projectKey === target.projectKey) : undefined;
  if (desk) add('listQueues', 'app', outcome(await listQueues(client, 'app', desk.id), count));
  else add('listQueues', 'app', `skipped: no service space ${target.projectKey}`);
  add(
    'searchJql',
    'user',
    outcome(await searchJql(client, 'user', { jql: `project = ${jqlString(target.projectKey)}`, fields: ['duedate', 'status'], maxResults: 5 }), (data) =>
      `${(data as { issues: unknown[] }).issues.length} found`,
    ),
  );
  add('searchAssignableUsers', 'user', outcome(await searchAssignableUsers(client, 'user', target.projectKey, ''), count));
  add(
    'myPermissions',
    'user',
    outcome(await myPermissions(client, target.projectKey, ['BROWSE_PROJECTS', 'SERVICEDESK_AGENT', 'ADMINISTER_PROJECTS']), (data) =>
      Object.entries(data as Record<string, boolean>)
        .map(([name, held]) => `${name}=${held ? 'yes' : 'no'}`)
        .join(' '),
    ),
  );
  add('getIssueProperty', 'user', outcome(await getIssueProperty(client, 'user', target.issueKey, 'honestQueue.decision'), (data) => (data === null ? 'none yet' : 'present')));
  add(
    'findNoteWithMarker',
    'app',
    app.ok ? outcome(await findNoteWithMarker(client, target.issueKey, 'honest-queue-live-check', app.data.accountId), (data) => (data === null ? 'none' : 'found')) : 'skipped: no app account',
  );
  add('canSeeRequest', 'user', outcome(await canSeeRequest(client, target.issueKey), (data) => ((data as { visible: boolean }).visible ? 'visible' : 'not visible')));
  return lines;
}
