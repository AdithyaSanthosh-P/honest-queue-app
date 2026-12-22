/**
 * The desk service (plan T-204): the nine desk resolvers as a `ServiceTable` for `LIVE.services`.
 *
 *   createDesk, getDesk, syncDesk, reorderRequests, placeAtBottom, getDayGrid, getDeskSettings,
 *   editDesk, searchUsers
 *
 * Access is checked before a service runs (T-203). Each one reads the desk caught up to its newest
 * revision, and every change is one new revision: a change aimed at an older revision is STALE.
 * Answers match the stand-in services the screens were built against (`shared/fakes`).
 */
import type { Enqueue } from '../decisions/mirror';
import { mirrorStatusOf } from '../decisions/mirror';
import { pendingProposals, proposalOf, visibleToViewer, withCommentQuotesShown } from '../intake/proposals';
import { forgeEnqueue } from '../decisions/queue';
import { err, ok, ROVO_AGENT_KEY, ROVO_AGENT_NAME, type Caller, type ResolverName, type ServiceTable, type Viewer } from '../../../shared';
import type { IsoDate } from '../../../shared/dates';
import { MAX_REQUESTS_PER_DESK, type DeskEdit } from '../../../shared/desk';
import { BASIS_NOTE, REASON_CATEGORIES, REASON_MAX_LENGTH, type DecisionRecord, type ReasonCategory } from '../../../shared/offers';
import type { RequestId } from '../../../shared/scheduler';
import { listServiceDesks, jqlString, myself, searchAssignableUsers, usersById } from '../../jira/adapters';
import { toAppError, type JiraClient } from '../../jira/client';
import { impactsBetween, schedule, SchedulerError } from '../../scheduler';
import { canAct, canView, jiraVisibility, maskDecision, maskNames, requestsIn, type RightsSource, type Visibility } from '../access';
import { orderAfter, type DeskChange } from './changes';
import { advancedTo, applyEdits, DEFAULT_TIME_ZONE, EditProblem, idPrefixFor, isTimeZone, todayIn, toInput, withToday, type DeskState } from './model';
import { appendRevision, createDeskRows, loadDesk, type DeskTables } from './store';
import { deskOfIssue } from './membership';
import type { Tables } from '../../store/tables';
import { syncAndLoad } from './sync';
import { dayGridOf, deskViewOf, maskRow, maskView, namesOf, planOf, requestIdsOf, settingsOf, type DeskExtras } from './view';

export interface DeskDeps {
  tables: DeskTables & Pick<Tables, 'mirror_status' | 'proposals'>;
  jira: JiraClient;
  rights: RightsSource;
  /** Now, as an ISO date and time. */
  now(): string;
  /** A new ID, unique enough to never collide (made before a change is saved, T-005 rule 3). */
  newId(prefix: string): string;
  /** Puts the Jira writes a decision owes on the queue. Best effort: the daily recovery finds any lost. */
  enqueue?: Enqueue;
  /** Which requests the caller can open in Jira; by default Jira's own answer for the signed-in user. */
  visibility?: Visibility;
}

const NO_DESK = "This space doesn't have a desk yet. Set one up from Get started.";
const TOO_LARGE = `This desk has more than ${MAX_REQUESTS_PER_DESK} requests, so it can't be planned in one go.`;
const STALE_WORDS = 'Someone else changed this desk. Here is how it stands now.';




async function viewerOf(deps: DeskDeps, caller: Caller, state: DeskState): Promise<Viewer> {
  const rights = await deps.rights.inSpace(caller, state.projectId);
  const admin = await deps.rights.isJiraAdmin(caller);
  const desk = { deskId: state.deskId, projectId: state.projectId, leads: state.leads };
  return {
    accountId: caller.accountId,
    canView: rights !== null && canView(rights),
    canAct: rights !== null && canAct(rights, caller, desk),
    isAdmin: admin === true,
  };
}

function extrasOf(state: DeskState, desk: { needs_sync: boolean; last_synced_at: string | null }): DeskExtras {
  // The space's name isn't stored; its key reads well in its place.
  return { projectName: state.projectKey, needsSync: desk.needs_sync, lastSyncedAt: desk.last_synced_at };
}

