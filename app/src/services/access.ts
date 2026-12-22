/**
 * Who may call what (plan T-203): the `AccessCheck` the resolver handler asks before every service.
 *
 *  - canView: the caller can browse the service space AND is an agent in it. Browse alone is never
 *    enough: in JSM's default schemes customers hold Browse Projects (T-307 security review, B2).
 *  - canAct: the caller is one of the desk's leads; a desk that lists none falls back to the
 *    space's administrators. A lead is always also a viewer.
 *  - canSeePortal: Jira shows the caller that customer request (reporter, participant or shared
 *    with their organisation), and the key is the one the portal panel itself is open on, never
 *    only the payload's (B1). Every way of not seeing it answers the same `NOT_VISIBLE` (B4).
 *  - admin: the caller holds Administer Jira.
 *
 * Everything fails closed: an unknown ID, a desk in another space than the screen's, or any Jira or
 * storage failure refuses the call. The rules are plain code over two small sources (rights from
 * Jira, desks from storage), so they are tested without either.
 */
import { GADGET_RESOLVERS } from '../../shared/dashboard';
import { classifySqlError } from '../store/sql';
import { describeError, settingUp } from '../store/migrations';
import { err, ok, RESOLVERS, type Access, type AccessCheck, type Caller, type ResolverName, type Result } from '../../shared';
import type { Row } from '../../shared/schema';
import type { ServiceTable } from '../../shared/services';
import type { NameDirectory } from '../../shared/desk';
import type { AcceptStaleDetails, ComparePreview, DecisionRecord } from '../../shared/offers';
import { canSeeRequest, jqlString, myPermissions, searchAll } from '../jira/adapters';
import type { JiraClient } from '../jira/client';
import type { Tables } from '../store/tables';
import { deskOfIssue } from './desk/membership';

// ---------------------------------------------------------------- the sources

export interface SpaceRights {
  browse: boolean;
  agent: boolean;
  /** Administer Projects in this space. */
  spaceAdmin: boolean;
}

/** Each answer is `null` when it couldn't be had: the rules then refuse. */
export interface RightsSource {
  inSpace(caller: Caller, projectId: string): Promise<SpaceRights | null>;
  isJiraAdmin(caller: Caller): Promise<boolean | null>;
  canSeeRequest(caller: Caller, requestKey: string): Promise<boolean | null>;
}

export interface DeskInfo {
  deskId: string;
  projectId: string;
  leads: string[];
}

/** Finds the desk a call is about. `null`: no such thing. Throws when storage fails. */
export interface DeskSource {
  byId(deskId: string): Promise<DeskInfo | null>;
  byProject(projectId: string): Promise<DeskInfo | null>;
  /** The desk a request (Jira issue ID) is on. */
  ofRequest(requestId: string): Promise<DeskInfo | null>;
  ofProposal(proposalId: string): Promise<DeskInfo | null>;
  ofPreview(previewId: string): Promise<DeskInfo | null>;
  ofDecision(decisionId: string): Promise<DeskInfo | null>;
}

/** Rights from Jira, asked as the signed-in user, so Jira's own answer for that person decides. */
export function jiraRights(client: JiraClient): RightsSource {
  return {
    async inSpace(_caller, projectId) {
      const result = await myPermissions(client, { projectId }, ['BROWSE_PROJECTS', 'SERVICEDESK_AGENT', 'ADMINISTER_PROJECTS']);
      if (!result.ok) return null;
      return { browse: result.data.BROWSE_PROJECTS, agent: result.data.SERVICEDESK_AGENT, spaceAdmin: result.data.ADMINISTER_PROJECTS };
    },
    async isJiraAdmin() {
      const result = await myPermissions(client, {}, ['ADMINISTER']);
      return result.ok ? result.data.ADMINISTER : null;
    },
    async canSeeRequest(_caller, requestKey) {
      const result = await canSeeRequest(client, requestKey);
      return result.ok ? result.data.visible : null;
    },
  };
}

