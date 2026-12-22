/**
 * The tools the Rovo agent and outside MCP clients call (plan T-401), over the same services
 * the screens use. The agent has all seven; the five read-only ones (compare-offers, explain-date,
 * get-decision, list-desk, promise-stats) are also MCP tools. propose-steps and save-customer-draft
 * (wave 2, B) are for the agent only, and only save something a desk lead reviews.
 *
 *  - The caller comes only from the platform: the second argument's `principal` (spike T-007).
 *    Anything in the inputs that looks like an account is ignored.
 *  - Access is checked as the app for that account (`permissions/check`, T-004), against the space
 *    of the desk the request is on: viewing needs Browse and agent rights there; proposing steps
 *    needs a desk lead. "No such request" and "not yours" read the same, so nobody can probe.
 *  - Only the declared inputs are read; Rovo's own `context` and `orgId` keys are ignored.
 *  - Every failure is an `{ error }` object in plain words. Nothing here accepts an offer or
 *    changes a date: propose-steps only saves a proposal a desk lead must confirm, and
 *    save-customer-draft only saves a draft the lead edits and sends from the request panel.
 */
import {
  BASIS_NOTE,
  CUSTOMER_DRAFT_NEXT_STEP,
  parseOfferList,
  parseProposedSteps,
  splitPromptDecisionId,
  PROPOSAL_NEXT_STEP,
  type ActionData,
  type ActionKey,
  type ActionPayloads,
  type ActionReply,
  type Caller,
  type DateExplanation,
  type ResolverName,
  type Result,
  type ToolConsideredOffer,
  type ToolDayLine,
  type ToolDecision,
  type ToolError,
  type ToolExplainedStep,
  type ToolMeta,
  type ToolMove,
  type ToolOffer,
  type ToolPlacement,
  type ToolRequestLine,
} from '../../shared';
import { formatDay, type IsoDate } from '../../shared/dates';
import { describeMissing, fairestDetail, fairestHeadline } from '../../shared/wording';
import type { Clock, DeskRequestRow, DeskView, NameDirectory } from '../../shared/desk';
import type { ProposedStep, TextSpan } from '../../shared/intake';
import type { ConsideredOffer, DatedRequest, DecisionImpact, DecisionRecord, OfferView } from '../../shared/offers';
import type { DateStatus, DayState, Divergence, Impact, Placement } from '../../shared/scheduler';
import { checkPermissions, readIssueText } from '../jira/adapters';
import type { JiraClient } from '../jira/client';
import { canAct, canView, maskDecision, screenProject, type RightsSource, type Visibility } from '../services/access';
import { isDetachedDesk, memberRow } from '../services/desk/membership';
import { decisionsService, MAX_LISTED_DECISIONS } from '../services/decisions/service';
import { saveDraft } from '../services/messages/service';
import { RISK_LABELS, type PromiseDashboard } from '../../shared/dashboard';
import { dashboardService } from '../services/dashboard/service';
import { deskService } from '../services/desk/service';
import { loadDesk } from '../services/desk/store';
import { createProposal, ProposalTooLarge } from '../services/intake/service';
import { offersService } from '../services/offers/service';
import { compareReadOnly } from '../services/offers/readonly';
import { classifySqlError } from '../store/sql';
import type { Tables } from '../store/tables';

/** The second argument the platform passes a tool (spike T-007). */
export interface ActionContext {
  principal?: { accountId?: unknown } | null;
  installContext?: unknown;
  [key: string]: unknown;
}

export interface ActionDeps {
  tables: Tables;
  /** Calls Jira; access is checked as the app for the platform's account. */
  jira: JiraClient;
  now(): string;
  newId(prefix: string): string;
}

type Handler<K extends ActionKey> = (payload: ActionPayloads[K], context: ActionContext) => Promise<ActionReply<K>>;
export type ActionHandlers = { [K in ActionKey]: Handler<K> };

const KEY = /^[A-Z][A-Z0-9_]*-\d+$/;
const DECISION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SPACE_KEY = /^[A-Z][A-Z0-9_]{0,19}$/;
const HIDDEN_REQUEST = "You can't see that request, or it isn't on a review desk.";
const HIDDEN_DESK = "You can't see the review desk for that space.";
const TRY_LATER = "Honest Queue couldn't answer just now. Try again in a moment.";

const fail = (code: ToolError['error']['code'], message: string): ToolError => ({ error: { code, message } });
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** A refusal raised anywhere in a tool and answered as its `{ error }`. */
class Refusal extends Error {
  constructor(readonly reply: ToolError) {
    super(reply.error.message);
  }
}
const refuse = (code: ToolError['error']['code'], message: string): never => {
  throw new Refusal(fail(code, message));
};
const need = <T>(result: Result<T>): T => (result.ok ? result.data : refuse(result.error.code, result.error.message));

// ---------------------------------------------------------------- words

function noteFor(status: DateStatus): string | null {
  switch (status) {
    case 'none':
      return 'No date yet: its review steps or their sizes are missing.';
    case 'uncertain':
      return 'This date may move: it depends on a request ahead of it that has no date yet.';
    case 'past-horizon':
      return 'Not finished within the dates the plan looks at.';
    default:
      return null;
  }
}

/** A queue line's note: what is missing if anything is, else for a request with no place, that it needs one. */
const NO_PLACE_NOTE = 'No date yet: it has no place in the queue. A desk lead places it.';
function rowNote(row: DeskRequestRow, position: number | null): string | null {
  if (row.status === 'none' && row.missing.length > 0) {
    const what = row.missing.map((missing) => describeMissing(missing)).map((words) => words.charAt(0).toLowerCase() + words.slice(1));
    return `No date yet: ${what.join('; ')}.`;
  }
  if (position === null) return NO_PLACE_NOTE;
  return noteFor(row.status);
}

/** `position`: its place in the queue from 1, or `null` with no place yet. */
const lineOfRow = (row: DeskRequestRow, position: number | null): ToolRequestLine => ({
  key: row.key,
  title: row.title,
  earliestFinish: row.earliestFinish,
  promisedDate: row.promisedDate,
  late: row.late,
  status: row.status,
  note: rowNote(row, position),
  position,
});

const keyOf = (names: NameDirectory, id: string) => names.requests[id]?.key ?? id;
/**
 * A reviewer with their role, never a bare name: Rovo turned bare names into @mentions of real people
 * on the site (L1, 13 Dec). "reviewer Ana" in a sentence, "Ana (Legal reviewer)" in a list.
 */