/** The latest decision that moved each request, in two queries however many there are (review, 2). */
async function rowExtras(deps: DeskDeps, deskId: string) {
  const decisions = await deps.tables.decisions.find({ desk_id: deskId });
  const revisionOf = new Map(decisions.map((decision) => [decision.decision_id, decision.revision]));
  const lastDecision = new Map<string, string>();
  const latestRevision = new Map<string, number>();
  const ids = decisions.map((decision) => decision.decision_id);
  for (let start = 0; start < ids.length; start += 500) {
    const impacts = await deps.tables.decision_impacts.find({}, { anyOf: { column: 'decision_id', values: ids.slice(start, start + 500) } });
    for (const impact of impacts) {
      const revision = revisionOf.get(impact.decision_id) ?? 0;
      if (revision >= (latestRevision.get(impact.issue_id) ?? -1)) {
        latestRevision.set(impact.issue_id, revision);
        lastDecision.set(impact.issue_id, impact.decision_id);
      }
    }
  }
  return { lastDecision, pendingProposals: new Set((await pendingProposals(deps.tables, deskId)).keys()) };
}

/** Checks the desk can still be planned after a change (review L1-3): the real engine runs on it. */
function plannable(state: DeskState): string | null {
  try {
    schedule(toInput(state));
    return null;
  } catch (thrown) {
    if (thrown instanceof SchedulerError) return "That change would leave the desk's plan impossible to work out.";
    throw thrown;
  }
}

/** Why the desk's first read from Jira failed, in the same plain words as a failed "Read from Jira". */
export function firstReadProblem(message: string): string {
  return `Couldn't read the requests from Jira just now. None are shown yet. ${message} Try "Read from Jira" again.`.replace(/\s+/g, ' ').trim();
}