/** Desks from storage. */
export function storeDesks(tables: Pick<Tables, 'desks' | 'requests' | 'proposals' | 'previews' | 'decisions'>): DeskSource {
  const info = (row: Row<'desks'> | undefined): DeskInfo | null =>
    row === undefined ? null : { deskId: row.desk_id, projectId: row.project_id, leads: Array.isArray(row.leads_json) ? row.leads_json.map(String) : [] };
  const byId = async (deskId: string) => info((await tables.desks.find({ desk_id: deskId }, { limit: 1 }))[0]);
  const via = async (deskId: string | null | undefined) => (deskId === undefined || deskId === null ? null : byId(deskId));
  return {
    byId,
    byProject: async (projectId) => info((await tables.desks.find({ project_id: projectId }, { limit: 1 }))[0]),
    // The one desk that holds the request now: an issue open on two desks (overlapping queue filters)
    // is ambiguous, not visible from either (review, 8); a done row left on an old desk after a move
    // to another space doesn't count against the desk that holds it open (Astra's third review, 3.5).
    ofRequest: async (requestId) => via(await deskOfIssue(tables, requestId)),
    ofProposal: async (proposalId) => via((await tables.proposals.find({ proposal_id: proposalId }, { limit: 1 }))[0]?.desk_id),
    ofPreview: async (previewId) => via((await tables.previews.find({ preview_id: previewId }, { limit: 1 }))[0]?.desk_id),
    ofDecision: async (decisionId) => via((await tables.decisions.find({ decision_id: decisionId }, { limit: 1 }))[0]?.desk_id),
  };
}

// ---------------------------------------------------------------- what a caller may see of each request

/**
 * Seeing a desk is not seeing every request on it (final review, section 4 #2): Jira can keep one
 * request from some agents of a space (work item security). Every request a desk answer names is
 * checked for the caller, and one they can't open in Jira is still counted and placed, but shown
 * without its key, title, reason or anything quoted from it.
 */
export const HIDDEN_REQUEST_TITLE = "A request you can't open";
export const HIDDEN_REASON_WORDS = 'The written reason is shown only to people who can open every request in this decision.';

/** Which of these requests (Jira issue IDs) the caller can open. Fails closed: on any doubt, none. */
export type Visibility = (caller: Caller, requestIds: readonly string[]) => Promise<ReadonlySet<string>>;

/** The most IDs asked about in one search. */
const VISIBILITY_CHUNK = 100;

/** Visibility from Jira itself: a search by ID, as the signed-in user, so Jira's own answer decides. */
export function jiraVisibility(client: JiraClient): Visibility {
  return async (_caller, requestIds) => {
    const unique = [...new Set(requestIds)].filter((id) => id !== '');
    const visible = new Set<string>();
    for (let start = 0; start < unique.length; start += VISIBILITY_CHUNK) {
      const chunk = unique.slice(start, start + VISIBILITY_CHUNK);
      const found = await searchAll(client, 'user', { jql: `id in (${chunk.map(jqlString).join(',')})`, fields: ['summary'], maxIssues: chunk.length });
      // A failed check shows nothing more than a refusal would: everything in this part stays hidden.
      if (!found.ok) continue;
      for (const issue of found.data.issues) if (chunk.includes(issue.id)) visible.add(issue.id);
    }
    return visible;
  };
}

/** The names with every request the caller can't open renamed. */
export function maskNames(names: NameDirectory, visible: ReadonlySet<string>): NameDirectory {
  return {
    ...names,
    requests: Object.fromEntries(Object.entries(names.requests).map(([id, name]) => [id, visible.has(id) ? name : { key: '', title: HIDDEN_REQUEST_TITLE }])),
  };
}

/** Every request a decision names: the rush, each one moved, and its name directory. */
export function requestsIn(record: DecisionRecord): string[] {
  return [...(record.rush ? [record.rush.requestId] : []), ...record.impacts.map((impact) => impact.requestId), ...Object.keys(record.names.requests)];
}