const asReviewer = (names: NameDirectory, id: string) => (names.reviewers[id] === undefined ? 'someone' : `reviewer ${names.reviewers[id]}`);
const withTeam = (names: NameDirectory, id: string, team: string | null) =>
  names.reviewers[id] === undefined ? 'Someone' : `${names.reviewers[id]} (${team === null ? 'reviewer' : `${team} reviewer`})`;
const capital = (words: string) => words.charAt(0).toUpperCase() + words.slice(1);

/** One day of a plan, in plain words. */
function dayWords(state: DayState, names: NameDirectory): string {
  if (state.kind === 'work') return `${capital(asReviewer(names, state.slot.reviewer))} works on it.`;
  if (state.kind === 'wait') {
    const why = state.wait.detail.blockers.map((blocker) =>
      blocker.why === 'away' ? `${asReviewer(names, blocker.reviewer)} is out` : `${asReviewer(names, blocker.reviewer)} is busy with ${keyOf(names, blocker.request)}`,
    );
    return `Waits: ${why.length > 0 ? why.join(' and ') : 'nobody can do it'}.`;
  }
  return 'Not ready: an earlier step is not finished.';
}

const whyMoved = (divergence: Divergence | null, names: NameDirectory): string | null =>
  divergence === null ? null : `From ${formatDay(divergence.date)}: ${dayWords(divergence.after, names)} Before: ${dayWords(divergence.before, names)}`;

function placementWords(placement: Placement | null, position: number | null, names: NameDirectory): string {
  if (placement === null) return 'The queue was reordered';
  switch (placement.kind) {
    case 'top':
      return 'At the top of the queue';
    case 'bottom':
      return 'At the bottom of the queue';
    case 'before':
      return `Just before ${keyOf(names, placement.request)}`;
    case 'after':
      return `Just after ${keyOf(names, placement.request)}`;
    case 'position':
      return `At place ${placement.index + 1} in the queue`;
    case 'defer':
      return 'Not now';
    case 'fairest':
      return position === null ? 'The fairest place' : `At place ${position + 1}, the fairest place`;
    default:
      return position === null ? 'The highest place where nobody newly misses a promised date' : `At place ${position + 1}, the highest where nobody newly misses a promised date`;
  }
}

/** For a harmless-place search cut off by its time limit: how far it got, in words (review of F, last round, 2). */
function searchedWords(offer: OfferView): string | null {
  return offer.searched === undefined ? null : `None found in the ${offer.searched.checked} of ${offer.searched.total} places checked before the time ran out.`;
}

const moveOf = (impact: Impact, names: NameDirectory): ToolMove => ({
  key: keyOf(names, impact.request),
  title: names.requests[impact.request]?.title ?? '',
  finishBefore: impact.finishBefore,
  finishAfter: impact.finishAfter,
  promisedDate: impact.promisedDate,
  newlyLate: impact.newlyLate,
  workingDaysLater: impact.workingDaysLater,
  dateSure: impact.statusAfter === 'firm',
  why: whyMoved(impact.firstDivergence, names),
});

const moveOfRecord = (impact: DecisionImpact, names: NameDirectory): ToolMove => ({
  key: impact.key,
  title: impact.title,
  finishBefore: impact.finishBefore,
  finishAfter: impact.finishAfter,
  promisedDate: impact.promisedDate,
  newlyLate: impact.newlyLate,
  workingDaysLater: impact.workingDaysLater,
  // A decision saved before the status was kept says nothing either way: never called sure.
  dateSure: impact.statusAfter === undefined ? null : impact.statusAfter === 'firm',
  why: whyMoved(impact.firstDivergence, names),
});

const offerOf = (offer: OfferView, names: NameDirectory): ToolOffer => ({
  offer: placementWords(offer.placement, offer.position, names),
  outcome: offer.outcome,
  place: offer.position === null ? null : offer.position + 1,
  rushFinish: offer.rush?.earliestFinish ?? null,
  rushLate: offer.rush?.late ?? null,
  moved: offer.impacts.map((impact) => moveOf(impact, names)),
  newlyLateKeys: offer.newlyLate.map((id) => keyOf(names, id)),
  ...(searchedWords(offer) === null ? {} : { note: searchedWords(offer) as string }),
  ...(offer.fairest === undefined || offer.position === null
    ? {}
    : { fairest: { headline: fairestHeadline(offer.position, offer.newlyLate.length, offer.fairest.dependsOn.length, offer.fairest), detail: fairestDetail(offer.fairest, names) } }),
});

const consideredOf = (offer: ConsideredOffer, names: NameDirectory): ToolConsideredOffer => ({
  offer: placementWords(offer.placement, offer.position, names),
  place: offer.position === null ? null : offer.position + 1,
  outcome: offer.outcome,
  rushFinish: offer.rushFinish,
  // Not saved before 23 Dec 2026, and no date to be sure of when it had none: `null`, never "sure".
  rushDateSure: offer.rushFinish === null || offer.rushStatus === undefined ? null : offer.rushStatus === 'firm',
  movedCount: offer.movedCount,
  newlyLateCount: offer.newlyLateCount,
  chosen: offer.chosen,
});

/** "no other request newly misses its promised date", "2 other requests newly miss their promised date". */
const newlyLateWords = (count: number, tense: 'now' | 'would'): string => {
  if (count === 0) return tense === 'now' ? 'no other request newly misses its promised date' : 'nobody else would have newly missed a promised date';
  const verb = tense === 'now' ? (count === 1 ? 'newly misses' : 'newly miss') : 'would have newly missed';
  return `${plural(count, 'other request')} ${verb} ${count === 1 ? 'its' : 'their'} promised date`;
};

/** A place for a sentence: "At the top of the queue", "At place 3", or the offer's words when it has no place. */
const shortPlace = (placement: Placement, position: number | null, names: NameDirectory): string =>
  position === null ? placementWords(placement, position, names) : position === 0 ? 'At the top of the queue' : `At place ${position + 1}`;

/**
 * Why the lead's chosen place, in plain words, from the saved record alone (final review, A3): where
 * the rush request finishes against its promise, what each other place on the table would have
 * done, and how many other requests still moved. It names no request (the rush is "the rush
 * request"; places come out of the caller's masked names), and it never claims every place was
 * tried: a search that found no harmless place says only that none was found. `null` for a
 * reorder, which has no alternatives.
 */
