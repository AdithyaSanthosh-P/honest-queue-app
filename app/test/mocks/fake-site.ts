/**
 * A small Jira Service Management site for end-to-end tests: service spaces, requests with labels,
 * due dates, comments and issue properties, people with their rights, and the portal's view of a
 * request. Calls made "as the user" answer for whoever `as()` last named, as Jira answers for the
 * signed-in person.
 */
import { createFakeJira, type FakeCall, type FakeJira } from './fake-jira';

export interface SiteProject {
  id: string;
  key: string;
  name: string;
  deskId: string;
}

export interface SiteIssue {
  id: string;
  key: string;
  projectId: string;
  summary: string;
  duedate: string | null;
  labels: string[];
  /** The portal customer who raised it, if any. */
  reporter: string | null;
  comments: Array<{ id: string; body: unknown; jsdPublic: boolean; author: string; created: string }>;
  properties: Record<string, unknown>;
  /** Wave 2: the priority's name, an issue security level (restricted) and when it was resolved. */
  priority: string;
  restricted: boolean;
  resolutiondate: string | null;
}

export interface SitePerson {
  accountId: string;
  displayName: string;
  /** Administer Jira, and Browse, agent and admin rights in every space. */
  admin: boolean;
}

export const APP_ACCOUNT = 'app-honest-queue';

export interface FakeSite {
  jira: FakeJira;
  projects: SiteProject[];
  issues: SiteIssue[];
  people: SitePerson[];
  /** Calls made as the user answer for this person from now on. */
  as(accountId: string): void;
  /** The next reply of this kind is lost after Jira did the work (a 500 the caller can't trust). */
  loseNext(kind: 'request' | 'project'): void;
}