/**
 * A decision as this caller may read it: requests they can't open lose their key and title, and the
 * lead's written reason (which may quote any of them) is kept only when they can open every request
 * the decision names: the one it took, each one it moved, and every request on the desk when it was
 * made (second final review, 5.1 #4: a reason can name one that didn't move). Who approved it, when,
 * the kind of reason and the dates stay.
 */
export function maskDecision(record: DecisionRecord, visible: ReadonlySet<string>, options: { ownReason?: boolean } = {}): DecisionRecord {
  const hidden = (id: string) => !visible.has(id);
  const involved = requestsIn(record);
  return {
    ...record,
    rush: record.rush && hidden(record.rush.requestId) ? { ...record.rush, key: '', title: HIDDEN_REQUEST_TITLE } : record.rush,
    // The lead who just wrote the reason gets it back (`ownReason`).
    reason: !options.ownReason && involved.some(hidden) && record.reason !== '' ? HIDDEN_REASON_WORDS : record.reason,
    impacts: record.impacts.map((impact) => (hidden(impact.requestId) ? { ...impact, key: '', title: HIDDEN_REQUEST_TITLE } : impact)),
    names: maskNames(record.names, visible),
  };
}

/**
 * A date's explanation names the requests around it (`names`); it is open to every agent of the
 * desk, so each request the caller can't open is renamed on the way out (final review, section 4 #2).
 */
export function withMaskedExplanations(table: ServiceTable, visibility: () => Promise<Visibility>): ServiceTable {
  const inner = table.explainDate;
  if (inner === undefined) return table;
  return {
    ...table,
    async explainDate(request, caller) {
      const answer = await inner(request, caller);
      if (!answer.ok) return answer;
      let visible: ReadonlySet<string>;
      try {
        visible = await (await visibility())(caller, Object.keys(answer.data.names.requests));
      } catch {
        visible = new Set();
      }
      return ok({ ...answer.data, names: maskNames(answer.data.names, visible) });
    },
  };
}

/** Which of `ids` the caller can open; none when the check itself fails. */
async function visibleTo(visibility: () => Promise<Visibility>, caller: Caller, ids: readonly string[]): Promise<ReadonlySet<string>> {
  try {
    return await (await visibility())(caller, ids);
  } catch {
    return new Set();
  }
}

/**
 * A desk lead is not always able to open every request on the desk (work item security), so the
 * lead's compare and accept answers are masked too: the names in a comparison (fresh or in a STALE
 * answer), and the decision an accept returns. Counts, positions and dates stay. The lead who just
 * wrote the reason gets it back; another lead's decision (already decided) is masked in full.
 */
export function withMaskedOfferAnswers(table: ServiceTable, visibility: () => Promise<Visibility>): ServiceTable {
  const compare = table.compareOffers;
  const accept = table.acceptOffer;
  const maskPreview = async (preview: ComparePreview, caller: Caller): Promise<ComparePreview> =>
    ({ ...preview, names: maskNames(preview.names, await visibleTo(visibility, caller, Object.keys(preview.names.requests))) });
  const maskRecord = async (record: DecisionRecord, caller: Caller, ownReason: boolean): Promise<DecisionRecord> =>
    maskDecision(record, await visibleTo(visibility, caller, requestsIn(record)), { ownReason });
  return {
    ...table,
    ...(compare === undefined
      ? {}
      : {
          async compareOffers(request, caller) {
            const answer = await compare(request, caller);
            return answer.ok ? ok(await maskPreview(answer.data, caller)) : answer;
          },
        }),
    ...(accept === undefined
      ? {}
      : {
          async acceptOffer(request, caller) {
            const answer = await accept(request, caller);
            if (answer.ok) return ok({ ...answer.data, decision: await maskRecord(answer.data.decision, caller, true) });
            if (answer.error.code !== 'STALE') return answer;
            const details = answer.error.details as AcceptStaleDetails;
            const masked: AcceptStaleDetails =
              details.kind === 'changed'
                ? { ...details, comparison: await maskPreview(details.comparison, caller) }
                : details.kind === 'already-decided'
                  ? { ...details, decision: await maskRecord(details.decision, caller, false) }
                  : details;
            return { ok: false, error: { ...answer.error, details: masked } } as typeof answer;
          },
        }),
  };
}