export function whyThisPlace(record: DecisionRecord): string | null {
  if (record.kind !== 'accept' || record.chosen === null) return null;
  const { chosen, rush, names } = record;
  const newlyLate = record.impacts.filter((impact) => impact.newlyLate).length;
  const sentences: string[] = [];
  const here = shortPlace(chosen.placement, chosen.position, names);
  if (chosen.position === null) {
    sentences.push(`${here}: the rush request waits without a place, and ${newlyLateWords(newlyLate, 'now')}.`);
  } else {
    const finish = rush?.earliestFinish ?? null;
    const promised = rush?.promisedDate ?? null;
    // A date that could still change is worded as a plan, never as kept or missed (Astra's second review, 5.3).
    // A record from before the status was kept doesn't say, so it too is the plan (third review, 5.3 #3).
    const unsure = rush?.status !== undefined && rush.status !== 'firm';
    const when =
      finish === null
        ? 'the rush request has no firm date yet'
        : rush?.status === undefined
          ? `the rush request was planned to finish ${formatDay(finish)}${promised === null ? '' : ` (promised ${formatDay(promised)})`}`
          : unsure
          ? `the rush request is planned to finish ${formatDay(finish)}, a date that could still change${promised === null ? '' : ` (promised ${formatDay(promised)})`}`
          : `the rush request finishes ${formatDay(finish)}${promised === null ? '' : `, ${rush?.late ? 'after' : 'by'} its promised date of ${formatDay(promised)}`}`;
    sentences.push(`${here}, ${when}, and ${newlyLateWords(newlyLate, 'now')}.`);
  }
  // The other places on the table, once each (two offers can land on the same place).
  const seen = new Set<number>(chosen.position === null ? [] : [chosen.position]);
  for (const offer of record.considered) {
    if (offer.chosen || offer.position === null || seen.has(offer.position)) continue;
    seen.add(offer.position);
    const there = shortPlace(offer.placement, offer.position, names);
    const finished = offer.rushFinish === null ? '' : `it would have finished ${formatDay(offer.rushFinish)}, and `;
    sentences.push(`${there}, ${finished}${newlyLateWords(offer.newlyLateCount, 'would')}.`);
  }
  if (record.considered.some((offer) => offer.outcome === 'not-possible')) sentences.push('No place where nobody newly misses a promised date was found.');
  const moved = record.impacts.length;
  sentences.push(moved === 0 ? 'No other request moved.' : `${plural(moved, 'other request')} still moved.`);
  return sentences.join(' ');
}

const decisionOf = (record: DecisionRecord): ToolDecision => ({
  decisionId: record.decisionId,
  rushKey: record.rush?.key ?? null,
  rushTitle: record.rush?.title ?? null,
  chosen: placementWords(record.chosen?.placement ?? null, record.chosen?.position ?? null, record.names),
  approvedBy: record.approvedBy.displayName,
  approvedAt: record.approvedAt,
  reason: record.reason,
  reasonCategory: record.reasonCategory,
  moved: record.impacts.map((impact) => moveOfRecord(impact, record.names)),
  considered: record.considered.map((offer) => consideredOf(offer, record.names)),
  whyThisPlace: whyThisPlace(record),
});

/** The requests a placement names (before:KEY, after:KEY), so they can be checked and masked too. */
const placementRequests = (placement: Placement | undefined | null): string[] =>
  placement && (placement.kind === 'before' || placement.kind === 'after') ? [placement.request] : [];

// ---------------------------------------------------------------- the tools

/** What one account may do in a space, and which of some issues it may open (issue security counts). */
interface Held {
  browse: boolean;
  agent: boolean;
  spaceAdmin: boolean;
  openable: Set<string>;
}

/** Asked of Jira as the app, for the platform's account (T-004); `null` when Jira can't say. */
async function heldBy(jira: JiraClient, accountId: string, projectId: string, issueIds: readonly string[]): Promise<Held | null> {
  const openable = new Set<string>();
  let held: Held | null = null;
  // At most 1000 issues per check (permissions/check reference).
  for (let start = 0; start === 0 || start < issueIds.length; start += 1000) {
    const result = await checkPermissions(jira, {
      accountId,
      projectId,
      projectPermissions: ['BROWSE_PROJECTS', 'SERVICEDESK_AGENT', 'ADMINISTER_PROJECTS'],
      issueIds: issueIds.slice(start, start + 1000),
    });
    if (!result.ok) return null;
    held ??= { browse: result.data.project.BROWSE_PROJECTS, agent: result.data.project.SERVICEDESK_AGENT, spaceAdmin: result.data.project.ADMINISTER_PROJECTS, openable };
    for (const id of result.data.issues.BROWSE_PROJECTS ?? []) openable.add(id);
  }
  return held;
}

/** Rights for the services the tools call: the same check, without issues. */
function appRights(jira: JiraClient): RightsSource {
  return {
    async inSpace(caller, projectId) {
      const held = await heldBy(jira, caller.accountId, projectId, []);
      return held === null ? null : { browse: held.browse, agent: held.agent, spaceAdmin: held.spaceAdmin };
    },
    isJiraAdmin: async () => false,
    canSeeRequest: async () => false,
  };
}

/** How much one reply lists (review of T-401, 5). */
export interface ActionLimits {
  /** Requests listed in the queue, and again among the new ones. */
  rows?: number;
  /** Moved requests listed per offer or decision. */
  moved?: number;
  /** Days listed per step of an explained date. */
  days?: number;
}

/** How a request the caller can't open in Jira is named: no key, no title (review of T-401, 2; coord follow-up 1). */
export const HIDDEN_REQUEST_WORDS = "a request you can't open";

/** A request's title, or nothing for one the caller can't open (review of T-401, 2). */
const titleFor = (openable: Set<string>, id: string, title: string): string => (openable.has(id) ? title : '');

/** The names with every request the caller can't open renamed, so no word of it reaches a reply. */
const maskNames = (names: NameDirectory, openable: Set<string>): NameDirectory => ({
  ...names,
  requests: Object.fromEntries(Object.entries(names.requests).map(([id, name]) => [id, openable.has(id) ? name : { key: HIDDEN_REQUEST_WORDS, title: '' }])),
});