export function deskService(deps: DeskDeps): ServiceTable {
  // A real clock's "today" is the date in the desk's own zone (T-209).
  const load = async (by: { deskId: string } | { projectId: string }) => {
    const loaded = await loadDesk(deps.tables, by);
    return loaded.kind === 'desk' ? { ...loaded, state: withToday(loaded.state, deps.now()) } : loaded;
  };
  const todayOf = (state: DeskState): IsoDate => todayIn(state.clock.timeZone, deps.now());
  const visibility = deps.visibility ?? jiraVisibility(deps.jira);

  async function view(state: DeskState, desk: Parameters<typeof extrasOf>[1], caller: Caller) {
    const viewer = await viewerOf(deps, caller, state);
    const whole = deskViewOf(state, viewer, planOf(state, todayOf(state)), todayOf(state), extrasOf(state, desk), await rowExtras(deps, state.deskId));
    // Every request named is checked for this caller; one they can't open is shown masked (final review, 2).
    return maskView(whole, await visibility(caller, requestIdsOf(state)));
  }

  /**
   * The desk as it stands on the plan's day, and the advance to save with a change made on it
   * (final review, 4 #4): every reorder, placement and edit is measured and saved on today's plan.
   */
  const onToday = (state: DeskState) => advancedTo(state, planDayOf(state, todayOf(state)));

  /** Saves one change at `state.revision + 1`; answers the desk after it, or STALE. */
  async function save(state: DeskState, change: DeskChange, order: RequestId[], caller: Caller, extra: { decision?: DecisionRecord | null } = {}) {
    const decision = extra.decision ?? null;
    const outcome = await appendRevision(deps.tables, {
      deskId: state.deskId,
      revision: state.revision + 1,
      change,
      order,
      anchorDate: change.advance?.anchorDate ?? state.anchorDate,
      actor: caller.accountId,
      now: deps.now(),
      decision,
      mirror: decision === null ? null : decision.impacts.map((impact) => ({ requestId: impact.requestId, role: 'moved' as const })),
    });
    // The desk's own changes carry no retry ID, so a retry collision can only mean the desk moved on.
    return outcome.kind === 'retry' ? { kind: 'stale' as const } : outcome;
  }

  const services: ServiceTable = {
    async createDesk({ projectId, queueJql }, caller) {
      const desks = await listServiceDesks(deps.jira, 'user');
      if (!desks.ok) return toAppError(desks.error);
      const space = desks.data.find((candidate) => candidate.projectId === projectId);
      if (space === undefined) return err('NOT_FOUND', "That service space wasn't found.");
      const jql = typeof queueJql === 'string' && queueJql.trim() !== '' ? queueJql.trim() : `project = ${jqlString(space.projectKey)} AND resolution = EMPTY ORDER BY created ASC`;
      // The lead's own time zone from their Jira profile, if Jira gives a real one (T-209).
      const me = await myself(deps.jira, 'user');
      const timeZone = me.ok && isTimeZone(me.data.timeZone) ? me.data.timeZone : DEFAULT_TIME_ZONE;
      const startDay = todayIn(timeZone, deps.now());
      await createDeskRows(deps.tables, {
        deskId: deps.newId('desk'),
        projectId,
        projectKey: space.projectKey,
        queueJql: jql,
        clock: { mode: 'real', today: startDay, timeZone },
        isSample: false,
        anchorDate: startDay,
        actor: caller.accountId,
        now: deps.now(),
      });
      // Created now, or there already: either way, the desk as it stands.
      const loaded = await load({ projectId });
      if (loaded.kind === 'none') return err('FAILED', "Couldn't set up the desk. Try again.");
      return ok({ ...(await view(loaded.state, loaded.desk, caller)).desk, projectName: space.projectName });
    },

    async getDesk({ projectId }, caller) {
      const loaded = await load({ projectId });
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK);
      if (loaded.state.requests.filter((request) => request.state !== 'done').length > MAX_REQUESTS_PER_DESK) return err('TOO_LARGE', TOO_LARGE);
      // A desk that has never read Jira reads it once on first open, so requests already open in the
      // space show up (final review, section 4 #8). The read is the membership-safe one (as the app,
      // departures confirmed). If it fails, the desk still opens, not read yet, and says why.
      if (loaded.desk.last_synced_at === null) {
        const synced = await syncAndLoad(deps.tables, deps.jira, loaded.state.deskId, caller.accountId, deps.now);
        if (synced.ok) {
          const state = withToday(synced.state, deps.now());
          if (state.requests.filter((request) => request.state !== 'done').length > MAX_REQUESTS_PER_DESK) return err('TOO_LARGE', TOO_LARGE);
          return ok(await view(state, synced.desk, caller));
        }
        const unread = await view(loaded.state, loaded.desk, caller);
        return ok({ ...unread, desk: { ...unread.desk, lastReadProblem: firstReadProblem(synced.error.message) } });
      }
      return ok(await view(loaded.state, loaded.desk, caller));
    },

    async getRequestPanel({ requestId }, caller) {
      if (typeof requestId !== 'string' || requestId === '') return err('INVALID_INPUT', 'This panel could not tell which request it is on.');
      // The request's own desk, else the desk of the space the panel is in.
      const own = await deskOfIssue(deps.tables, requestId);
      const screenProject = (caller.extension as { project?: { id?: unknown } } | undefined)?.project?.id;
      const loaded = own !== null ? await load({ deskId: own }) : typeof screenProject === 'string' || typeof screenProject === 'number' ? await load({ projectId: String(screenProject) }) : ({ kind: 'none' } as const);
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK);
      let state = loaded.state;
      let desk = loaded.desk;
      if (!state.requests.some((request) => request.id === requestId)) {
        // Not seen yet: read Jira once, so a request that just arrived shows as waiting for a place.
        const synced = await syncAndLoad(deps.tables, deps.jira, state.deskId, caller.accountId, deps.now);
        if (synced.ok) {
          state = withToday(synced.state, deps.now());
          desk = synced.desk;
        }
      }
      const viewer = await viewerOf(deps, caller, state);
      const unmasked = deskViewOf(state, viewer, planOf(state, todayOf(state)), todayOf(state), extrasOf(state, desk), await rowExtras(deps, state.deskId));
      const unmaskedRow = [...unmasked.requests, ...unmasked.unplaced].find((candidate) => candidate.requestId === requestId) ?? null;
      const request = state.requests.find((candidate) => candidate.id === requestId);
      const membership = request === undefined ? 'outside' : request.state === 'done' ? 'done' : request.state === 'unplaced' ? 'unplaced' : 'placed';
      // Decisions it was in, newest first: as the rush request, or moved.
      const asRush = (await deps.tables.decisions.find({ desk_id: state.deskId, rush_issue_id: requestId })).map((decision) => decision.revision);
      const movedIn = await deps.tables.decision_impacts.find({ issue_id: requestId });
      const movedRevisions = movedIn.length === 0 ? [] : (await deps.tables.decisions.find({ desk_id: state.deskId }, { anyOf: { column: 'decision_id', values: movedIn.map((impact) => impact.decision_id) } })).map((decision) => decision.revision);
      const revisions = [...new Set([...asRush, ...movedRevisions])].sort((a, b) => b - a).slice(0, 50);
      const records = revisions.length === 0 ? [] : await deps.tables.desk_revisions.find({ desk_id: state.deskId }, { anyOf: { column: 'revision', values: revisions } });
      const unmaskedDecisions: DecisionRecord[] = [];
      for (const revision of revisions) {
        const record = records.find((candidate) => candidate.revision === revision);
        if (record?.decision_json) unmaskedDecisions.push({ ...record.decision_json, mirror: await mirrorStatusOf(deps.tables, record) });
      }
      // One visibility check for every request this answer names (final review, 2).
      const visible = await visibility(caller, [...requestIdsOf(state), requestId, ...unmaskedDecisions.flatMap(requestsIn)]);
      const whole = maskView(unmasked, visible);
      const canOpen = visible.has(requestId);
      // Its own panel: quotes from comments are checked one by one, as for a proposal (second final review, 5.1 #3).
      const row = unmaskedRow === null ? null : canOpen ? await withCommentQuotesShown(deps.jira, unmaskedRow) : maskRow(unmaskedRow, visible);
      const pending = canOpen ? (await pendingProposals(deps.tables, state.deskId)).get(requestId) : undefined;
      const decisions = unmaskedDecisions.map((decision) => maskDecision(decision, visible));
      return ok({
        viewer: whole.viewer,
        desk: whole.desk,
        membership,
        request: membership === 'outside' ? null : row,
        // None for a request they can't open; else only the evidence this person can see in Jira (review of T-207, 2).
        proposal: pending === undefined ? null : await visibleToViewer(deps.jira, proposalOf(pending)),
        decisions,
        names: whole.names,
        agent: { key: ROVO_AGENT_KEY, name: ROVO_AGENT_NAME },
      });
    },

    async syncDesk({ deskId }, caller) {
      const synced = await syncAndLoad(deps.tables, deps.jira, deskId, caller.accountId, deps.now);
      if (!synced.ok) return synced;
      return ok(await view(synced.state, synced.desk, caller));
    },

    async reorderRequests({ deskId, expectedRevision, order, reason, reasonCategory }, caller) {
      const loaded = await load({ deskId });
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK);
      const state = loaded.state;
      if (expectedRevision !== state.revision) return err('STALE', STALE_WORDS, { currentRevision: state.revision });
      if (!Array.isArray(order) || order.length !== state.order.length || new Set(order).size !== order.length || state.order.some((id) => !order.includes(id))) {
        return err('INVALID_INPUT', 'The new order must list every request in the queue once.');
      }
      const { state: base, advance } = onToday(state);
      const moves = impactsBetween(toInput(base), toInput({ ...base, order: [...order] }));
      const why = (reason ?? '').trim();
      const category = reasonCategory !== undefined && REASON_CATEGORIES.includes(reasonCategory) ? reasonCategory : null;
      if (moves.newlyLate.length > 0 && (why === '' || category === null)) {
        return err('INVALID_INPUT', 'This order makes someone miss a promised date. Give a reason and a kind of reason.', moves);
      }
      if (why.length > REASON_MAX_LENGTH) return err('INVALID_INPUT', `Give a reason in at most ${REASON_MAX_LENGTH} characters.`);
      let decision: DecisionRecord | null = null;
      if (moves.impacts.length > 0) {
        const me = await myself(deps.jira, 'user');
        const names = namesOf(state);
        decision = {
          decisionId: deps.newId('decision'),
          kind: 'reorder',
          deskId,
          basedOnRevision: state.revision,
          deskRevision: state.revision + 1,
          rush: null,
          chosen: null,
          considered: [],
          reason: why,
          reasonCategory: category as ReasonCategory | null,
          approvedBy: { accountId: caller.accountId, displayName: me.ok ? me.data.displayName : 'A desk lead' },
          approvedAt: deps.now(),
          effectiveDate: planDayOf(state, todayOf(state)),
          clock: state.clock,
          jiraFingerprint: '',
          inputEdits: [],
          impacts: moves.impacts.map((impact) => ({
            requestId: impact.request,
            key: names.requests[impact.request]?.key ?? impact.request,
            title: names.requests[impact.request]?.title ?? '',
            finishBefore: impact.finishBefore,
            finishAfter: impact.finishAfter,
            promisedDate: impact.promisedDate,
            lateBefore: impact.lateBefore,
            lateAfter: impact.lateAfter,
            newlyLate: impact.newlyLate,
            workingDaysLater: impact.workingDaysLater,
            statusAfter: impact.statusAfter,
            firstDivergence: impact.firstDivergence,
          })),
          mirror: [],
          names,
          basis: BASIS_NOTE,
        };
      }
      const saved = await save(state, { kind: 'reorder', ...(advance === null ? {} : { advance }) }, [...order], caller, { decision });
      if (saved.kind === 'too-large') return err('FAILED', 'This change is too big to save. Try again with fewer requests moved.');
      if (saved.kind === 'stale') {
        const again = await load({ deskId });
        return err('STALE', STALE_WORDS, { currentRevision: again.kind === 'desk' ? again.state.revision : state.revision });
      }
      if (decision !== null) await deps.enqueue?.({ deskId, revision: saved.revision }).catch(() => {
        // No payload in the log. The daily recovery puts the job back on the queue.
        console.warn('[mirror] could not queue the Jira writes for a decision; the daily run will do it');
      });
      const after = await load({ deskId });
      if (after.kind === 'none') return err('NOT_CONFIGURED', NO_DESK);
      const shown = decision === null ? null : maskDecision(decision, await visibility(caller, requestsIn(decision)), { ownReason: true });
      return ok({ desk: await view(after.state, after.desk, caller), decision: shown });
    },

    async placeAtBottom({ deskId, requestId }, caller) {
      // No expected revision in this call: if the desk moves on meanwhile, check again on the fresh desk.
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const loaded = await load({ deskId });
        if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK);
        const state = loaded.state;
        const request = state.requests.find((candidate) => candidate.id === requestId);
        if (request === undefined) return err('NOT_FOUND', "That request isn't on this desk.");
        if (request.state !== 'unplaced') return err('INVALID_INPUT', 'This request already has a place in the queue.');
        const { state: base, advance } = onToday(state);
        const moves = impactsBetween(toInput(base), toInput(base, [request]));
        if (moves.impacts.length > 0) {
          return err('INVALID_INPUT', "Placing it at the bottom would change other requests' dates. Compare offers instead.", moves);
        }
        const change: DeskChange = { kind: 'place', requestId, ...(advance === null ? {} : { advance }) };
        const saved = await save(state, change, orderAfter(state, change), caller);
        if (saved.kind === 'too-large') return err('FAILED', 'This change is too big to save.');
        if (saved.kind === 'stale') continue;
        const after = await load({ deskId });
        if (after.kind === 'none') return err('NOT_CONFIGURED', NO_DESK);
        return ok(await view(after.state, after.desk, caller));
      }
      return err('FAILED', 'The desk kept changing. Try again.');
    },

    async getDayGrid({ deskId, from, days }, caller) {
      const loaded = await load({ deskId });
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK);
      if (loaded.state.requests.filter((request) => request.state !== 'done').length > MAX_REQUESTS_PER_DESK) return err('TOO_LARGE', TOO_LARGE);
      const grid = dayGridOf(loaded.state, planOf(loaded.state, todayOf(loaded.state)), todayOf(loaded.state), { from, days });
      return ok({ ...grid, names: maskNames(grid.names, await visibility(caller, requestIdsOf(loaded.state))) });
    },

    async getDeskSettings({ deskId }, caller) {
      const loaded = await load({ deskId });
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK);
      const state = loaded.state;
      const people = await usersById(deps.jira, 'user', state.leads);
      const known = people.ok ? new Map(people.data.map((user) => [user.accountId, user])) : new Map();
      // A lead Jira couldn't name is still shown, so it can be removed.
      const leads = state.leads.map((accountId) => known.get(accountId) ?? { accountId, displayName: 'A desk lead', avatarUrl: null });
      return ok(settingsOf(state, await viewerOf(deps, caller, state), extrasOf(state, loaded.desk), leads));
    },

    async editDesk({ deskId, edits, expectedRevision }, caller) {
      const loaded = await load({ deskId });
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK);
      const state = loaded.state;
      if (expectedRevision !== undefined && expectedRevision !== state.revision) return err('STALE', STALE_WORDS, { currentRevision: state.revision });
      if (!Array.isArray(edits) || edits.length === 0) return err('INVALID_INPUT', 'There is nothing to change.');
      // IDs for anything the edits make, chosen now and saved with the change (T-005 rule 3).
      const createdIds = edits.map((edit: DeskEdit) => {
        const prefix = idPrefixFor(edit);
        return prefix === null ? null : deps.newId(prefix);
      });
      // Edits apply to today's plan: "days left" typed today count from today (final review, 4 #4).
      const { state: base, advance } = onToday(state);
      let next: DeskState;
      try {
        next = applyEdits(base, edits, createdIds);
      } catch (thrown) {
        if (!(thrown instanceof EditProblem)) throw thrown;
        // A request is named only to a caller who can open it (second final review, 5.1).
        const named = thrown.named;
        if (named !== undefined && (await visibility(caller, [named.requestId])).has(named.requestId)) return err('INVALID_INPUT', named.message);
        return err('INVALID_INPUT', thrown.message);
      }
      const impossible = plannable(next);
      if (impossible !== null) return err('INVALID_INPUT', impossible);
      const saved = await save(state, { kind: 'edit', edits, createdIds, ...(advance === null ? {} : { advance }) }, [...state.order], caller);
      if (saved.kind === 'too-large') return err('INVALID_INPUT', 'That change is too big to save in one go. Make it in smaller parts.');
      if (saved.kind === 'stale') {
        const again = await load({ deskId });
        return err('STALE', STALE_WORDS, { currentRevision: again.kind === 'desk' ? again.state.revision : state.revision });
      }
      return ok({ revision: saved.revision, createdIds });
    },

    async searchUsers({ deskId, query }) {
      const loaded = await load({ deskId });
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK);
      const found = await searchAssignableUsers(deps.jira, 'user', loaded.state.projectKey, typeof query === 'string' ? query.trim() : '');
      if (!found.ok) return toAppError(found.error);
      return ok(found.data);
    },
  };
  return services;
}