/**
 * The promise dashboard (the Dashboard tab and the Jira dashboard gadget) lists at-risk requests by
 * key and title and carries the desk's names; it is open to every agent of the desk, so each request
 * the caller can't open is renamed on the way out. Counts, dates and reasons stay as they are.
 */
export function withMaskedDashboard(table: ServiceTable, visibility: () => Promise<Visibility>): ServiceTable {
  const inner = table.getDashboard;
  if (inner === undefined) return table;
  return {
    ...table,
    async getDashboard(request, caller) {
      const answer = await inner(request, caller);
      if (!answer.ok) return answer;
      const ids = [...Object.keys(answer.data.names.requests), ...answer.data.atRisk.map((risk) => risk.requestId)];
      let visible: ReadonlySet<string>;
      try {
        visible = await (await visibility())(caller, ids);
      } catch {
        visible = new Set();
      }
      return ok({
        ...answer.data,
        atRisk: answer.data.atRisk.map((risk) => (visible.has(risk.requestId) ? risk : { ...risk, key: '', title: HIDDEN_REQUEST_TITLE })),
        names: maskNames(answer.data.names, visible),
      });
    },
  };
}

/** Visibility through Forge, built on first use so nothing loads the platform at import time. */
export async function liveVisibility(): Promise<Visibility> {
  const { forgeTransport, jiraClient: makeClient } = await import('../jira/client');
  return jiraVisibility(makeClient(await forgeTransport()));
}

// ---------------------------------------------------------------- the words

export const NOT_AGENT_WORDS = 'You need to be an agent in this service space to see its desk.';
export const NOT_LEAD_WORDS = 'Only a desk lead can do this.';
export const NOT_ADMIN_WORDS = 'Ask a Jira admin to set this up.';
export const CHECK_FAILED_WORDS = "Couldn't check your access just now. Try again.";

// ---------------------------------------------------------------- what a call is about

/** What one resolver call is about, found from its payload and the screen it came from. */
export type Scope =
  | { kind: 'desk'; desk: DeskInfo }
  /** A space with no desk (yet): the caller's rights there still decide; the service then says "not set up". */
  | { kind: 'space'; projectId: string }
  | { kind: 'none' };

const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : typeof value === 'number' ? String(value) : null);
const field = (request: unknown, name: string): string | null =>
  request !== null && typeof request === 'object' ? text((request as Record<string, unknown>)[name]) : null;

/** The service space the screen is on, from the module's context (`project.id`), if it says. */
export function screenProject(caller: Caller): string | null {
  const extension = caller.extension as { project?: { id?: unknown } } | null | undefined;
  return text(extension?.project?.id);
}

/** The call comes from a Jira dashboard gadget: Forge's own `extension.type`, never the payload. */
export function isDashboardGadget(caller: Caller): boolean {
  const extension = caller.extension as { type?: unknown } | null | undefined;
  return extension?.type === 'jira:dashboardGadget';
}

/** The portal request the panel is open on (`request.key`), if it says. */
export function screenRequestKey(caller: Caller): string | null {
  const extension = caller.extension as { request?: { key?: unknown } } | null | undefined;
  return text(extension?.request?.key);
}

/** The issue the issue panel is open on (`issue.id`), if it says. */
export function screenIssue(caller: Caller): string | null {
  const extension = caller.extension as { issue?: { id?: unknown } } | null | undefined;
  return text(extension?.issue?.id);
}

/**
 * Finds the desk or space one call is about. EVERY ID in the payload is resolved, nested ones too
 * (`preview.previewId`), and they must all name the same desk, so a call can't pass on one desk's
 * ID and act on another's (security review, 1). Throws when storage fails.
 */