interface Scope {
  caller: Caller;
  deskId: string;
  projectId: string;
  accountId: string;
}

export function createActions(deps: ActionDeps, limits: ActionLimits = {}): ActionHandlers {
  const maxRows = limits.rows ?? 50;
  const maxMoved = limits.moved ?? 25;
  const maxDays = limits.days ?? 30;
  const rights = appRights(deps.jira);
  /**
   * Who can open which request, for the tool's caller: one answer, the platform's permission check
   * for that account (T-004), used by every service the tools call and by the tools' own masking
   * (Astra's third review, 3.4). Never a search as "the user", which may see more or less than the
   * account the platform names. The space comes from the caller `allowed` builds. Fails closed.
   */
  const visibility: Visibility = async (caller, ids) => {
    const projectId = screenProject(caller);
    const unique = [...new Set(ids)].filter((id) => id !== '');
    if (projectId === null || unique.length === 0) return new Set();
    return (await heldBy(deps.jira, caller.accountId, projectId, unique))?.openable ?? new Set();
  };
  const services = { ...deskService({ ...deps, rights, visibility }), ...offersService(deps), ...decisionsService({ ...deps, visibility }), ...dashboardService({ ...deps, rights }) };
  const call = async (name: ResolverName, request: unknown, caller: Caller): Promise<unknown> => {
    const service = services[name] as ((request: unknown, caller: Caller) => Promise<Result<unknown>>) | undefined;
    if (!service) return refuse('FAILED', TRY_LATER);
    return need(await service(request, caller));
  };

  const accountOf = (context: ActionContext): string => {
    const accountId = context?.principal?.accountId;
    return typeof accountId === 'string' && accountId !== '' ? accountId : refuse('NO_PERMISSION', 'Sign in to use Honest Queue.');
  };

  /**
   * The platform's caller, allowed on this desk under `rule`, as a caller the services accept. With
   * `requestId`, that request must be one they can open (issue security). Jira not answering reads
   * as "not visible", never as more (review of T-401, nit).
   */
  const allowed = async (
    context: ActionContext,
    desk: { desk_id: string; project_id: string; leads_json: unknown },
    rule: 'viewer' | 'lead',
    hidden: string,
    requestId?: string,
  ): Promise<Scope> => {
    const accountId = accountOf(context);
    const caller: Caller = { accountId, accountType: 'unknown', extension: { project: { id: desk.project_id } } };
    const held = await heldBy(deps.jira, accountId, desk.project_id, requestId === undefined ? [] : [requestId]);
    if (held === null || !canView(held)) return refuse('NOT_VISIBLE', hidden);
    if (requestId !== undefined && !held.openable.has(requestId)) return refuse('NOT_VISIBLE', hidden);
    const leads = Array.isArray(desk.leads_json) ? desk.leads_json.map(String) : [];
    if (rule === 'lead' && !canAct(held, caller, { deskId: desk.desk_id, projectId: desk.project_id, leads })) {
      return refuse('NO_PERMISSION', "Only one of this desk's leads can do that.");
    }
    return { caller, deskId: desk.desk_id, projectId: desk.project_id, accountId };
  };

  /** Which of these requests the caller may open; the rest have their titles left out. */
  const openableOf = async (scope: Scope, ids: readonly string[]): Promise<Set<string>> => new Set(await visibility(scope.caller, ids));

  const requestKeyOf = (payload: { requestKey?: unknown }): string => {
    const key = typeof payload?.requestKey === 'string' ? payload.requestKey.trim().toUpperCase() : '';
    return KEY.test(key) ? key : refuse('INVALID_INPUT', 'Give the Jira key of the request, for example DESK-42.');
  };

  /** The request's desk, or the same "not visible" answer as for a request this person can't see. */
  const deskOfRequest = async (key: string, context: ActionContext, rule: 'viewer' | 'lead'): Promise<Scope & { requestId: string }> => {
    // The same key can sit on detached sample desks too (Remove keeps their history): only live
    // desks count, and exactly one must hold it (demo site, 13 Dec).
    // A done row left on an old desk after a move doesn't count against the open one (Astra's third review, 3.5).
    const member = await memberRow(deps.tables, { issueKey: key });
    if (member === null) return refuse('NOT_VISIBLE', HIDDEN_REQUEST);
    const { row, desk } = member;
    return { ...(await allowed(context, desk, rule, HIDDEN_REQUEST, row.issue_id)), requestId: row.issue_id };
  };

  const meta = (summary: string, deskRevision: number, clock: Clock): ToolMeta => ({ summary, deskRevision, clock, basis: BASIS_NOTE });

  /** Runs a tool: never throws, every failure is an `{ error }`. */
  const run =
    <K extends ActionKey>(key: K, body: (payload: ActionPayloads[K], context: ActionContext) => Promise<ActionData[K] & ToolMeta>): Handler<K> =>
    async (payload, context) => {
      try {
        return await body((payload ?? {}) as ActionPayloads[K], context ?? {});
      } catch (thrown) {
        if (thrown instanceof Refusal) return thrown.reply;
        // A missing table means the store is still being set up: the gate around the tool answers that.
        if (classifySqlError(thrown).kind === 'no-table') throw thrown;
        // The tool and the kind of error only: no inputs in the logs.
        console.error(`[action] ${key} failed:`, thrown instanceof Error ? thrown.name : typeof thrown);
        return fail('FAILED', TRY_LATER);
      }
    };

  return {
    'list-desk': run('list-desk', async (payload, context) => {
      accountOf(context);
      const spaceKey = typeof payload.spaceKey === 'string' ? payload.spaceKey.trim().toUpperCase() : '';
      if (!SPACE_KEY.test(spaceKey)) refuse('INVALID_INPUT', 'Give the key of the service space, for example DESK.');
      // A sample desk that Remove detached keeps the old key in old rows: skip it (demo site, 13 Dec).
      const desk = (await deps.tables.desks.find({ project_key: spaceKey }, { limit: 20 })).find((candidate) => !isDetachedDesk(candidate));
      // No desk and a desk you can't see get the same answer (review of T-401, 6).
      if (desk === undefined) return refuse('NOT_VISIBLE', HIDDEN_DESK);
      const scope = await allowed(context, desk, 'viewer', HIDDEN_DESK);
      const view = (await call('getDesk', { projectId: scope.projectId }, scope.caller)) as DeskView;
      const openable = await openableOf(scope, [...view.requests, ...view.unplaced].map((row) => row.requestId));
      const line = (row: DeskRequestRow, position: number | null) =>
        openable.has(row.requestId) ? lineOfRow(row, position) : { ...lineOfRow(row, position), key: HIDDEN_REQUEST_WORDS, title: '' };
      const allQueue = view.requests.map((row, index) => line(row, index + 1));
      const allUnplaced = view.unplaced.map((row) => line(row, null));
      const queue = allQueue.slice(0, maxRows);
      const unplaced = allUnplaced.slice(0, maxRows);
      const late = allQueue.filter((entry) => entry.late === true).length;
      const cut = allQueue.length - queue.length + (allUnplaced.length - unplaced.length);
      // A first read of Jira that failed leaves the desk unread: say that, never "none late" for a
      // queue nobody could read (Astra's second review, section 9).
      const problem = view.desk.lastReadProblem;
      if (problem !== undefined) {
        const summary = `${problem} ("Read from Jira" is on the desk's queue page.) Until the desk is read, this is not its queue, so it says nothing about who is late.`;
        return { spaceKey, queue, unplaced, readProblem: problem, ...meta(summary, view.desk.revision, view.desk.clock) };
      }
      const summary =
        `${plural(allQueue.length, 'request')} in the queue, ${late === 0 ? 'none' : late} late.` +
        (allUnplaced.length === 0 ? '' : ` ${plural(allUnplaced.length, 'new request')} ${allUnplaced.length === 1 ? 'is' : 'are'} waiting for a place.`) +
        (cut === 0 ? '' : ` ${cut} more not listed here; the desk page shows them all.`);
      return { spaceKey, queue, unplaced, ...meta(summary, view.desk.revision, view.desk.clock) };
    }),

    'promise-stats': run('promise-stats', async (payload, context) => {
      accountOf(context);
      const spaceKey = typeof payload.spaceKey === 'string' ? payload.spaceKey.trim().toUpperCase() : '';
      if (!SPACE_KEY.test(spaceKey)) refuse('INVALID_INPUT', 'Give the key of the service space, for example DESK.');
      // The same lookup and the same answer for "no desk" and "not yours" as list-desk.
      const desk = (await deps.tables.desks.find({ project_key: spaceKey }, { limit: 20 })).find((candidate) => !isDetachedDesk(candidate));
      if (desk === undefined) return refuse('NOT_VISIBLE', HIDDEN_DESK);
      const scope = await allowed(context, desk, 'viewer', HIDDEN_DESK);
      const board = (await call('getDashboard', { deskId: scope.deskId }, scope.caller)) as PromiseDashboard;
      // A request the caller can't open is at risk without its key or title (same rule as list-desk).
      const openable = await openableOf(scope, board.atRisk.map((risk) => risk.requestId));
      const reviewer = (id: string, team: string) => withTeam(board.names, id, board.names.teams[team] ?? null);
      const record: ActionData['promise-stats']['record'] =
        board.record.state === 'ready'
          ? { state: 'ready', percentKept: board.record.percent, kept: board.record.kept, missed: board.record.missed, since: board.record.since }
          : { state: 'not-enough-history', resolved: board.record.resolved, needed: board.record.needed };
      const load = board.load.rows.map((row) => ({
        reviewer: reviewer(row.reviewer, row.team),
        weeks: row.cells.map((cell, index) => ({ from: board.load.weeks[index].from, label: board.load.weeks[index].label, booked: cell.booked, available: cell.available })),
      }));
      let busiest: ActionData['promise-stats']['busiest'] = null;
      for (const row of load) {
        const booked = row.weeks.reduce((sum, week) => sum + week.booked, 0);
        const available = row.weeks.reduce((sum, week) => sum + week.available, 0);
        if (available === 0 || booked === 0) continue;
        if (busiest === null || booked / available > busiest.booked / busiest.available) busiest = { reviewer: row.reviewer, booked, available };
      }
      const atRisk = board.atRisk.slice(0, maxRows).map((risk) => ({
        key: openable.has(risk.requestId) ? risk.key : HIDDEN_REQUEST_WORDS,
        title: titleFor(openable, risk.requestId, risk.title),
        reason: RISK_LABELS[risk.reason],
        promisedDate: risk.promisedDate,
        earliestFinish: risk.earliestFinish,
        note: risk.words,
      }));
      const sentences = [
        record.state === 'ready'
          ? `Promises kept: ${record.percentKept}% (${record.kept} of ${record.kept + record.missed} resolved by the date first promised) since ${formatDay(record.since)}.`
          : `Not enough history yet: ${record.resolved} of the ${record.needed} resolved requests needed for a share kept.`,
        board.atRisk.length === 0 ? 'Nothing at risk now.' : `${plural(board.atRisk.length, 'request')} at risk now.`,
        busiest === null ? 'Nobody booked yet over the next four weeks.' : `Busiest over the next four weeks: ${busiest.reviewer}, ${busiest.booked} of ${busiest.available} working days booked.`,
      ];
      if (board.isSample) sentences.push('This is the sample desk: its record is sample history.');
      if (board.atRisk.length > atRisk.length) sentences.push(`${board.atRisk.length - atRisk.length} more at risk not listed here; the desk's Dashboard tab shows them all.`);
      return {
        spaceKey,
        record,
        sampleHistory: board.isSample,
        trend: board.trend.map((week) => ({ weekOf: week.weekOf, resolved: week.resolved, kept: week.kept, percentKept: week.percent })),
        atRisk,
        busiest,
        load,
        ...meta(sentences.join(' '), board.deskRevision, board.clock),
      };
    }),

    'explain-date': run('explain-date', async (payload, context) => {
      accountOf(context);
      const key = requestKeyOf(payload);
      const scope = await deskOfRequest(key, context, 'viewer');
      const answer = (await call('explainDate', { requestId: scope.requestId }, scope.caller)) as DateExplanation;
      const { explanation } = answer;
      const names = maskNames(answer.names, await openableOf(scope, Object.keys(answer.names.requests)));
      let cutDays = 0;
      const steps: ToolExplainedStep[] = explanation.steps.map((step) => {
        cutDays = Math.max(cutDays, step.timeline.filter((day) => day.state.kind !== 'idle').length - maxDays);
        const teamName = step.team === null ? null : (names.teams[step.team] ?? null);
        return {
          team: teamName ?? (step.team === null ? 'No team yet' : 'A team'),
          days: step.days,
          canBeDoneBy: step.eligible.map((id) => withTeam(names, id, teamName)),
          only: step.limitedTo === 'named' && step.eligible.length > 0 ? withTeam(names, step.eligible[0], teamName) : null,
        start: step.start,
        finish: step.finish,
        timeline: step.timeline
          .filter((day) => day.state.kind !== 'idle')
          .slice(0, maxDays)
          .map((day): ToolDayLine => ({ date: day.date, worked: day.state.kind === 'work', what: dayWords(day.state, names) })),
        };
      });
      const request: ToolRequestLine = {
        key,
        title: names.requests[scope.requestId]?.title ?? '',
        earliestFinish: explanation.finish,
        promisedDate: explanation.promisedDate,
        late: explanation.late,
        status: explanation.status,
        note: noteFor(explanation.status),
      };
      const summary =
        explanation.finish === null
          ? `${key} has no earliest finish date yet. ${noteFor(explanation.status) ?? ''}`.trim()
          : `${key} is expected to finish on ${formatDay(explanation.finish)}${explanation.promisedDate ? `; it was promised for ${formatDay(explanation.promisedDate)}` : ''}${explanation.late ? ', so it is late' : ''}.`;
      // A cut list is said, as list-desk and compare-offers do (Astra's second review, section 9).
      const cutNote = cutDays > 0 ? ` Up to ${plural(maxDays, 'day')} ${maxDays === 1 ? 'is' : 'are'} listed per step; ${cutDays} more not listed.` : '';
      return { request, steps, ...meta(summary + cutNote, answer.deskRevision, answer.clock) };
    }),

    'get-decision': run('get-decision', async (payload, context) => {
      accountOf(context);
      const key = requestKeyOf(payload);
      const scope = await deskOfRequest(key, context, 'viewer');
      const summaries = (await call('listDecisions', { deskId: scope.deskId, requestId: scope.requestId }, scope.caller)) as Array<{ decisionId: string }>;
      const decisions: ToolDecision[] = [];
      const records: DecisionRecord[] = [];
      const maxDecisions = 10;
      for (const summary of summaries.slice(0, maxDecisions)) records.push((await call('getDecision', { decisionId: summary.decisionId }, scope.caller)) as DecisionRecord);
      const named = (record: DecisionRecord) => [...placementRequests(record.chosen?.placement), ...record.considered.flatMap((offer) => placementRequests(offer.placement))];
      const openable = await openableOf(
        scope,
        records.flatMap((record) => [
          ...Object.keys(record.names.requests),
          ...(record.rush ? [record.rush.requestId] : []),
          ...record.impacts.map((impact) => impact.requestId),
          ...named(record),
        ]),
      );
      let cutMoved = 0;
      for (const record of records) {
        const hidden = (id: string) => !openable.has(id);
        // A place can name a request the names don't list: it is masked like any other it can't open.
        const unlisted = Object.fromEntries(named(record).filter((id) => record.names.requests[id] === undefined).map((id) => [id, { key: HIDDEN_REQUEST_WORDS, title: '' }]));
        const listed: DecisionRecord = { ...record, names: { ...record.names, requests: { ...unlisted, ...record.names.requests } } };
        const masked: DecisionRecord = {
          ...record,
          // The written reason, judged on this final set of what the caller can open (Astra's third
          // review, 3.4): dropped when any request the decision names is hidden from them.
          reason: maskDecision(listed, openable).reason,
          names: maskNames(listed.names, openable),
          rush: record.rush && hidden(record.rush.requestId) ? { ...record.rush, key: HIDDEN_REQUEST_WORDS, title: '' } : record.rush,
          impacts: record.impacts.map((impact) => (hidden(impact.requestId) ? { ...impact, key: HIDDEN_REQUEST_WORDS, title: '' } : impact)),
        };
        const decision = decisionOf(masked);
        // Every moved request left out, added up over the decisions listed (Astra's third review, 7.2).
        cutMoved += Math.max(0, decision.moved.length - maxMoved);
        decisions.push({ ...decision, moved: decision.moved.slice(0, maxMoved) });
      }
      const loaded = await loadDesk(deps.tables, { deskId: scope.deskId });
      const revision = loaded.kind === 'desk' ? loaded.state.revision : 0;
      const clock: Clock = loaded.kind === 'desk' ? loaded.state.clock : { mode: 'real', today: deps.now().slice(0, 10) as IsoDate };
      // Cut lists are said (Astra's second review, section 9): older decisions, and moved requests per decision.
      const sentences = [
        summaries.length === 0
          ? `No approved decision involves ${key}.`
          : summaries.length >= MAX_LISTED_DECISIONS
            ? `At least ${plural(summaries.length, 'approved decision')} involve ${key}.`
            : `${plural(summaries.length, 'approved decision')} ${summaries.length === 1 ? 'involves' : 'involve'} ${key}.`,
      ];
      // The desk's list itself stops at its newest MAX_LISTED_DECISIONS: past that, older ones can't be counted.
      if (summaries.length > decisions.length) {
        const older = summaries.length - decisions.length;
        sentences.push(summaries.length >= MAX_LISTED_DECISIONS ? `The newest ${decisions.length} are listed; at least ${older} older not listed.` : `The newest ${decisions.length} are listed; ${older} older not listed.`);
      }
      if (cutMoved > 0) sentences.push(`Up to ${plural(maxMoved, 'moved request')} ${maxMoved === 1 ? 'is' : 'are'} listed per decision; ${cutMoved} more not listed.`);
      return { requestKey: key, decisions, ...meta(sentences.join(' '), revision, clock) };
    }),

    'compare-offers': run('compare-offers', async (payload, context) => {
      accountOf(context);
      const key = requestKeyOf(payload);
      const parsed = parseOfferList(typeof payload.offers === 'string' ? payload.offers : undefined);
      if (!parsed.ok) return refuse('INVALID_INPUT', parsed.problem);
      const scope = await deskOfRequest(key, context, 'viewer');
      const loaded = await loadDesk(deps.tables, { deskId: scope.deskId });
      if (loaded.kind === 'none') return refuse('NOT_VISIBLE', HIDDEN_REQUEST);
      const state = loaded.state;
      const queued = new Map(state.requests.filter((request) => state.order.includes(request.id)).map((request) => [request.key, request.id]));
      const placements = parsed.value.map((place: ToolPlacement): Placement => {
        if (place.kind !== 'before' && place.kind !== 'after') return place;
        const id = queued.get(place.requestKey);
        return id === undefined ? refuse('INVALID_INPUT', `${place.requestKey} is not in the queue.`) : { kind: place.kind, request: id };
      });
      // Read-only for real: any agent may call this tool, so it keeps no comparison and saves no read
      // of Jira to the shared desk (final review, 2). The lead's panel is where offers are kept and accepted.
      const preview = need(await compareReadOnly(deps, { deskId: scope.deskId, requestId: scope.requestId, ...(placements.length > 0 ? { placements } : {}) }));
      const openable = await openableOf(scope, Object.keys(preview.names.requests));
      const names = maskNames(preview.names, openable);
      let cut = 0;
      const offers = preview.offers.map((offer) => {
        const shown = offerOf(offer, names);
        // Every moved request left out, added up over the offers (Astra's third review, 7.2).
        cut += Math.max(0, shown.moved.length - maxMoved);
        return { ...shown, moved: shown.moved.slice(0, maxMoved).map((move, index) => ({ ...move, title: titleFor(openable, offer.impacts[index].request, move.title) })) };
      });
      const dated: DatedRequest | null = preview.offers.find((offer) => offer.rush !== null)?.rush ?? null;
      const rush: ToolRequestLine = {
        key,
        title: preview.names.requests[scope.requestId]?.title ?? '',
        earliestFinish: null,
        promisedDate: dated?.promisedDate ?? null,
        late: null,
        status: 'none',
        note: 'Its date depends on where it is taken: see each offer.',
      };
      // Every placed offer counts, the fairest included (Codex's review of F, SHOULD 4); when the
      // fairest is the only one placed, its own headline says it and the sentence is left out.
      const placed = offers.filter((offer) => offer.outcome === 'placed');
      const safe = placed.filter((offer) => offer.newlyLateKeys.length === 0);
      const sentences = [`${plural(offers.length, 'offer')} compared for ${key}.`];
      if (placed.some((offer) => offer.fairest === undefined)) {
        sentences.push(safe.length === 0 ? 'Every placed offer makes someone newly miss a promised date.' : `${safe[0].offer} makes nobody newly miss a promised date.`);
      }
      const fairest = offers.find((offer) => offer.fairest !== undefined)?.fairest;
      if (fairest !== undefined) sentences.push(fairest.headline);
      if (cut > 0) sentences.push(`Up to ${plural(maxMoved, 'moved request')} ${maxMoved === 1 ? 'is' : 'are'} listed per offer; ${cut} more not listed.`);
      const summary = sentences.join(' ');
      return { rush, offers, ...meta(summary, preview.deskRevision, preview.clock) };
    }),

    'propose-steps': run('propose-steps', async (payload, context) => {
      accountOf(context);
      const key = requestKeyOf(payload);
      const parsed = parseProposedSteps(typeof payload.steps === 'string' ? payload.steps : '');
      if (!parsed.ok) return refuse('INVALID_INPUT', parsed.problem);
      const scope = await deskOfRequest(key, context, 'lead');
      const loaded = await loadDesk(deps.tables, { deskId: scope.deskId });
      if (loaded.kind === 'none') return refuse('NOT_VISIBLE', HIDDEN_REQUEST);
      const state = loaded.state;
      // Read as the app, now that the caller is known to be one of this desk's leads.
      const text = await readIssueText(deps.jira, scope.requestId, 'app');
      if (!text.ok) return refuse('FAILED', "Couldn't read the request in Jira. Try again in a moment.");
      const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
      // Restricted comments (a role or group only) are never read: the app can't tell whether this
      // lead is in it. Every way a quote can fail gets the same answer, so nothing can be guessed
      // (review of T-401, 1).
      const readable = text.data.comments.filter((comment) => !comment.restricted);
      const steps: ProposedStep[] = parsed.value.map((step, index) => {
        const notFound = () => refuse('INVALID_INPUT', `Step ${index + 1}: that quote is not in any part of the request you can see.`);
        const comment = step.commentId === null ? null : (readable.find((candidate) => candidate.id === step.commentId) ?? notFound());
        const source: TextSpan['source'] = comment ? { kind: 'comment', commentId: comment.id } : { kind: 'description' };
        const body = comment ? comment.body : text.data.description;
        const start = body.indexOf(step.quote);
        if (start < 0) notFound();
        const team = state.teams.find((candidate) => same(candidate.name, step.team)) ?? null;
        const named = step.reviewer;
        const reviewer = named === null ? null : (state.reviewers.find((candidate) => same(candidate.displayName, named) && (team === null || candidate.team === team.id)) ?? null);
        return {
          teamName: step.team,
          team: team?.id ?? null,
          days: step.days,
          reviewerName: named,
          reviewer: reviewer?.id ?? null,
          citations: [{ source, start, end: start + step.quote.length, text: step.quote }],
        };
      });
      let proposalId: string;
      try {
        proposalId = (await createProposal(deps, { deskId: scope.deskId, requestId: scope.requestId, source: 'agent', createdBy: scope.caller.accountId, steps })).id;
      } catch (thrown) {
        if (thrown instanceof ProposalTooLarge) return refuse('INVALID_INPUT', thrown.message);
        throw thrown;
      }
      const summary = `Saved ${plural(parsed.value.length, 'proposed step')} for ${key}. ${PROPOSAL_NEXT_STEP}`;
      return {
        proposalId,
        status: 'pending',
        steps: parsed.value.map((step) => ({ team: step.team, days: step.days, reviewer: step.reviewer, quote: step.quote })),
        next: PROPOSAL_NEXT_STEP,
        ...meta(summary, state.revision, state.clock),
      };
    }),

    'save-customer-draft': run('save-customer-draft', async (payload, context) => {
      accountOf(context);
      const key = requestKeyOf(payload);
      const givenId = typeof payload.decisionId === 'string' ? payload.decisionId.trim() : '';
      if (!DECISION_ID.test(givenId)) return refuse('INVALID_INPUT', 'Give the decision ID from the request to draft the message.');
      // The panel's prompt gives the decision with the key of the facts it lists (Astra's third review, 5.3 #7).
      const { decisionId, factsKey } = splitPromptDecisionId(givenId);
      const message = typeof payload.message === 'string' ? payload.message : '';
      if (message.trim() === '') return refuse('INVALID_INPUT', 'Give the draft message to save.');
      // Only a desk lead drafts what a customer is told, as in the panel.
      const scope = await deskOfRequest(key, context, 'lead');
      // A draft a lead edited in the panel is replaced only with a notice (coord's review); the panel
      // also offers the lead's own words back.
      const before = (await deps.tables.customer_messages.find({ decision_id: decisionId, issue_id: scope.requestId }, { limit: 1 }))[0];
      const replacesLeadDraft = before?.draft_source === 'lead';
      // Saved as a draft only: nothing is sent from here, ever. The lead sends it from the panel.
      const saved = await saveDraft(deps, { requestId: scope.requestId, decisionId, text: message, source: 'rovo', by: scope.accountId, ...(factsKey === null ? {} : { factsKey }) });
      if (!saved.ok) return refuse(saved.error.code, saved.error.message);
      const { problems } = saved.data;
      const loaded = await loadDesk(deps.tables, { deskId: scope.deskId });
      const revision = loaded.kind === 'desk' ? loaded.state.revision : 0;
      const clock: Clock = loaded.kind === 'desk' ? loaded.state.clock : { mode: 'real', today: deps.now().slice(0, 10) as IsoDate };
      const replaced = replacesLeadDraft ? ' It replaced a draft a desk lead had edited; the panel can put theirs back.' : '';
      const summary =
        problems.length === 0
          ? `Saved a draft message for the customer of ${key}.${replaced} ${CUSTOMER_DRAFT_NEXT_STEP}`
          : `Saved a draft message for the customer of ${key}, but it must be changed before it can be sent: ${problems.join(' ')}${replaced} ${CUSTOMER_DRAFT_NEXT_STEP}`;
      return { requestKey: key, decisionId, saved: true, problems, next: CUSTOMER_DRAFT_NEXT_STEP, ...meta(summary, revision, clock) };
    }),
  };
}