function planDayOf(state: DeskState, day: IsoDate): IsoDate {
  return state.clock.mode === 'frozen' ? state.clock.today : day;
}

/** The resolver names this service answers, for the handler's wiring and tests. */
export const DESK_RESOLVERS: readonly ResolverName[] = [
  'createDesk',
  'getDesk',
  'syncDesk',
  'reorderRequests',
  'placeAtBottom',
  'getDayGrid',
  'getDeskSettings',
  'editDesk',
  'searchUsers',
  'getRequestPanel',
];

/**
 * The desk services for `LIVE.services` in `src/handlers/resolvers.ts`: Jira through Forge, storage
 * through Forge SQL, built on first use so nothing loads the platform at import time. Storage that
 * isn't set up yet answers SETTING_UP (T-201's `withStore`).
 */
export function liveDeskServices(): ServiceTable {
  const build = async (): Promise<ServiceTable> => {
    const [{ forgeTransport, jiraClient: makeClient }, { forgeRunner }, { sqlTables }, { jiraRights }, { randomUUID }] = await Promise.all([
      import('../../jira/client'),
      import('../../store/sql'),
      import('../../store/tables'),
      import('../access'),
      import('node:crypto'),
    ]);
    const jira = makeClient(await forgeTransport());
    return deskService({
      tables: sqlTables(await forgeRunner()),
      jira,
      rights: jiraRights(jira),
      now: () => new Date().toISOString(),
      newId: (prefix) => `${prefix}-${randomUUID()}`,
      enqueue: forgeEnqueue(),
    });
  };
  return storeGated(DESK_RESOLVERS, build);
}

/**
 * The named resolvers of a service built on demand, each run only once the store is ready; when it
 * is not, the caller is told so and the migration is started in the background (T-005 rule 6).
 */
export function storeGated(names: readonly ResolverName[], build: () => Promise<ServiceTable>): ServiceTable {
  return Object.fromEntries(
    names.map((name) => [
      name,
      async (request: unknown, caller: Caller) => {
        const { withStore, cachedReadiness, forgeMigrationRunner, forgeSetupMarker, queueMigrations } = await import('../../store/migrations');
        const runner = await forgeMigrationRunner();
        const services = await build();
        const service = services[name] as (request: unknown, caller: Caller) => Promise<unknown>;
        return withStore(
          () => service(request, caller),
          () => {
            // Best effort: a failure here is dropped; the daily run and the next read try again (review, 4).
            return queueMigrations();
          },
          // Dated from when the migrations pending now were first seen (coord, 14 Dec).
          cachedReadiness(runner, undefined, await forgeSetupMarker()),
        );
      },
    ]),
  ) as ServiceTable;
}