export async function scopeOf(request: unknown, caller: Caller, desks: DeskSource): Promise<Scope> {
  const nested = request !== null && typeof request === 'object' ? (request as { preview?: unknown }).preview : undefined;
  const lookups: Array<Promise<DeskInfo | null>> = [];
  let space: string | null = null;
  const deskId = field(request, 'deskId');
  if (deskId !== null) lookups.push(desks.byId(deskId));
  const projectId = field(request, 'projectId');
  if (projectId !== null) {
    const info = await desks.byProject(projectId);
    if (info === null) space = projectId;
    else lookups.push(Promise.resolve(info));
  }
  const requestId = field(request, 'requestId');
  if (requestId !== null) {
    const info = await desks.ofRequest(requestId);
    if (info !== null) lookups.push(Promise.resolve(info));
    else {
      // A request the desk hasn't read yet: only the issue the panel is open on, judged by the
      // panel's own space (security review, 2).
      const screen = screenProject(caller);
      if (screen === null || screenIssue(caller) !== requestId) return { kind: 'none' };
      const onScreen = await desks.byProject(screen);
      if (onScreen === null) space = space ?? screen;
      else lookups.push(Promise.resolve(onScreen));
      if (space !== null && space !== screen) return { kind: 'none' };
    }
  }
  const proposalId = field(request, 'proposalId');
  if (proposalId !== null) lookups.push(desks.ofProposal(proposalId));
  const previewId = field(request, 'previewId');
  if (previewId !== null) lookups.push(desks.ofPreview(previewId));
  const nestedPreview = field(nested, 'previewId');
  if (nestedPreview !== null) lookups.push(desks.ofPreview(nestedPreview));
  const decisionId = field(request, 'decisionId');
  if (decisionId !== null) lookups.push(desks.ofDecision(decisionId));

  const found = await Promise.all(lookups);
  if (found.some((info) => info === null)) return { kind: 'none' };
  const resolved = found as DeskInfo[];
  if (space !== null) return resolved.length === 0 ? { kind: 'space', projectId: space } : { kind: 'none' };
  if (resolved.length === 0) return { kind: 'none' };
  if (resolved.some((info) => info.deskId !== resolved[0].deskId)) return { kind: 'none' };
  return { kind: 'desk', desk: resolved[0] };
}

// ---------------------------------------------------------------- the rules

/** canView: browse and agent, in that space. */
export function canView(rights: SpaceRights): boolean {
  return rights.browse && rights.agent;
}

/**
 * canAct: a listed lead, or, when the desk lists none, a space administrator (Jira's Administer
 * Projects in that space, review 9). Always also a viewer.
 */
export function canAct(rights: SpaceRights, caller: Caller, desk: DeskInfo | null): boolean {
  if (!canView(rights)) return false;
  const leads = desk?.leads ?? [];
  return leads.length > 0 ? leads.includes(caller.accountId) : rights.spaceAdmin;
}

/** canSeePortal: the key is the panel's own, and Jira shows it to this person. */
export async function canSeePortal(caller: Caller, requestKey: string | null, rights: RightsSource): Promise<boolean> {
  const screenKey = screenRequestKey(caller);
  if (requestKey === null || screenKey === null || requestKey !== screenKey) return false;
  return (await rights.canSeeRequest(caller, requestKey)) === true;
}

export interface AccessDeps {
  rights: RightsSource;
  desks: DeskSource;
  /** Starts the storage setup when a desk lookup finds no table yet (first use on a site). */
  onNoStore?: () => Promise<void>;
}

const failed = (): Result<undefined> => err('FAILED', CHECK_FAILED_WORDS);