// ---------------------------------------------------------------- what the manifest's functions call

let live: Promise<ActionHandlers> | null = null;

/** The handlers on the real store and Jira, built on first use so nothing loads the platform at import time. */
function liveActions(): Promise<ActionHandlers> {
  live ??= (async () => {
    const [{ forgeTransport, jiraClient }, { forgeRunner }, { sqlTables }, { randomUUID }] = await Promise.all([
      import('../jira/client'),
      import('../store/sql'),
      import('../store/tables'),
      import('node:crypto'),
    ]);
    return createActions({
      tables: sqlTables(await forgeRunner()),
      jira: jiraClient(await forgeTransport()),
      now: () => new Date().toISOString(),
      newId: (prefix) => `${prefix}-${randomUUID()}`,
    });
  })().catch((thrown: unknown) => {
    live = null;
    throw thrown;
  });
  return live;
}

/** What a tool says while the app's storage is still being set up (first use on a site). */
export const TOOL_SETTING_UP_WORDS = 'Honest Queue is setting up; try again in 2 to 3 minutes.';

/** What a tool says once the setup has been pending over 15 minutes (coord). */
export const TOOL_SETUP_STUCK_WORDS = "Honest Queue is still setting up. If this lasts more than 15 minutes, ask your Jira admin to open Honest Queue's admin page.";