export function createFakeSite(options: {
  people: SitePerson[];
  projects?: SiteProject[];
  issues?: Array<Partial<SiteIssue> & { id: string; key: string; projectId: string }>;
}): FakeSite {
  const jira = createFakeJira();
  const people = options.people;
  const projects: SiteProject[] = [...(options.projects ?? [])];
  const issues: SiteIssue[] = (options.issues ?? []).map((issue) => ({
    summary: '',
    duedate: null,
    labels: [],
    reporter: null,
    comments: [],
    properties: {},
    priority: 'Medium',
    restricted: false,
    resolutiondate: null,
    ...issue,
  }));
  let current = people[0].accountId;
  const lose = new Set<string>();
  let nextId = 1;
  const body = (call: FakeCall) => call.body as Record<string, unknown>;
  const person = () => people.find((candidate) => candidate.accountId === current);
  const byKeyOrId = (value: string) => issues.find((issue) => issue.key === value || issue.id === value);
  const lost = (kind: string) => (lose.delete(kind) ? { status: 500, body: { errorMessages: ['lost'] } } : null);

  // ---- spaces
  jira.on('POST', /\/rest\/api\/3\/project$/, (call) => {
    const { key, name } = body(call) as { key: string; name: string };
    if (projects.some((project) => project.key === key || project.name === name)) return { status: 400, body: { errors: { projectKey: 'taken' } } };
    const project = { id: String(21000 + nextId++), key, name, deskId: String(100 + nextId) };
    projects.push(project);
    return lost('project') ?? { status: 201, body: { id: Number(project.id), key } };
  });
  jira.on('DELETE', /\/rest\/api\/3\/project\/\d+\?enableUndo=false$/, (call) => {
    const id = /project\/(\d+)/.exec(call.path)?.[1];
    const at = projects.findIndex((project) => project.id === id);
    if (at < 0) return { status: 404 };
    projects.splice(at, 1);
    for (let index = issues.length - 1; index >= 0; index -= 1) if (issues[index].projectId === id) issues.splice(index, 1);
    return { status: 204 };
  });
  jira.on('GET', /\/rest\/api\/3\/project\/[A-Z]+$/, (call) => {
    const project = projects.find((candidate) => candidate.key === call.path.split('/').pop());
    return project ? { status: 200, body: { id: project.id, key: project.key, name: project.name } } : { status: 404 };
  });
  jira.on('GET', /servicedesk\?/, () => ({
    status: 200,
    body: { values: projects.map((project) => ({ id: project.deskId, projectId: project.id, projectKey: project.key, projectName: project.name })), isLastPage: true },
  }));
  jira.on('GET', /requesttype\?/, { status: 200, body: { values: [{ id: '55', name: 'Request a contract review' }] } });
  jira.on('GET', /requesttype\/55\/field$/, {
    status: 200,
    body: {
      requestTypeFields: [
        { fieldId: 'summary', required: true, jiraSchema: { type: 'string' } },
        { fieldId: 'description', required: true, jiraSchema: { type: 'string' } },
      ],
    },
  });

  // ---- requests
  jira.on('POST', /\/rest\/servicedeskapi\/request$/, (call) => {
    const { serviceDeskId, requestFieldValues } = body(call) as { serviceDeskId: string; requestFieldValues: { summary: string } };
    const project = projects.find((candidate) => candidate.deskId === serviceDeskId);
    if (!project) return { status: 404 };
    const count = issues.filter((issue) => issue.projectId === project.id).length + 1;
    const issue: SiteIssue = {
      id: String(40000 + nextId++),
      key: `${project.key}-${count}`,
      projectId: project.id,
      summary: requestFieldValues.summary,
      duedate: null,
      labels: [],
      reporter: null,
      comments: [],
      properties: {},
      priority: 'Medium',
      restricted: false,
      resolutiondate: null,
    };
    issues.push(issue);
    return lost('request') ?? { status: 201, body: { issueId: issue.id, issueKey: issue.key } };
  });
  jira.on('PUT', /\/rest\/api\/3\/issue\/[A-Z]+-\d+$/, (call) => {
    const issue = byKeyOrId(call.path.split('/').pop() as string);
    if (!issue) return { status: 404 };
    const fields = (body(call) as { fields: { duedate?: string; labels?: string[] } }).fields;
    if (fields.duedate !== undefined) issue.duedate = fields.duedate;
    if (fields.labels !== undefined) issue.labels = fields.labels;
    return { status: 204 };
  });
  jira.on('DELETE', /\/rest\/api\/3\/issue\/\d+$/, (call) => {
    const at = issues.findIndex((issue) => issue.id === call.path.split('/').pop());
    if (at < 0) return { status: 404 };
    issues.splice(at, 1);
    return { status: 204 };
  });
  // One issue as Jira holds it now (wave 2: the rush alert's fresh read, the promise ledger's resolution).
  jira.on('GET', /\/rest\/api\/3\/issue\/[^/?]+\?/, (call) => {
    const issue = byKeyOrId(call.path.split('/')[5].split('?')[0]);
    if (!issue) return { status: 404 };
    return {
      status: 200,
      body: {
        id: issue.id,
        key: issue.key,
        fields: {
          summary: issue.summary,
          description: '',
          duedate: issue.duedate,
          priority: { name: issue.priority },
          project: { id: issue.projectId, projectTypeKey: 'service_desk' },
          resolutiondate: issue.resolutiondate,
        },
      },
    };
  });
  jira.on('POST', /search\/jql$/, (call) => {
    const jql = String(body(call).jql);
    // By ID (the rush alert asks which moved requests it may name): security level and space.
    const ids = /id in \(([^)]*)\)/.exec(jql)?.[1]?.split(',').map((id) => id.trim().replace(/"/g, ''));
    if (ids !== undefined) {
      const found = issues.filter((issue) => ids.includes(issue.id));
      return {
        status: 200,
        body: { issues: found.map((issue) => ({ id: issue.id, key: issue.key, fields: { security: issue.restricted ? { id: '1', name: 'Restricted' } : null, project: { id: issue.projectId } } })), isLast: true },
      };
    }
    const key = /project = "?([A-Z]+)"?/.exec(jql)?.[1];
    const project = projects.find((candidate) => candidate.key === key);
    const label = /labels = "?([\w-]+)"?/.exec(jql)?.[1];
    const found = issues.filter((issue) => issue.projectId === project?.id && (label === undefined || issue.labels.includes(label)));
    return { status: 200, body: { issues: found.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: issue.projectId } } })), isLast: true } };
  });

  // ---- properties and notes (the mirror)
  jira.on('GET', /\/properties\/[\w.]+$/, (call) => {
    const parts = call.path.split('/');
    const issue = byKeyOrId(parts[5]);
    const name = parts[7];
    if (!issue || !(name in issue.properties)) return { status: 404 };
    return { status: 200, body: { key: name, value: issue.properties[name] } };
  });
  jira.on('PUT', /\/properties\/[\w.]+$/, (call) => {
    const parts = call.path.split('/');
    const issue = byKeyOrId(parts[5]);
    if (!issue) return { status: 404 };
    issue.properties[parts[7]] = call.body;
    return { status: 200 };
  });
  jira.on('GET', /\/rest\/api\/3\/issue\/[^/]+\/comment\?/, (call) => {
    const issue = byKeyOrId(call.path.split('/')[5]);
    if (!issue) return { status: 404 };
    const newest = [...issue.comments].reverse();
    return {
      status: 200,
      body: {
        startAt: 0,
        total: newest.length,
        comments: newest.map((comment) => ({ id: comment.id, jsdPublic: comment.jsdPublic, author: { accountId: comment.author }, body: comment.body, created: comment.created })),
      },
    };
  });
  jira.on('POST', /\/rest\/api\/3\/issue\/[^/]+\/comment$/, (call) => {
    const issue = byKeyOrId(call.path.split('/')[5]);
    if (!issue) return { status: 404 };
    const sent = body(call) as { body: unknown; properties?: Array<{ value: { internal: boolean } }> };
    const comment = { id: `c${nextId++}`, body: sent.body, jsdPublic: !(sent.properties?.[0]?.value.internal ?? false), author: call.actor === 'app' ? APP_ACCOUNT : current, created: new Date().toISOString() };
    issue.comments.push(comment);
    return { status: 201, body: { id: comment.id, created: comment.created } };
  });

  // ---- people and rights
  jira.on('GET', /\/rest\/api\/3\/myself$/, (call) => {
    if (call.actor === 'app') return { status: 200, body: { accountId: APP_ACCOUNT, displayName: 'Honest Queue', accountType: 'app' } };
    const who = person();
    return who ? { status: 200, body: { accountId: who.accountId, displayName: who.displayName, accountType: 'atlassian', timeZone: 'UTC' } } : { status: 401 };
  });
  jira.on('GET', /user\/bulk/, () => ({ status: 200, body: { values: people.map((who) => ({ accountId: who.accountId, displayName: who.displayName })) } }));
  jira.on('GET', /\/rest\/api\/3\/mypermissions\?/, (call) => {
    const asked = (new URLSearchParams(call.path.split('?')[1]).get('permissions') ?? '').split(',');
    const admin = person()?.admin === true;
    return { status: 200, body: { permissions: Object.fromEntries(asked.map((name) => [name, { havePermission: admin }])) } };
  });
  jira.on('POST', /\/rest\/api\/3\/permissions\/check$/, (call) => {
    const sent = body(call) as { accountId: string; projectPermissions: Array<{ permissions: string[]; projects: number[]; issues?: number[] }>; globalPermissions?: string[] };
    const admin = people.find((who) => who.accountId === sent.accountId)?.admin === true;
    const asked = sent.projectPermissions[0];
    return {
      status: 200,
      body: {
        globalPermissions: admin ? (sent.globalPermissions ?? []) : [],
        projectPermissions: admin ? asked.permissions.map((permission) => ({ permission, projects: asked.projects, issues: asked.issues ?? [] })) : [],
      },
    };
  });
  // The portal: Jira shows a request to its reporter (and to admins).
  jira.on('GET', /\/rest\/servicedeskapi\/request\/[A-Z]+-\d+$/, (call) => {
    const issue = byKeyOrId(call.path.split('/').pop() as string);
    const who = person();
    if (!issue || !who || (issue.reporter !== who.accountId && !who.admin)) return { status: 404 };
    return { status: 200, body: { issueId: issue.id, issueKey: issue.key, reporter: issue.reporter === null ? null : { accountId: issue.reporter } } };
  });

  // Comments on a customer request through the JSM API (wave 2, B): plain-text bodies, public or not.
  jira.on('GET', /\/rest\/servicedeskapi\/request\/[^/]+\/comment\?/, (call) => {
    const issue = byKeyOrId(call.path.split('/')[4]);
    if (!issue) return { status: 404 };
    const query = new URLSearchParams(call.path.split('?')[1]);
    const shown = issue.comments.filter((comment) => (comment.jsdPublic ? query.get('public') !== 'false' : query.get('internal') !== 'false'));
    return {
      status: 200,
      body: { start: 0, size: shown.length, isLastPage: true, values: shown.map((comment) => ({ id: comment.id, body: typeof comment.body === 'string' ? comment.body : '', public: comment.jsdPublic, author: { accountId: comment.author } })) },
    };
  });
  jira.on('POST', /\/rest\/servicedeskapi\/request\/[^/]+\/comment$/, (call) => {
    const issue = byKeyOrId(call.path.split('/')[4]);
    if (!issue) return { status: 404 };
    const sent = body(call) as { body: string; public: boolean };
    const comment = { id: `c${nextId++}`, body: sent.body, jsdPublic: sent.public === true, author: call.actor === 'app' ? APP_ACCOUNT : current, created: new Date().toISOString() };
    issue.comments.push(comment);
    return { status: 201, body: { id: comment.id, public: comment.jsdPublic } };
  });

  return {
    jira,
    projects,
    issues,
    people,
    as: (accountId) => {
      current = accountId;
    },
    loseNext: (kind) => {
      lose.add(kind);
    },
  };
}