/** The access check the resolver handler uses (`LIVE.access`). */
export function createAccessCheck(deps: AccessDeps): AccessCheck {
  return async (access: Access, name: ResolverName, request: unknown, caller: Caller): Promise<Result<undefined>> => {
    try {
      // The rule comes from the shared list; a handler passing another one is a bug, and refused.
      const rule = RESOLVERS[name];
      if (rule === undefined || rule !== access) return failed();
      switch (rule) {
        case 'anyone':
          return ok(undefined);
        case 'admin': {
          const admin = await deps.rights.isJiraAdmin(caller);
          if (admin === null) return failed();
          return admin ? ok(undefined) : err('NO_PERMISSION', NOT_ADMIN_WORDS);
        }
        case 'requester':
          // Only the request the panel is open on, and only if Jira shows it to this person (B1, B4).
          // Any failure, a thrown one included, is the same "not visible" (review, 6).
          try {
            return (await canSeePortal(caller, field(request, 'requestKey'), deps.rights)) ? ok(undefined) : err('NOT_VISIBLE');
          } catch {
            return err('NOT_VISIBLE');
          }
        case 'viewer':
        case 'lead': {
          // One answer for "no such desk", "not yours" and "not an agent", so nobody can probe which
          // desks exist (review, 4). Accounts Forge marks as not licensed never reach a desk.
          const hidden = (): Result<undefined> => err('NOT_VISIBLE', NOT_AGENT_WORDS);
          if (caller.accountType === 'customer' || caller.accountType === 'unlicensed') return hidden();
          // Desk calls come from the queue page or the issue panel, which name their space (review, 5).
          // The one exception: a Jira dashboard gadget, which has no space, may read a desk's dashboard,
          // judged by the caller's rights in that desk's own space (wave 2, D). Forge sets the module type.
          const screen = screenProject(caller);
          const gadget = screen === null && isDashboardGadget(caller) && (GADGET_RESOLVERS as readonly string[]).includes(name) && rule === 'viewer';
          if (screen === null && !gadget) return hidden();
          const scope = await scopeOf(request, caller, deps.desks);
          if (scope.kind === 'none') return hidden();
          // From a gadget only a desk can be named, never a bare space.
          if (gadget && scope.kind !== 'desk') return hidden();
          const projectId = scope.kind === 'desk' ? scope.desk.projectId : scope.projectId;
          // A screen in one space can't reach a desk in another.
          if (!gadget && screen !== projectId) return hidden();
          const rights = await deps.rights.inSpace(caller, projectId);
          if (rights === null) return failed();
          if (!canView(rights)) return hidden();
          if (rule === 'lead' && !canAct(rights, caller, scope.kind === 'desk' ? scope.desk : null)) return err('NO_PERMISSION', NOT_LEAD_WORDS);
          return ok(undefined);
        }
        default:
          return failed();
      }
    } catch (error) {
      // Storage not set up yet (first use on a site): say so and start it, rather than "couldn't
      // check your access" (found on the demo site, 13 Dec). Nothing is let through either way.
      if (classifySqlError(error).kind === 'no-table') {
        try {
          await deps.onNoStore?.();
        } catch (started) {
          console.error('[access] could not start the storage setup:', describeError(started));
        }
        return settingUp();
      }
      // Anything else failing: refuse, never let through, and say why in the logs.
      console.error(`[access] ${name} check failed:`, describeError(error));
      return failed();
    }
  };
}

/**
 * The access check for `LIVE.access` in `src/handlers/resolvers.ts`: Jira through Forge, desks
 * through Forge SQL, both built on first use so nothing loads the platform at import time.
 */
export const liveAccessCheck: AccessCheck = async (access, name, request, caller) => {
  let check: AccessCheck;
  try {
    const [{ forgeTransport, jiraClient: makeClient }, { forgeRunner }, { sqlTables }] = await Promise.all([
      import('../jira/client'),
      import('../store/sql'),
      import('../store/tables'),
    ]);
    const { queueMigrations } = await import('../store/migrations');
    check = createAccessCheck({
      rights: jiraRights(makeClient(await forgeTransport())),
      desks: storeDesks(sqlTables(await forgeRunner())),
      onNoStore: () => queueMigrations(),
    });
  } catch (error) {
    // Building the sources failed: refuse, never let through.
    console.error('[access] could not reach Jira or storage:', describeError(error));
    return failed();
  }
  return check(access, name, request, caller);
};