/** Whether the store is ready, and how to start setting it up: the same gate the screens use. */
export interface StoreGate {
  ready(): Promise<{ ready: boolean }>;
  start(): void | Promise<void>;
}

/**
 * One tool behind the store gate: before the tables exist it answers SETTING_UP and starts the
 * migrations (once, under their lock), instead of failing on a missing table. Never throws.
 */
export function gatedTool<K extends ActionKey>(key: K, handlers: () => Promise<ActionHandlers>, gate: StoreGate) {
  return async (payload: ActionPayloads[K], context: ActionContext): Promise<ActionReply<K>> => {
    try {
      const { withStore } = await import('../store/migrations');
      const reply = await withStore(async () => (await handlers())[key](payload, context), gate.start, gate.ready as never);
      if (typeof reply === 'object' && reply !== null && 'ok' in reply && (reply as { ok: unknown }).ok === false) {
        const code = (reply as { error: { code: string } }).error.code;
        const stuck = (reply as { error: { details?: { progress?: { stuck?: boolean } } } }).error.details?.progress?.stuck === true;
        return code === 'SETTING_UP' ? fail('SETTING_UP', stuck ? TOOL_SETUP_STUCK_WORDS : TOOL_SETTING_UP_WORDS) : fail('FAILED', TRY_LATER);
      }
      return reply as ActionReply<K>;
    } catch {
      return fail('FAILED', TRY_LATER);
    }
  };
}

/** The live gate: the migrations' readiness, cached once ready, and the queued storage setup. */
let liveGate: Promise<StoreGate> | null = null;
function storeGate(): Promise<StoreGate> {
  liveGate ??= (async () => {
    const { cachedReadiness, forgeMigrationRunner, forgeSetupMarker, queueMigrations } = await import('../store/migrations');
    const runner = await forgeMigrationRunner();
    return {
      // Dated from when the migrations pending now were first seen, not the first install (coord, 14 Dec).
      ready: cachedReadiness(runner, undefined, await forgeSetupMarker()),
      // A queue push, awaited: the consumer runs the chain (nothing left running after the reply).
      start: () => queueMigrations(),
    };
  })().catch((thrown: unknown) => {
    liveGate = null;
    throw thrown;
  });
  return liveGate;
}

const liveTool =
  <K extends ActionKey>(key: K) =>
  async (payload: ActionPayloads[K], context: ActionContext): Promise<ActionReply<K>> => {
    try {
      const gate = await storeGate();
      return await gatedTool(key, liveActions, gate)(payload, context);
    } catch {
      return fail('FAILED', TRY_LATER);
    }
  };

export const actCompareOffers = liveTool('compare-offers');
export const actExplainDate = liveTool('explain-date');
export const actGetDecision = liveTool('get-decision');
export const actListDesk = liveTool('list-desk');
export const actPromiseStats = liveTool('promise-stats');
export const actProposeSteps = liveTool('propose-steps');
export const actSaveCustomerDraft = liveTool('save-customer-draft');
