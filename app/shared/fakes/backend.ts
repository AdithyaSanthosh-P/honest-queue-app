/**
 * In-memory stand-ins for every resolver and every tool, for building and
 * testing screens and agent code before the real services exist.
 *
 *   const fake = createFakeBackend();                 // a desk lead on the sample desk
 *   const preview = await fake.invoke('compareOffers', { requestId });
 *
 * It keeps real state: edits, reorders and accepted offers change the next
 * answer. The four responses the plan asks for:
 *   success        a lead compares and accepts
 *   STALE          call `fake.control.otherLeadReorders()` or
 *                  `fake.control.resolveInJira(id)` between compare and accept
 *   NO_PERMISSION  `createFakeBackend({ role: 'agent' })`, then compare or accept
 *   INCOMPLETE     compare the request with key `SAMPLE.incompleteKey`
 * Every other declared error and state has a control too (review L1-12):
 * `hideRequest`, `setTooLarge`, `stallMirror` / `failMirror` / `releaseMirrors`,
 * `failSeedStep`, `changePromiseInJira`, `reopenInJira`, `moveClock`, and
 * `failNext` / `failNextTool` for anything else. A handler that throws
 * answers `FAILED`, as the real resolvers must.
 */
import {
  customerFactsOf,
  draftProblems,
  rovoPromptFor,
  templateDraft,
  type CustomerMessageView,
  type DraftGuard,
  type DraftSource,
} from '../messages';
import {
  ACTIONS,
  CUSTOMER_DRAFT_NEXT_STEP,
  PROPOSAL_NEXT_STEP,
  ROVO_AGENT_KEY,
  ROVO_AGENT_NAME,
  parseOfferList,
  parseProposedSteps,
  type ActionKey,
  type ActionPayloads,
  type ActionReply,
  type ToolError,
  type ToolMeta,
  type ToolMove,
  type ToolRequestLine,
} from '../actions';
import { RISK_LABELS } from '../dashboard';
import { DASHBOARD_GRID_DAYS, dashboardOf, samplePromiseHistory } from '../dashboard-figures';
import { addDays, isIsoDate, weekdayOf, type IsoDate } from '../dates';
import { SLOT_WORDS, type SlotOffers, type SlotPicked, type SlotPickView } from '../slots';

/** The stand-in pick's ID (one pick at a time in the stand-in). */
const STAND_IN_PICK_ID = 'stand-in-pick-1';
/** The stand-in's dates for the Globex requester: Wednesday (its promise) and Friday. */
const SLOT_STAND_IN_OFFERS = [
  { token: 'slot-token-wed', date: '2027-01-06' as IsoDate },
  { token: 'slot-token-fri', date: '2027-01-08' as IsoDate },
];
import {
  MAX_REQUESTS_PER_DESK,
  WHAT_IF_KINDS,
  type DayColumn,
  type DeskEdit,
  type DeskRequestRow,
  type DeskSummary,
  type DeskView,
  type GridCell,
  type NameDirectory,
  type Viewer,
} from '../desk';
import type { Proposal, ProposedStep, TextSpan } from '../intake';
import {
  BASIS_NOTE,
  choseFairestResult,
  DEFAULT_PLACEMENTS,
  MAX_OFFERS,
  REASON_CATEGORIES,
  REASON_MAX_LENGTH,
  SIMULATION_WORDS,
  type AcceptData,
  type AcceptStaleDetails,
  type ComparePreview,
  type CompareRequest,
  type DatedRequest,
  type DecisionProperty,
  type DecisionRecord,
  type DecisionSummary,
  type MirrorStatus,
  type OfferView,
  type PortalPromise,
  type StaleChange,
} from '../offers';
import {
  RESOLVERS,
  SEED_STEPS,
  type Access,
  type Backend,
  type RequestOf,
  type ResolverName,
  type ResultOf,
  type SampleDeskState, type SampleTour } from '../resolvers';
import { ERROR_MEANINGS, err, ok, type AppError, type Err, type ErrorCode } from '../result';
import type { DeskInput, Impact, Placement, Plan, QueuedRequest, RequestId, RequestResult } from '../scheduler';
import { describeDay, describeDivergence, describeMissing, describePlacement } from '../wording';
import { SAMPLE, buildSampleDesk, type FakeDeskData, type FakeRequest } from './sample-desk';
import { impactsBetween, toyScheduler } from './toy-scheduler';

export type FakeRole =
  /** A Jira administrator who is also a desk lead. */
  | 'admin'
  | 'lead'
  /** An agent in the space who is not a lead: sees everything, changes nothing. */
  | 'agent'
  /** A licensed user who is not an agent in the space. */
  | 'outsider'
  /** The customer who raised the Globex request, in the portal. */
  | 'requester';

export interface FakeOptions {
  role?: FakeRole;
  /** Every call but `ping` fails with `SETTING_UP`, as in the first minute after install. */
  settingUp?: boolean;
  /** Start with no desk, as on a site where nothing has been set up yet. */
  noDesk?: boolean;
}

export interface FakeControl {
  setRole(role: FakeRole): void;
  setSettingUp(on: boolean): void;
  /** Another lead changes the queue: the desk revision moves on. */
  otherLeadReorders(): void;
  /** A request is resolved in Jira and no event has arrived yet: only a fresh read notices. */
  resolveInJira(requestId: RequestId): void;
  /** A request whose promised date is changed in Jira; only a fresh read notices (`request-changed`). */
  changePromiseInJira(requestId: RequestId, promisedDate: IsoDate | null): void;
  /** A resolved request reopened in Jira: it comes back to its place at the bottom (`request-arrived`). */
  reopenInJira(requestId: RequestId): void;
  /** A real-clock day passes: the desk's today moves on by `days` (`date-moved`). */
  moveClock(days: number): void;
  /** The viewer can no longer see this request in Jira (`NOT_VISIBLE`). */
  hideRequest(requestId: RequestId): void;
  /** The desk is over its size limit (`TOO_LARGE` from the desk, compare and the tools). */
  setTooLarge(on: boolean): void;
  /** Writes of the record to this request stay `pending` until `releaseMirrors`. */
  stallMirror(requestId: RequestId): void;
  /** Writes of the record to this request fail (`failed`, with a problem). */
  failMirror(requestId: RequestId): void;
  /** New writes to this request go through again; writes already held stay held until `releaseMirrors`. */
  resumeMirror(requestId: RequestId): void;
  /** Lets stalled writes through, oldest first, as a late queue would. */
  releaseMirrors(): void;
  /** What Jira's issue property holds now for a request (review L1-7). */
  propertyOf(requestId: RequestId): DecisionProperty | null;
  /** The next run of this step of "Create sample desk" fails. */
  failSeedStep(step: SampleDeskState['steps'][number]['name']): void;
  /** The next call to `name` fails with `code`. */
  failNext(name: ResolverName, code: ErrorCode): void;
  /** The next call to the tool `key` fails with `code`. */
  failNextTool(key: ActionKey, code: ErrorCode): void;
  /** The desk as the scheduler sees it now, for checking it with the real engine. */
  deskInput(): DeskInput;
  /** Back to the untouched sample desk. */
  reset(): void;
  /** The current desk revision. */
  revision(): number;
}

export interface FakeBackend extends Backend {
  /** Call a tool the way the Rovo agent or an MCP client would. */
  action<K extends ActionKey>(key: K, payload: ActionPayloads[K]): Promise<ActionReply<K>>;
  control: FakeControl;
}

interface StoredPreview {
  preview: ComparePreview;
  request: CompareRequest;
  /** What Jira said about each fingerprinted request when the preview was made. */
  snapshot: JiraSnapshot;
}

/** Per request: `closed`, or open with its promised date (`''` for none). */
type JiraSnapshot = Map<RequestId, string>;

/** A validation problem with an edit: answered with `INVALID_INPUT`. Anything else thrown is a bug: `FAILED`. */
class EditProblem extends Error {}

const VIEWERS: Record<FakeRole, Viewer> = {
  admin: { accountId: 'acct-admin', canView: true, canAct: true, isAdmin: true },
  lead: { accountId: 'acct-lead', canView: true, canAct: true, isAdmin: false },
  agent: { accountId: 'acct-agent', canView: true, canAct: false, isAdmin: false },
  outsider: { accountId: 'acct-outsider', canView: false, canAct: false, isAdmin: false },
  requester: { accountId: 'acct-requester', canView: false, canAct: false, isAdmin: false },
};

const DISPLAY_NAMES: Record<FakeRole, string> = {
  admin: 'Alex Admin',
  lead: 'Dana Lead',
  agent: 'Sam Agent',
  outsider: 'Olu Outsider',
  requester: 'Riley Requester',
};

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** How far ahead the stand-in plans: the scheduler's default horizon. */
const PLAN_DAYS = 365;

function fingerprintOf(snapshot: JiraSnapshot): string {
  const text = [...snapshot.entries()]
    .map(([id, state]) => `${id}:${state}`)
    .sort()
    .join('|');
  let hash = 5381;
  for (let index = 0; index < text.length; index += 1) hash = ((hash << 5) + hash + text.charCodeAt(index)) >>> 0;
  return hash.toString(16).padStart(8, '0');
}

export function createFakeBackend(options: FakeOptions = {}): FakeBackend {
  let role: FakeRole = options.role ?? 'lead';
  let settingUp = options.settingUp ?? false;
  let hasDesk = !options.noDesk;
  let desk: FakeDeskData = buildSampleDesk();
  /** IDs Jira would report as open right now. Differs from the desk only after `resolveInJira`. */
  let openInJira = new Set(desk.requests.map((request) => request.id));
  let proposals: Proposal[] = [];
  let decisions: DecisionRecord[] = [];
  let previews = new Map<string, StoredPreview>();
  /** Accepts by `${deskId}|${retryId}`, with a hash of what the retry ID was used for (review L1-4). */
  let accepted = new Map<string, { hash: string; data: AcceptData }>();
  /** Promised dates as Jira holds them, when they differ from what the desk last read. */
  let jiraPromised = new Map<RequestId, IsoDate | null>();
  let hidden = new Set<RequestId>();
  let tooLarge = false;
  let seed: SampleDeskState | null = null;
  let seedFailing: string | null = null;
  // The record on each Jira request (review L1-7).
  let properties = new Map<RequestId, DecisionProperty>();
  let mirrorStatus = new Map<string, MirrorStatus[]>();
  let stalled = new Set<RequestId>();
  let failing = new Set<RequestId>();
  let pendingWrites: { decision: DecisionRecord; requestId: RequestId; property: DecisionProperty }[] = [];
  /** Customer message drafts and sends, by `decisionId|requestId` (wave 2, B). */
  let messages = new Map<string, { text: string; source: DraftSource; savedAt: string; sent: { at: string; byName: string; text: string } | null }>();
  /** A lead's draft that Rovo's replaced, kept to be put back (coord's review of B). */
  let keptLead = new Map<string, { text: string; savedAt: string }>();
  let counter = 0;
  const forced = new Map<ResolverName, ErrorCode>();
  const forcedTools = new Map<ActionKey, ErrorCode>();

  const reset = () => {
    desk = buildSampleDesk();
    openInJira = new Set(desk.requests.map((request) => request.id));
    proposals = [];
    decisions = [];
    previews = new Map();
    accepted = new Map();
    jiraPromised = new Map();
    hidden = new Set();
    tooLarge = false;
    seed = null;
    seedFailing = null;
    properties = new Map();
    mirrorStatus = new Map();
    stalled = new Set();
    failing = new Set();
    pendingWrites = [];
    messages = new Map();
    keptLead = new Map();
    counter = 0;
    hasDesk = !options.noDesk;
  };

  const nextId = (prefix: string) => `${prefix}-${(counter += 1)}`;
  /** IDs for things an edit creates. Never the shape of a saved ID (`abs-1`), so a new one can't be mistaken for an old one. */
  let created = 0;
  const newId = (prefix: string) => `${prefix}-new-${(created += 1)}`;
  /** A clock that only moves when something happens, so answers are repeatable. */
  const now = () => new Date(Date.UTC(2027, 0, 4, 9, 0, 0) + counter * 60_000).toISOString();

  // ------------------------------------------------------------ reading the desk

  const findRequest = (id: RequestId) => desk.requests.find((request) => request.id === id);
  const findByKey = (key: string) => desk.requests.find((request) => request.key === key.trim().toUpperCase());

  const namesOf = (data: FakeDeskData): NameDirectory => ({
    teams: Object.fromEntries(data.teams.map((team) => [team.id, team.name])),
    reviewers: Object.fromEntries(data.reviewers.map((reviewer) => [reviewer.id, reviewer.displayName])),
    requests: Object.fromEntries(data.requests.map((request) => [request.id, { key: request.key, title: request.title }])),
  });

  const toQueued = (request: FakeRequest): QueuedRequest => ({
    id: request.id,
    promisedDate: request.promisedDate,
    steps: request.steps.map((step) => ({
      team: step.team,
      days: step.daysRemaining,
      reviewer: step.reviewer,
      owner: step.owner,
    })),
  });

  const toInput = (data: FakeDeskData): DeskInput => ({
    today: data.clock.today,
    policy: data.policy,
    teams: data.teams,
    reviewers: data.reviewers.map((reviewer) => ({ id: reviewer.id, team: reviewer.team, name: reviewer.displayName })),
    absences: data.absences.flatMap((absence) => {
      // Every day of the absence that the plan can reach: an absence that began long ago still covers today.
      const days = [];
      const first = absence.from > data.clock.today ? absence.from : data.clock.today;
      const last = addDays(data.clock.today, PLAN_DAYS);
      for (let date = first; date <= absence.to && date <= last; date = addDays(date, 1)) {
        days.push({ reviewer: absence.reviewer, date });
      }
      return days;
    }),
    holidays: data.holidays.map((holiday) => holiday.date),
    requests: data.order.flatMap((id) => {
      const request = data.requests.find((candidate) => candidate.id === id);
      return request ? [toQueued(request)] : [];
    }),
  });

  const summary = (): DeskSummary => ({
    deskId: SAMPLE.deskId,
    projectId: desk.projectId,
    projectKey: desk.projectKey,
    projectName: desk.projectName,
    queueJql: desk.queueJql,
    clock: desk.clock,
    revision: desk.revision,
    policy: desk.policy,
    isSample: true,
    needsSync: desk.requests.some((request) => request.state !== 'done' && !openInJira.has(request.id)),
    lastSyncedAt: now(),
  });

  const toRow = (request: FakeRequest, result: RequestResult | undefined): DeskRequestRow => ({
    requestId: request.id,
    key: request.key,
    title: request.title,
    state: request.state,
    position: result?.position ?? null,
    promisedDate: request.promisedDate,
    promiseSource: request.promiseSource,
    earliestFinish: result?.finish ?? null,
    status: result?.status ?? 'none',
    late: result?.late ?? null,
    missing: result?.missing ?? toyScheduler.schedule({ ...toInput(desk), requests: [toQueued(request)] }).results[0].missing,
    uncertainBecause: result?.uncertainBecause ?? [],
    inputsConfirmed: request.inputsConfirmed,
    steps: request.steps.map((step, index) => ({ index, ...step })),
    hasPendingProposal: proposals.some((proposal) => proposal.request === request.id && proposal.status === 'pending'),
    lastDecisionId:
      [...decisions].reverse().find((decision) => decision.impacts.some((impact) => impact.requestId === request.id))
        ?.decisionId ?? null,
  });

  const deskView = (): DeskView => {
    const plan = toyScheduler.schedule(toInput(desk));
    const results = new Map(plan.results.map((result) => [result.id, result]));
    const rows = desk.requests.map((request) => toRow(request, results.get(request.id)));
    return {
      desk: summary(),
      viewer: VIEWERS[role],
      requests: rows.filter((row) => row.state === 'open').sort((a, b) => (a.position ?? 0) - (b.position ?? 0)),
      unplaced: rows.filter((row) => row.state === 'unplaced'),
      names: namesOf(desk),
      maxRequests: MAX_REQUESTS_PER_DESK,
    };
  };

  // ------------------------------------------------------------ changing the desk

  /** Applies one edit to `data`. Returns the ID it made (or `null`), or throws a plain-words problem. */
  /**
   * Applies one edit to `data`, after checking it can't leave the desk
   * unplannable (review L1-3). Returns the ID it made (or `null`). A problem
   * with the edit throws `EditProblem` (plain words for the lead).
   */
  const applyEdit = (data: FakeDeskData, edit: DeskEdit): string | null => {
    const problem = (message: string): never => {
      throw new EditProblem(message);
    };
    const need = <T>(value: T | undefined, what: string): T => (value === undefined ? problem(`${what} isn't on this desk.`) : value);
    const request = (id: RequestId) => need(data.requests.find((candidate) => candidate.id === id), 'That request');
    const reviewer = (id: string) => need(data.reviewers.find((candidate) => candidate.id === id), 'That reviewer');
    const team = (id: string) => need(data.teams.find((candidate) => candidate.id === id), 'That team');
    const absence = (id: string) => need(data.absences.find((candidate) => candidate.id === id), 'That day off');
    const day = (value: unknown, what: string) => {
      if (!isIsoDate(value)) problem(`${what} must be a real date, written like 2027-01-08.`);
    };
    const range = (from: IsoDate, to: IsoDate) => {
      day(from, 'The first day out');
      day(to, 'The last day out');
      if (to < from) problem('The last day out is before the first.');
    };
    const name = (value: string, what: string) => {
      if (typeof value !== 'string' || value.trim() === '') problem(`${what} can't be empty.`);
    };
    const allSteps = () => data.requests.flatMap((candidate) => candidate.steps.map((step) => ({ request: candidate, step })));
    switch (edit.kind) {
      case 'add-team': {
        name(edit.name, 'A team name');
        const id = newId('team');
        data.teams.push({ id, name: edit.name.trim() });
        return id;
      }
      case 'rename-team':
        name(edit.name, 'A team name');
        team(edit.team).name = edit.name.trim();
        return null;
      case 'remove-team': {
        team(edit.team);
        if (data.reviewers.some((candidate) => candidate.team === edit.team)) problem('Move or remove the reviewers in this team first.');
        const user = allSteps().find(({ step }) => step.team === edit.team);
        if (user) problem(`${user.request.key} still has a step for this team. Change its steps first.`);
        data.teams = data.teams.filter((candidate) => candidate.id !== edit.team);
        return null;
      }
      case 'add-reviewer': {
        team(edit.team);
        name(edit.displayName, 'A reviewer name');
        const id = newId('rev');
        data.reviewers.push({ id, team: edit.team, displayName: edit.displayName.trim(), accountId: edit.accountId });
        return id;
      }
      case 'update-reviewer': {
        const target = reviewer(edit.reviewer);
        if (edit.team !== undefined && edit.team !== target.team) {
          team(edit.team);
          const named = allSteps().find(({ step }) => step.reviewer === target.id || step.owner === target.id);
          if (named) problem(`${named.request.key} has a step that only ${target.displayName} can do. Change it first.`);
          target.team = edit.team;
        }
        if (edit.displayName !== undefined) {
          name(edit.displayName, 'A reviewer name');
          target.displayName = edit.displayName.trim();
        }
        if (edit.accountId !== undefined) target.accountId = edit.accountId;
        return null;
      }
      case 'remove-reviewer': {
        const target = reviewer(edit.reviewer);
        const named = allSteps().find(({ step }) => step.reviewer === target.id || step.owner === target.id);
        if (named) problem(`${named.request.key} has a step that only ${target.displayName} can do, or that they started. Change it first.`);
        data.reviewers = data.reviewers.filter((candidate) => candidate.id !== edit.reviewer);
        data.absences = data.absences.filter((candidate) => candidate.reviewer !== edit.reviewer);
        return null;
      }
      case 'order-reviewers': {
        team(edit.team);
        const inTeam = data.reviewers.filter((candidate) => candidate.team === edit.team);
        if (
          inTeam.length !== edit.reviewers.length ||
          new Set(edit.reviewers).size !== edit.reviewers.length ||
          inTeam.some((candidate) => !edit.reviewers.includes(candidate.id))
        ) {
          problem('The new order must list every reviewer in the team once.');
        }
        const sorted = edit.reviewers.map((id) => reviewer(id));
        data.reviewers = [...data.reviewers.filter((candidate) => candidate.team !== edit.team), ...sorted];
        return null;
      }
      case 'add-absence': {
        reviewer(edit.reviewer);
        range(edit.from, edit.to);
        const id = newId('abs');
        data.absences.push({ id, reviewer: edit.reviewer, from: edit.from, to: edit.to, note: edit.note });
        return id;
      }
      case 'move-absence': {
        const target = absence(edit.absence);
        range(edit.from, edit.to);
        target.from = edit.from;
        target.to = edit.to;
        return null;
      }
      case 'remove-absence':
        absence(edit.absence);
        data.absences = data.absences.filter((candidate) => candidate.id !== edit.absence);
        return null;
      case 'add-holiday': {
        day(edit.date, 'A holiday');
        name(edit.name, 'A holiday name');
        if (data.holidays.some((candidate) => candidate.date === edit.date)) problem('There is already a holiday on that day.');
        const id = newId('hol');
        data.holidays.push({ id, date: edit.date, name: edit.name.trim() });
        return id;
      }
      case 'remove-holiday':
        need(data.holidays.find((candidate) => candidate.id === edit.holiday), 'That holiday');
        data.holidays = data.holidays.filter((candidate) => candidate.id !== edit.holiday);
        return null;
      case 'set-steps': {
        const target = request(edit.request);
        edit.steps.forEach((step, index) => {
          const label = `Step ${index + 1}`;
          if (step.team !== null) team(step.team);
          if (step.days !== null && (!Number.isInteger(step.days) || step.days < 0)) problem(`${label}: days must be a whole number, 0 or more.`);
          if (step.reviewer !== null) {
            const who = reviewer(step.reviewer);
            if (step.team === null || who.team !== step.team) problem(`${label}: ${who.displayName} isn't on that step's team.`);
          }
        });
        Object.assign(target, {
          inputsConfirmed: true,
          steps: edit.steps.map((step) => ({
            team: step.team,
            daysTotal: step.days,
            daysRemaining: step.days,
            reviewer: step.reviewer,
            owner: null,
            source: 'manual',
            citations: [],
          })),
        });
        return null;
      }
      case 'set-days-remaining': {
        const step = need(request(edit.request).steps[edit.step], 'That step');
        if (!Number.isInteger(edit.days) || edit.days < 0) problem('Days left must be a whole number, 0 or more.');
        step.daysRemaining = edit.days;
        if (edit.days === 0) step.owner = null;
        return null;
      }
      case 'set-promised-date':
        if (edit.promisedDate !== null) day(edit.promisedDate, 'A promised date');
        Object.assign(request(edit.request), { promisedDate: edit.promisedDate, promiseSource: edit.promisedDate ? 'manual' : null });
        return null;
      case 'set-leads':
        data.leads = edit.accountIds.map((accountId) => ({ accountId, displayName: accountId, avatarUrl: null }));
        return null;
      case 'set-queue-jql':
        name(edit.jql, 'The queue filter');
        data.queueJql = edit.jql;
        return null;
      case 'set-time-zone': {
        let known = typeof edit.timeZone === 'string' && edit.timeZone !== '';
        try {
          if (known) new Intl.DateTimeFormat('en-US', { timeZone: edit.timeZone });
        } catch {
          known = false;
        }
        if (!known) throw new EditProblem("That isn't a time zone this app knows. Pick one from the list, such as Europe/London.");
        data.clock = { ...data.clock, timeZone: edit.timeZone };
        return null;
      }
    }
  };

  /** Runs `work`; an `EditProblem` becomes `INVALID_INPUT`, anything else is a bug and is thrown on to `invoke`. */
  const tryEdits = <T>(work: () => T): { ok: true; value: T } | { ok: false; message: string } => {
    try {
      return { ok: true, value: work() };
    } catch (thrown) {
      if (thrown instanceof EditProblem) return { ok: false, message: thrown.message };
      throw thrown;
    }
  };

  // ------------------------------------------------------------ compare and accept

  const dated = (result: RequestResult): DatedRequest => ({
    requestId: result.id,
    earliestFinish: result.finish,
    status: result.status,
    promisedDate: result.promisedDate,
    late: result.late,
  });

  type Compared =
    | { ok: true; preview: ComparePreview; plans: Map<string, Plan>; snapshot: JiraSnapshot }
    | { ok: false; result: ResultOf<'compareOffers'> };

  const compare = (request: CompareRequest): Compared => {
    // A comparison always reads Jira afresh.
    syncWithJira();
    const rush = findRequest(request.requestId);
    if (!rush) return { ok: false, result: err('NOT_FOUND', "That request isn't on this desk.") };
    if (rush.state !== 'unplaced') {
      return { ok: false, result: err('INVALID_INPUT', 'This request already has a place in the queue.') };
    }
    const placements = request.placements?.length ? request.placements : [...DEFAULT_PLACEMENTS];
    if (placements.length > MAX_OFFERS) {
      return { ok: false, result: err('INVALID_INPUT', `Compare at most ${MAX_OFFERS} offers at a time.`) };
    }
    // A copy: what the caller does to its own list afterwards must not change the preview.
    const whatIf = copy(request.whatIf ?? []);
    if (whatIf.some((edit) => !(WHAT_IF_KINDS as readonly string[]).includes(edit.kind))) {
      return { ok: false, result: err('INVALID_INPUT', "That change can't be tried inside a comparison.") };
    }
    const trial = copy(desk);
    const tried = tryEdits(() => whatIf.forEach((edit) => applyEdit(trial, edit)));
    if (!tried.ok) return { ok: false, result: err('INVALID_INPUT', tried.message) };
    const trialRush = trial.requests.find((candidate) => candidate.id === rush.id) as FakeRequest;
    const input = toInput(trial);
    const alone = toyScheduler.schedule({ ...input, requests: [toQueued(trialRush)] }).results[0];
    if (alone.missing.length > 0) {
      return {
        ok: false,
        result: err('INCOMPLETE', 'This request needs its review steps and sizes before offers can be compared.', {
          missing: alone.missing,
        }),
      };
    }
    const offers = placements.map((placement, index) => ({ id: `offer-${index + 1}`, placement }));
    // One baseline for the screen, the record and the mirror: today's saved desk (CR-3, review L1-1).
    const comparison = toyScheduler.compareOffers(input, toQueued(trialRush), offers, { against: toInput(desk) });
    // With what-if edits, also what the rush alone costs given them.
    const rushCost =
      whatIf.length > 0 ? new Map(toyScheduler.compareOffers(input, toQueued(trialRush), offers).offers.map((offer) => [offer.offerId, offer])) : null;
    const previewId = nextId('preview');
    const computedAt = now();
    const snapshot = jiraView(trackedIds(rush.id));
    const preview: ComparePreview = {
      previewId,
      deskId: SAMPLE.deskId,
      deskRevision: desk.revision,
      jiraFingerprint: fingerprintOf(snapshot),
      observedAt: computedAt,
      effectiveDate: desk.clock.today,
      clock: desk.clock,
      computedAt,
      expiresAt: new Date(Date.parse(computedAt) + 30 * 60_000).toISOString(),
      rushRequestId: rush.id,
      whatIf,
      baseline: comparison.baseline.results.map(dated),
      offers: comparison.offers.map(
        (offer): OfferView => ({
          offerId: offer.offerId,
          placement: offer.placement,
          outcome: offer.outcome,
          position: offer.position,
          aheadOf: offer.position === null ? null : (input.requests[offer.position]?.id ?? null),
          rush: offer.rush ? dated(offer.rush) : null,
          impacts: offer.impacts,
          newlyLate: offer.newlyLate,
          slipped: offer.slipped,
          caveats: offer.caveats,
          rushCostGivenWhatIf: rushCost
            ? { impacts: rushCost.get(offer.offerId)?.impacts ?? [], newlyLate: rushCost.get(offer.offerId)?.newlyLate ?? [] }
            : null,
          ...(offer.fairest === undefined ? {} : { fairest: offer.fairest }),
        }),
      ),
      firstPlaceWithNoNewMissedPromises: comparison.firstPlaceWithNoNewMissedPromises,
      names: namesOf(trial),
      basis: BASIS_NOTE,
    };
    return { ok: true, preview, plans: new Map(comparison.offers.map((offer) => [offer.offerId, offer.plan])), snapshot };
  };

  /** What Jira says now about each of `ids`: `closed`, or open with its promised date. */
  const jiraView = (ids: Iterable<RequestId>): JiraSnapshot => {
    const view: JiraSnapshot = new Map();
    for (const id of ids) {
      const request = findRequest(id);
      if (!request) continue;
      const promised = jiraPromised.has(id) ? jiraPromised.get(id) : request.promisedDate;
      view.set(id, openInJira.has(id) ? (promised ?? '') : 'closed');
    }
    return view;
  };

  /**
   * The requests the plan depends on: those placed in the queue, the rush,
   * and any resolved request Jira has reopened (it comes back to its place).
   * New unplaced tickets are left out on purpose (review L1-6).
   */
  const trackedIds = (rushId: RequestId): Set<RequestId> =>
    new Set([
      ...desk.order,
      rushId,
      ...desk.requests.filter((request) => request.state === 'done' && openInJira.has(request.id)).map((request) => request.id),
    ]);

  const diffSnapshots = (before: JiraSnapshot, after: JiraSnapshot): StaleChange[] => {
    const changes: StaleChange[] = [];
    for (const [request, now] of after) {
      const was = before.get(request);
      if (was === now) continue;
      if (now === 'closed') changes.push({ kind: 'request-left', request });
      else if (was === undefined || was === 'closed') changes.push({ kind: 'request-arrived', request });
      else changes.push({ kind: 'request-changed', request });
    }
    for (const request of before.keys()) if (!after.has(request)) changes.push({ kind: 'request-left', request });
    return changes;
  };

  /** Brings the desk in line with Jira: resolved requests leave, reopened ones come back at the bottom, promised dates update. */
  const syncWithJira = (): void => {
    // The revision moves only when the plan could: a change to a request that has no place yet is not one.
    let planChanged = false;
    for (const request of desk.requests) {
      const placed = request.state === 'open';
      if (request.state !== 'done' && !openInJira.has(request.id)) {
        request.state = 'done';
        planChanged ||= placed;
      } else if (request.state === 'done' && openInJira.has(request.id)) {
        request.state = 'open';
        desk.order.push(request.id);
        planChanged = true;
      }
      if (jiraPromised.has(request.id)) {
        const promised = jiraPromised.get(request.id) ?? null;
        if (promised !== request.promisedDate) {
          Object.assign(request, { promisedDate: promised, promiseSource: promised ? 'jira-due-date' : null });
          planChanged ||= placed;
        }
        jiraPromised.delete(request.id);
      }
    }
    desk.order = desk.order.filter((id) => findRequest(id)?.state === 'open');
    if (planChanged) desk.revision += 1;
  };

  // ------------------------------------------------------------ the record on each Jira request (review L1-7)

  const propertyFor = (decision: DecisionRecord, requestId: RequestId): DecisionProperty => {
    const rush = decision.rush?.requestId === requestId ? decision.rush : null;
    return {
      decisionId: decision.decisionId,
      deskRevision: decision.deskRevision,
      role: rush ? 'rush' : 'moved',
      approvedAt: decision.approvedAt,
      reasonCategory: decision.reasonCategory,
    };
  };

  /** Jira keeps the newer record: a late write from an older decision changes nothing. */
  const writeProperty = (requestId: RequestId, property: DecisionProperty) => {
    const held = properties.get(requestId);
    if (!held || held.deskRevision < property.deskRevision) properties.set(requestId, property);
  };

  const setMirror = (decisionId: string, requestId: RequestId, state: MirrorStatus['property'], problem: string | null) => {
    for (const entry of mirrorStatus.get(decisionId) ?? []) {
      if (entry.requestId === requestId) Object.assign(entry, { property: state, note: state, problem });
    }
  };

  const mirrorDecision = (decision: DecisionRecord) => {
    const recipients = [...new Set([...(decision.rush ? [decision.rush.requestId] : []), ...decision.impacts.map((impact) => impact.requestId)])];
    mirrorStatus.set(
      decision.decisionId,
      recipients.map((requestId) => ({ requestId, property: 'pending', note: 'pending', problem: null })),
    );
    for (const requestId of recipients) {
      if (failing.has(requestId)) {
        setMirror(decision.decisionId, requestId, 'failed', 'Jira refused the write. It will be tried again.');
      } else if (stalled.has(requestId)) {
        pendingWrites.push({ decision, requestId, property: propertyFor(decision, requestId) });
      } else {
        writeProperty(requestId, propertyFor(decision, requestId));
        setMirror(decision.decisionId, requestId, 'done', null);
      }
    }
  };

  /** The record as read: its mirror state merged in from where it is kept now. */
  const withMirror = (decision: DecisionRecord): DecisionRecord => ({ ...decision, mirror: mirrorStatus.get(decision.decisionId) ?? [] });

  const toDecisionImpact = (impact: Impact, names: NameDirectory) => ({
    requestId: impact.request,
    key: names.requests[impact.request]?.key ?? '',
    title: names.requests[impact.request]?.title ?? '',
    finishBefore: impact.finishBefore,
    finishAfter: impact.finishAfter,
    promisedDate: impact.promisedDate,
    lateBefore: impact.lateBefore,
    lateAfter: impact.lateAfter,
    newlyLate: impact.newlyLate,
    workingDaysLater: impact.workingDaysLater,
    firstDivergence: impact.firstDivergence,
  });

  const toSummary = (decision: DecisionRecord): DecisionSummary => ({
    decisionId: decision.decisionId,
    kind: decision.kind,
    rushKey: decision.rush?.key ?? null,
    rushTitle: decision.rush?.title ?? null,
    outcome: decision.chosen?.outcome ?? null,
    approvedByName: decision.approvedBy.displayName,
    approvedAt: decision.approvedAt,
    reasonCategory: decision.reasonCategory,
    movedCount: decision.impacts.length,
    newlyLateCount: decision.impacts.filter((impact) => impact.newlyLate).length,
  });

  const decisionsFor = (requestId: RequestId) =>
    [...decisions]
      .reverse()
      .filter((decision) => decision.rush?.requestId === requestId || decision.impacts.some((impact) => impact.requestId === requestId))
      .map(withMirror);

  // ------------------------------------------------------------ resolvers

  const noDesk = () => err('NOT_CONFIGURED', "This space doesn't have a desk yet. Set one up from Get started.");
  const tooLargeError = () => err('TOO_LARGE', `This desk has more than ${MAX_REQUESTS_PER_DESK} requests, so it can't be planned in one go.`);
  const notVisible = () => err('NOT_VISIBLE');
  /** The customer's pick (wave 2, E): one at a time in the stand-in. */
  let slotPick: { requestId: RequestId; date: IsoDate; state: 'pending' | 'confirmed' | 'declined' } | null = null;

  /** A queue change made without a rush request: refused or recorded by the caller (review L1-2). */
  const deskWithOrder = (order: RequestId[]): FakeDeskData => ({ ...copy(desk), order: [...order] });

  /** Records a lead's reorder that moved dates, and copies it onto each moved request. */
  const recordReorder = (
    impacts: Impact[],
    basedOnRevision: number,
    reason: string,
    reasonCategory: DecisionRecord['reasonCategory'],
  ): DecisionRecord => {
    const names = namesOf(desk);
    const decision: DecisionRecord = {
      decisionId: nextId('decision'),
      kind: 'reorder',
      deskId: SAMPLE.deskId,
      basedOnRevision,
      deskRevision: desk.revision,
      rush: null,
      chosen: null,
      considered: [],
      reason,
      reasonCategory,
      approvedBy: { accountId: VIEWERS[role].accountId, displayName: DISPLAY_NAMES[role] },
      approvedAt: now(),
      effectiveDate: desk.clock.today,
      clock: desk.clock,
      jiraFingerprint: fingerprintOf(jiraView(desk.order)),
      inputEdits: [],
      impacts: impacts.map((impact) => toDecisionImpact(impact, names)),
      mirror: [],
      names,
      basis: BASIS_NOTE,
    };
    decisions.push(decision);
    mirrorDecision(decision);
    return withMirror(decision);
  };
  const sameProject = (projectId: string) => hasDesk && projectId === desk.projectId;
  const sameDesk = (deskId: string) => hasDesk && deskId === SAMPLE.deskId;

  const handlers: { [K in ResolverName]: (request: RequestOf<K>) => ResultOf<K> } = {
    ping: () => ok({ message: 'Honest Queue is installed.' }),

    getStartState: () =>
      ok({
        viewer: VIEWERS[role],
        canCreateSpace: true,
        spaces: [{ projectId: desk.projectId, projectKey: desk.projectKey, name: desk.projectName, deskId: hasDesk ? SAMPLE.deskId : null }],
        sample: seed,
        tour: tourOf(),
      }),

    seedSampleDesk: ({ runId, preset }) => {
      // An unfinished run is resumed, whatever runId the caller sends (review L1-16); a run keeps its desk.
      if (!seed || (seed.done && seed.runId !== runId)) {
        seed = {
          runId,
          // The stand-in always builds its one sample desk; it remembers which was asked for.
          preset: preset ?? 'legal',
          steps: SEED_STEPS.map((name) => ({ name, status: 'todo', created: 0, problem: null })),
          nextStep: SEED_STEPS[0],
          done: false,
          createdCount: 0,
          projectId: null,
          projectKey: null,
          deskId: null,
        };
      }
      const step = seed.steps.find((candidate) => candidate.status !== 'done');
      if (step && seedFailing === step.name) {
        seedFailing = null;
        Object.assign(step, { status: 'failed', problem: 'Jira refused to create this. Try again, or remove what was created.' });
        return ok(seed);
      }
      if (step) {
        step.problem = null;
        const created = { space: 1, team: 11, calendar: 11, requests: 18, steps: 18, rush: 1, desk: 1 }[step.name];
        step.status = 'done';
        step.created = created;
        seed.createdCount += created;
        if (step.name === 'space') Object.assign(seed, { projectId: desk.projectId, projectKey: desk.projectKey });
      }
      seed.nextStep = seed.steps.find((candidate) => candidate.status !== 'done')?.name ?? null;
      if (seed.nextStep === null) {
        seed.done = true;
        seed.deskId = SAMPLE.deskId;
        hasDesk = true;
      }
      return ok(seed);
    },

    removeSampleData: () => {
      const removed = seed?.createdCount ?? 0;
      seed = null;
      hasDesk = false;
      return ok({ done: true, removed, remaining: 0, problems: [] });
    },

    createDesk: ({ projectId, queueJql }) => {
      if (projectId !== desk.projectId) return err('NOT_FOUND', "That service space wasn't found.");
      hasDesk = true;
      if (queueJql) desk.queueJql = queueJql;
      return ok(summary());
    },

    getDesk: ({ projectId }) => (!sameProject(projectId) ? noDesk() : tooLarge ? tooLargeError() : ok(deskView())),

    syncDesk: ({ deskId }) => {
      if (!sameDesk(deskId)) return noDesk();
      if (tooLarge) return tooLargeError();
      syncWithJira();
      return ok(deskView());
    },

    reorderRequests: ({ deskId, expectedRevision, order, reason, reasonCategory }) => {
      if (!sameDesk(deskId)) return noDesk();
      if (expectedRevision !== desk.revision) {
        return err('STALE', 'Someone else changed this desk. Here is how it stands now.', { currentRevision: desk.revision });
      }
      if (order.length !== desk.order.length || new Set(order).size !== order.length || desk.order.some((id) => !order.includes(id))) {
        return err('INVALID_INPUT', 'The new order must list every request in the queue once.');
      }
      const moves = impactsBetween(toInput(desk), toInput(deskWithOrder(order)));
      const why = (reason ?? '').trim();
      if (moves.newlyLate.length > 0 && (!why || !reasonCategory || !REASON_CATEGORIES.includes(reasonCategory))) {
        return err('INVALID_INPUT', 'This order makes someone miss a promised date. Give a reason and a kind of reason.', moves);
      }
      if (why.length > REASON_MAX_LENGTH) return err('INVALID_INPUT', `Give a reason in at most ${REASON_MAX_LENGTH} characters.`);
      const basedOnRevision = desk.revision;
      desk.order = [...order];
      desk.revision += 1;
      const decision = moves.impacts.length > 0 ? recordReorder(moves.impacts, basedOnRevision, why, reasonCategory ?? null) : null;
      return ok({ desk: deskView(), decision });
    },

    placeAtBottom: ({ deskId, requestId }) => {
      if (!sameDesk(deskId)) return noDesk();
      const request = findRequest(requestId);
      if (!request) return err('NOT_FOUND', "That request isn't on this desk.");
      if (request.state !== 'unplaced') return err('INVALID_INPUT', 'This request already has a place in the queue.');
      const after = deskWithOrder([...desk.order, request.id]);
      (after.requests.find((candidate) => candidate.id === request.id) as FakeRequest).state = 'open';
      const moves = impactsBetween(toInput(desk), toInput(after));
      if (moves.impacts.length > 0) {
        return err('INVALID_INPUT', "Placing it at the bottom would change other requests' dates. Compare offers instead.", moves);
      }
      request.state = 'open';
      desk.order.push(request.id);
      desk.revision += 1;
      return ok(deskView());
    },

    getPlanInput: ({ deskId }) => {
      if (!sameDesk(deskId)) return noDesk();
      const input = toInput(desk);
      // No names: the page has them from getDesk already (wave 2, C).
      return ok({
        deskRevision: desk.revision,
        input: { ...input, teams: input.teams.map((team) => ({ ...team, name: '' })), reviewers: input.reviewers.map((reviewer) => ({ ...reviewer, name: '' })) },
      });
    },

    getDayGrid: ({ deskId, from, days }) => {
      if (!sameDesk(deskId)) return noDesk();
      if (tooLarge) return tooLargeError();
      const input = toInput(desk);
      const plan = toyScheduler.schedule(input);
      const wanted = Math.max(1, Math.min(60, days ?? 15));
      const columns: DayColumn[] = [];
      for (let date = from ?? desk.clock.today, working = 0; working < wanted && columns.length < 120; date = addDays(date, 1)) {
        const holiday = desk.holidays.find((candidate) => candidate.date === date);
        const isWorking = desk.policy.workingWeekdays.includes(weekdayOf(date)) && !holiday;
        columns.push({ date, weekday: weekdayOf(date), working: isWorking, holidayName: holiday?.name ?? null });
        if (isWorking) working += 1;
      }
      const rows = desk.teams.flatMap((team) =>
        desk.reviewers
          .filter((reviewer) => reviewer.team === team.id)
          .map((reviewer) => ({
            reviewer: reviewer.id,
            team: team.id,
            cells: columns.map((column): GridCell => {
              if (!column.working) return { kind: 'closed' };
              const away = desk.absences.find(
                (absence) => absence.reviewer === reviewer.id && absence.from <= column.date && column.date <= absence.to,
              );
              if (away) return { kind: 'away', note: away.note };
              const slot = plan.slots.find((candidate) => candidate.reviewer === reviewer.id && candidate.date === column.date);
              return slot ? { kind: 'work', request: slot.request, step: slot.step } : { kind: 'free' };
            }),
          })),
      );
      return ok({ deskRevision: desk.revision, clock: desk.clock, days: columns, rows, names: namesOf(desk) });
    },

    // The stand-in has one desk, the sample's, and its viewer can see it.
    listMyDesks: () => ok(hasDesk ? [{ deskId: SAMPLE.deskId, projectId: desk.projectId, projectKey: desk.projectKey, isSample: true }] : []),

    getDashboard: ({ deskId }) => {
      if (!sameDesk(deskId)) return noDesk();
      if (tooLarge) return tooLargeError();
      const grid = handlers.getDayGrid({ deskId, from: desk.clock.today, days: DASHBOARD_GRID_DAYS });
      if (!grid.ok) return grid;
      const view = deskView();
      // The stand-in desk is the sample desk: its record is the sample history.
      return ok(
        dashboardOf({
          deskId,
          deskRevision: desk.revision,
          clock: desk.clock,
          isSample: true,
          today: desk.clock.today,
          entries: samplePromiseHistory(desk.clock.today),
          grid: grid.data,
          rows: { requests: view.requests, unplaced: view.unplaced },
          names: view.names,
        }),
      );
    },

    explainDate: ({ requestId, preview }) => {
      if (!hasDesk) return noDesk();
      if (hidden.has(requestId)) return notVisible();
      let plan = toyScheduler.schedule(toInput(desk));
      let names = namesOf(desk);
      if (preview) {
        const stored = previews.get(preview.previewId);
        const again = stored ? compare(stored.request) : null;
        const offerPlan = again?.ok ? again.plans.get(preview.offerId) : undefined;
        if (!again?.ok || !offerPlan) return err('NOT_FOUND', "That comparison isn't available any more. Compare again.");
        plan = offerPlan;
        names = again.preview.names;
      }
      const explanation = toyScheduler.explain(plan, requestId);
      if (!explanation) return err('NOT_FOUND', "That request isn't in this plan.");
      return ok({ explanation, names, clock: desk.clock, deskRevision: desk.revision, basis: BASIS_NOTE });
    },

    getDeskSettings: ({ deskId }) =>
      sameDesk(deskId)
        ? ok({
            desk: summary(),
            viewer: VIEWERS[role],
            teams: desk.teams.map((team) => ({ ...team, reviewers: desk.reviewers.filter((reviewer) => reviewer.team === team.id) })),
            absences: desk.absences,
            holidays: desk.holidays,
            leads: desk.leads,
            timeZone: desk.clock.timeZone ?? 'UTC',
          })
        : noDesk(),

    editDesk: ({ deskId, edits, expectedRevision }) => {
      if (!sameDesk(deskId)) return noDesk();
      if (expectedRevision !== undefined && expectedRevision !== desk.revision) {
        return err('STALE', 'Someone else changed this desk. Here is how it stands now.', { currentRevision: desk.revision });
      }
      const trial = copy(desk);
      const tried = tryEdits(() => edits.map((edit) => applyEdit(trial, edit)));
      if (!tried.ok) return err('INVALID_INPUT', tried.message);
      trial.revision += 1;
      desk = trial;
      return ok({ revision: desk.revision, createdIds: tried.value });
    },

    searchUsers: ({ query }) =>
      ok(
        (Object.keys(VIEWERS) as FakeRole[])
          .filter((candidate) => candidate !== 'requester')
          .map((candidate) => ({ accountId: VIEWERS[candidate].accountId, displayName: DISPLAY_NAMES[candidate], avatarUrl: null }))
          .filter((user) => user.displayName.toLowerCase().includes(query.trim().toLowerCase())),
      ),

    getRequestPanel: ({ requestId }) => {
      if (!hasDesk) return noDesk();
      if (hidden.has(requestId)) return notVisible();
      const request = findRequest(requestId);
      const view = deskView();
      const row = [...view.requests, ...view.unplaced].find((candidate) => candidate.requestId === requestId) ?? null;
      return ok({
        viewer: VIEWERS[role],
        desk: view.desk,
        membership: !request ? 'outside' : request.state === 'open' ? 'placed' : request.state,
        request: request ? (row ?? toRow(request, undefined)) : null,
        proposal: proposals.find((proposal) => proposal.request === requestId && proposal.status === 'pending') ?? null,
        decisions: decisionsFor(requestId),
        names: view.names,
        agent: { key: ROVO_AGENT_KEY, name: ROVO_AGENT_NAME },
      });
    },

    proposeSteps: ({ requestId, source }) => {
      if (!hasDesk) return noDesk();
      if (hidden.has(requestId)) return notVisible();
      const request = findRequest(requestId);
      if (!request) return err('NOT_FOUND', "That request isn't on this desk.");
      if (source === 'ai') return err('NOT_CONFIGURED', "Suggesting steps with AI isn't switched on for this app.");
      // A tiny reader for "Team N day(s)" and "Team … (N days)" / "(Nd)", enough for the sample texts.
      const steps: ProposedStep[] = [];
      for (const team of desk.teams) {
        const match = new RegExp(`${team.name}\\b[^.,;]*?(\\d+)\\s*d(?:ays?)?\\b`, 'i').exec(request.description);
        if (!match) continue;
        steps.push({
          teamName: team.name,
          team: team.id,
          days: Number(match[1]),
          reviewerName: null,
          reviewer: null,
          citations: [{ source: { kind: 'description' }, start: match.index, end: match.index + match[0].length, text: match[0] }],
        });
      }
      steps.sort((a, b) => a.citations[0].start - b.citations[0].start);
      const proposal: Proposal = {
        id: nextId('proposal'),
        request: requestId,
        source,
        status: 'pending',
        steps,
        confidence: steps.length > 0 ? 0.9 : 0,
        unread: [],
        createdBy: VIEWERS[role].accountId,
        createdAt: now(),
        decidedBy: null,
        decidedAt: null,
      };
      proposals.push(proposal);
      return ok(proposal);
    },

    confirmProposal: ({ proposalId, steps }) => {
      if (!hasDesk) return noDesk();
      const proposal = proposals.find((candidate) => candidate.id === proposalId);
      const request = proposal && findRequest(proposal.request);
      if (!proposal || !request) return err('NOT_FOUND', "That proposal wasn't found.");
      if (proposal.status !== 'pending') return err('INVALID_INPUT', 'That proposal has already been decided.');
      const confirmed = steps ?? proposal.steps.map((step) => ({ team: step.team, days: step.days, reviewer: step.reviewer }));
      // The same checks as any other edit, on a copy, so a refused confirm changes nothing.
      const trial = copy(desk);
      const checked = tryEdits(() => applyEdit(trial, { kind: 'set-steps', request: request.id, steps: confirmed }));
      if (!checked.ok) return err('INVALID_INPUT', checked.message);
      const confirmedRequest = trial.requests.find((candidate) => candidate.id === request.id) as FakeRequest;
      confirmedRequest.steps.forEach((step, index) => {
        step.source = steps ? 'manual' : proposal.source;
        step.citations = steps ? [] : (proposal.steps[index]?.citations ?? []);
      });
      trial.revision += 1;
      desk = trial;
      Object.assign(proposal, { status: 'confirmed', decidedBy: VIEWERS[role].accountId, decidedAt: now() });
      return ok({ proposal, revision: desk.revision });
    },

    rejectProposal: ({ proposalId }) => {
      if (!hasDesk) return noDesk();
      const proposal = proposals.find((candidate) => candidate.id === proposalId);
      if (!proposal) return err('NOT_FOUND', "That proposal wasn't found.");
      if (proposal.status !== 'pending') return err('INVALID_INPUT', 'That proposal has already been decided.');
      Object.assign(proposal, { status: 'rejected', decidedBy: VIEWERS[role].accountId, decidedAt: now() });
      return ok(proposal);
    },

    compareOffers: (request) => {
      if (!hasDesk) return noDesk();
      if (tooLarge) return tooLargeError();
      if (hidden.has(request.requestId)) return notVisible();
      const compared = compare(request);
      if (!compared.ok) return compared.result;
      previews.set(compared.preview.previewId, { preview: compared.preview, request: copy(request), snapshot: compared.snapshot });
      return ok(compared.preview);
    },

    acceptOffer: ({ previewId, offerId, position, reason, reasonCategory, retryId }) => {
      if (!hasDesk) return noDesk();
      // A request with a field missing or of the wrong kind is refused before anything else, replay included.
      const wellFormed =
        [previewId, offerId, retryId, reason].every((value) => typeof value === 'string' && value !== '') &&
        (position === null || (Number.isInteger(position) && position >= 0));
      if (!wellFormed) return err('INVALID_INPUT', 'That accept request is missing something. Compare again, then accept.');
      // A retry ID stands for one choice, kept per desk (review L1-4).
      const retryKey = `${SAMPLE.deskId}|${retryId}`;
      const hash = JSON.stringify([previewId, offerId, position, reason, reasonCategory, VIEWERS[role].accountId]);
      const earlier = accepted.get(retryKey);
      if (earlier) {
        if (earlier.hash !== hash) return err('INVALID_INPUT', 'That retry ID was already used for a different choice. Press Accept again.');
        return ok({ ...earlier.data, decision: withMirror(earlier.data.decision), replayed: true });
      }
      // A preview with what-if edits is a simulation only, as on the real service (Astra final review, A1).
      if ((previews.get(previewId)?.preview.whatIf.length ?? 0) > 0) return err('INVALID_INPUT', SIMULATION_WORDS);
      if (!reason.trim() || reason.length > REASON_MAX_LENGTH) {
        return err('INVALID_INPUT', `Give a reason, in at most ${REASON_MAX_LENGTH} characters.`);
      }
      if (!REASON_CATEGORIES.includes(reasonCategory)) return err('INVALID_INPUT', 'Choose a kind of reason.');
      const stored = previews.get(previewId);
      const chosen = stored?.preview.offers.find((offer) => offer.offerId === offerId);
      if (!stored || !chosen) return err('NOT_FOUND', "That comparison isn't available any more. Compare again.");
      if (chosen.position !== position) return err('INVALID_INPUT', "That isn't the place this offer puts the request.");
      if (chosen.outcome === 'not-possible') return err('INVALID_INPUT', "This offer isn't possible, so it can't be accepted.");
      const { preview } = stored;
      const rush = findRequest(preview.rushRequestId) as FakeRequest;

      // Read "Jira" again, exactly as the real accept does, and compare with what the preview saw (review L1-6).
      const changes: StaleChange[] = [];
      if (desk.revision !== preview.deskRevision) {
        changes.push({ kind: 'desk-changed', fromRevision: preview.deskRevision, toRevision: desk.revision });
      }
      const fresh = jiraView(new Set([...trackedIds(rush.id), ...stored.snapshot.keys()]));
      if (fingerprintOf(fresh) !== preview.jiraFingerprint) changes.push(...diffSnapshots(stored.snapshot, fresh));
      if (desk.clock.today !== preview.effectiveDate) changes.push({ kind: 'date-moved', from: preview.effectiveDate, to: desk.clock.today });
      if (Date.parse(now()) > Date.parse(preview.expiresAt)) changes.push({ kind: 'preview-expired' });
      syncWithJira();

      // Too late for this rush request at all (review L1-5).
      const decidedSince = decisions.find(
        (decision) => decision.kind === 'accept' && decision.rush?.requestId === rush.id && decision.basedOnRevision >= preview.deskRevision,
      );
      if (decidedSince) {
        const details: AcceptStaleDetails = { kind: 'already-decided', decision: withMirror(decidedSince) };
        return err('STALE', 'Another lead decided on this request first. Here is their decision.', details);
      }
      if (rush.state !== 'unplaced') {
        const details: AcceptStaleDetails = { kind: 'unavailable', changes };
        return err('STALE', 'This request is no longer waiting for a place, so there is nothing to accept.', details);
      }
      if (changes.length > 0) {
        const again = compare(stored.request);
        if (!again.ok) return again.result as ResultOf<'acceptOffer'>;
        previews.set(again.preview.previewId, { preview: again.preview, request: copy(stored.request), snapshot: again.snapshot });
        const details: AcceptStaleDetails = {
          kind: 'changed',
          changes,
          comparison: again.preview,
          chosenOfferId:
            again.preview.offers.find((offer) => JSON.stringify(offer.placement) === JSON.stringify(chosen.placement))?.offerId ?? null,
        };
        return err('STALE', 'This changed since you looked. Here is the trade-off as it stands now.', details);
      }

      // One write: the rush's place and the record together, built on a copy and swapped in at once.
      // Only a preview on the recorded inputs gets here, so no input change is saved with it.
      const basedOnRevision = desk.revision;
      const next = copy(desk);
      if (chosen.position !== null) {
        (next.requests.find((candidate) => candidate.id === rush.id) as FakeRequest).state = 'open';
        next.order.splice(chosen.position, 0, rush.id);
      }
      next.revision += 1;
      desk = next;
      const decision: DecisionRecord = {
        decisionId: nextId('decision'),
        kind: 'accept',
        deskId: SAMPLE.deskId,
        basedOnRevision,
        deskRevision: desk.revision,
        rush: {
          requestId: rush.id,
          key: rush.key,
          title: rush.title,
          promisedDate: rush.promisedDate,
          earliestFinish: chosen.rush?.earliestFinish ?? null,
          late: chosen.rush?.late ?? null,
          ...(chosen.rush ? { status: chosen.rush.status } : {}),
        },
        chosen: { placement: chosen.placement, outcome: chosen.outcome, position: chosen.position },
        considered: preview.offers.map((offer) => ({
          placement: offer.placement,
          outcome: offer.outcome,
          position: offer.position,
          rushFinish: offer.rush?.earliestFinish ?? null,
          ...(offer.rush && offer.rush.earliestFinish !== null ? { rushStatus: offer.rush.status } : {}),
          movedCount: offer.impacts.length,
          newlyLateCount: offer.newlyLate.length,
          chosen: offer.offerId === offerId,
        })),
        reason: reason.trim(),
        reasonCategory,
        approvedBy: { accountId: VIEWERS[role].accountId, displayName: DISPLAY_NAMES[role] },
        approvedAt: now(),
        effectiveDate: preview.effectiveDate,
        clock: preview.clock,
        jiraFingerprint: preview.jiraFingerprint,
        inputEdits: [],
        // Measured against today's saved desk, the same list the lead saw (review L1-1).
        impacts: chosen.impacts.map((impact) => toDecisionImpact(impact, preview.names)),
        mirror: [],
        names: preview.names,
        basis: BASIS_NOTE,
      };
      decisions.push(decision);
      mirrorDecision(decision);
      const data: AcceptData = { decision: withMirror(decision), deskRevision: desk.revision, replayed: false };
      accepted.set(retryKey, { hash, data });
      return ok(data);
    },

    getDecision: ({ decisionId }) => {
      if (!hasDesk) return noDesk();
      const decision = decisions.find((candidate) => candidate.decisionId === decisionId);
      return decision ? ok(withMirror(decision)) : err('NOT_FOUND', "That decision wasn't found.");
    },

    listDecisions: ({ deskId, requestId }) => {
      if (!sameDesk(deskId)) return noDesk();
      return ok((requestId ? decisionsFor(requestId) : [...decisions].reverse()).map(toSummary));
    },

    getCustomerMessage: ({ requestId, decisionId }) => {
      if (!hasDesk) return noDesk();
      const found = messageView(decisionId, requestId);
      return found.ok ? ok(found.view) : found.error;
    },

    saveCustomerMessage: ({ requestId, decisionId, text }) => {
      if (!hasDesk) return noDesk();
      if (typeof text !== 'string') return err('INVALID_INPUT', 'Write the message first.');
      return saveMessage(decisionId, requestId, text, 'lead');
    },

    sendCustomerMessage: ({ requestId, decisionId, text }) => {
      if (!hasDesk) return noDesk();
      const found = messageView(decisionId, requestId);
      if (!found.ok) return found.error;
      const { view, guard } = found;
      // Sent once: a repeat gets the first send back.
      if (view.send.state === 'sent') return ok(view);
      if (!view.current) return err('STALE', 'A newer decision has moved this request since.', { kind: 'message-stale' as const, view });
      if (typeof text !== 'string') return err('INVALID_INPUT', 'Write the message first.');
      const problems = draftProblems(text, view.facts, guard);
      if (problems.length > 0) return err('INVALID_INPUT', problems[0], { kind: 'message-problems' as const, problems });
      const at = now();
      counter += 1;
      const reference = `HQ-${decisionId.replace(/[^0-9A-Za-z]/g, '').slice(-8).toUpperCase().padStart(8, '0')}`;
      messages.set(`${decisionId}|${requestId}`, {
        text,
        source: messages.get(`${decisionId}|${requestId}`)?.source ?? 'lead',
        savedAt: at,
        sent: { at, byName: DISPLAY_NAMES[role], text: `${text.trimEnd()}\n\nReference: ${reference}` },
      });
      const sent = messageView(decisionId, requestId);
      return sent.ok ? ok(sent.view) : sent.error;
    },

    getPortalPromise: ({ requestKey }) => {
      const request = findByKey(requestKey);
      // The stand-in requester raised the Globex request and nothing else.
      if (!request || request.key !== SAMPLE.globexKey || hidden.has(request.id)) return notVisible();
      if (!request.promisedDate) return ok({ state: 'none' });
      // The date as the plan stands now, not as it stood when a decision was made (review L1-8).
      const now_ = toyScheduler.schedule(toInput(desk)).results.find((result) => result.id === request.id);
      const expectedFinish = now_ && (now_.status === 'firm' || now_.status === 'uncertain') ? now_.finish : null;
      // "Moved" means its finish date changed in that decision; a date that only became less certain did not move.
      const decision = decisionsFor(request.id).find(
        (candidate) =>
          candidate.rush?.requestId !== request.id &&
          candidate.impacts.some((impact) => impact.requestId === request.id && impact.finishBefore !== impact.finishAfter),
      );
      const promise: PortalPromise = {
        state: 'promised',
        promisedDate: request.promisedDate,
        expectedFinish,
        expected: expectedFinish === null ? 'no-date' : expectedFinish > request.promisedDate ? 'late' : 'on-time',
        moved: decision ? { on: decision.effectiveDate, reasonCategory: decision.reasonCategory } : null,
      };
      return ok(promise);
    },

    // Pick a date (wave 2, E): the stand-in requester may pick for the Globex request only.
    getSlotOffers: ({ requestKey }) => {
      const request = findByKey(requestKey);
      if (!request || request.key !== SAMPLE.globexKey || hidden.has(request.id)) return notVisible();
      if (slotPick !== null) return ok({ state: 'picked', date: slotPick.date, status: slotPick.state === 'confirmed' ? 'confirmed' : 'pending' } satisfies SlotOffers);
      return ok({ state: 'offers', offers: SLOT_STAND_IN_OFFERS.map((offer) => ({ ...offer })), expiresAt: '2027-01-04T09:15:00.000Z' } satisfies SlotOffers);
    },
    pickSlot: ({ requestKey, token }) => {
      const request = findByKey(requestKey);
      if (!request || request.key !== SAMPLE.globexKey || hidden.has(request.id)) return notVisible();
      const offer = SLOT_STAND_IN_OFFERS.find((candidate) => candidate.token === token);
      if (!offer || slotPick !== null) return err('STALE', SLOT_WORDS.stale, { state: 'none', reason: 'none-safe' } as SlotOffers);
      slotPick = { requestId: request.id, date: offer.date, state: 'pending' };
      return ok({ state: 'pending', date: offer.date } satisfies SlotPicked);
    },
    getSlotPick: ({ requestId }) => {
      if (hidden.has(requestId)) return notVisible();
      if (slotPick === null || slotPick.requestId !== requestId) return ok({ state: 'none' } satisfies SlotPickView);
      return ok({ state: slotPick.state, date: slotPick.date, pickedAt: '2027-01-04T09:05:00.000Z', stillSafe: slotPick.state === 'pending' ? true : null, moves: slotPick.state === 'pending' ? false : null, deskRevision: 1, pickId: STAND_IN_PICK_ID } satisfies SlotPickView);
    },
    decideSlotPick: ({ requestId, decision, pickId }) => {
      if (hidden.has(requestId)) return notVisible();
      if (typeof pickId !== 'string' || pickId === '') return err('INVALID_INPUT', 'Look at the date again, then confirm or decline it.');
      if (slotPick === null || slotPick.requestId !== requestId || slotPick.state !== 'pending') return err('NOT_FOUND', 'There is no date waiting for you to confirm.');
      slotPick = { ...slotPick, state: decision === 'confirm' ? 'confirmed' : 'declined' };
      if (decision === 'decline') {
        const view: SlotPickView = { state: 'declined', date: slotPick.date, pickedAt: '2027-01-04T09:05:00.000Z', stillSafe: null, moves: null, deskRevision: 1, pickId: STAND_IN_PICK_ID };
        slotPick = null;
        return ok(view);
      }
      return ok({ state: 'confirmed', date: slotPick.date, pickedAt: '2027-01-04T09:05:00.000Z', stillSafe: null, moves: null, deskRevision: 1, pickId: STAND_IN_PICK_ID } satisfies SlotPickView);
    },
  };

  // ------------------------------------------------------------ the customer message (wave 2, B)

  /** The draft for one moved request and one decision, or why there is none. The facts are only that customer's. */
  const messageView = (decisionId: string, requestId: RequestId): { ok: true; view: CustomerMessageView; guard: DraftGuard } | { ok: false; error: Err<AppError<'NOT_FOUND' | 'NOT_VISIBLE', never>> } => {
    const decision = decisions.find((candidate) => candidate.decisionId === decisionId);
    if (!decision) return { ok: false, error: err('NOT_FOUND', "That decision wasn't found.") };
    if (hidden.has(requestId)) return { ok: false, error: notVisible() };
    const facts = customerFactsOf(decision, requestId, decision.approvedAt.slice(0, 10));
    if (facts === null) return { ok: false, error: err('NOT_FOUND', "That decision didn't move this request, so there is no message to send.") };
    const others = desk.requests.filter((request) => request.id !== requestId);
    const guard: DraftGuard = {
      otherKeys: others.map((request) => request.key),
      otherTitles: others.map((request) => request.title),
      reviewerNames: desk.reviewers.map((reviewer) => reviewer.displayName),
      leadReason: decision.reason,
    };
    const stored = messages.get(`${decisionId}|${requestId}`);
    const template = templateDraft(facts);
    const text = stored?.text ?? template;
    const view: CustomerMessageView = {
      requestId,
      decisionId,
      facts,
      draft: { text, source: stored?.source ?? 'template', savedAt: stored?.savedAt ?? null },
      problems: draftProblems(text, facts, guard),
      send: stored?.sent
        ? { state: 'sent', sentAt: stored.sent.at, sentByName: stored.sent.byName, sentText: stored.sent.text, problem: null }
        : { state: 'not-sent', sentAt: null, sentByName: null, sentText: null, problem: null },
      current: decisionsFor(requestId)[0]?.decisionId === decisionId,
      rovoPrompt: rovoPromptFor(facts, decisionId),
      template,
      replacedLeadDraft: stored?.source === 'rovo' ? (keptLead.get(`${decisionId}|${requestId}`) ?? null) : null,
    };
    return { ok: true, view, guard };
  };

  const saveMessage = (decisionId: string, requestId: RequestId, text: string, source: DraftSource) => {
    const found = messageView(decisionId, requestId);
    if (!found.ok) return found.error;
    const { view } = found;
    if (!view.current || view.send.state === 'sent') {
      return err('STALE', view.current ? 'This message was already sent.' : 'A newer decision has moved this request since.', { kind: 'message-stale' as const, view });
    }
    if (text.length > 2000) return err('INVALID_INPUT', 'The message is longer than 2,000 characters.');
    const before = messages.get(`${decisionId}|${requestId}`);
    if (before && before.source === 'lead' && source === 'rovo' && before.text !== text) keptLead.set(`${decisionId}|${requestId}`, { text: before.text, savedAt: before.savedAt });
    messages.set(`${decisionId}|${requestId}`, { text, source, savedAt: now(), sent: null });
    counter += 1;
    const saved = messageView(decisionId, requestId);
    return saved.ok ? ok(saved.view) : saved.error;
  };

  /** The first-run checklist's state, from what really happened on the stand-in (design pass). */
  const tourOf = (): SampleTour | null => {
    if (!seed?.done) return null;
    const rush = findByKey(SAMPLE.rushKey);
    const decided = [...decisions].reverse().find((decision) => decision.rush?.requestId === rush?.id);
    const notes = decided === undefined ? [] : [...messages.entries()].filter(([key]) => key.startsWith(`${decided.decisionId}|`)).map(([, value]) => value);
    return {
      projectKey: desk.projectKey,
      rushKey: SAMPLE.rushKey,
      rushTitle: rush?.title ?? null,
      movedKey: decided?.impacts[0]?.key ?? null,
      compared: [...previews.values()].some((stored) => stored.preview.rushRequestId === rush?.id),
      accepted: decided === undefined ? 'no' : choseFairestResult(decided) ? 'fairest' : 'other',
      message: notes.some((note) => note.sent !== null) ? 'sent' : notes.length > 0 ? 'drafted' : 'none',
    };
  };

  const denied = (access: Access) => {
    const allowed: Record<Access, FakeRole[]> = {
      anyone: ['admin', 'lead', 'agent', 'outsider', 'requester'],
      admin: ['admin'],
      viewer: ['admin', 'lead', 'agent'],
      lead: ['admin', 'lead'],
      requester: ['requester'],
    };
    if (allowed[access].includes(role)) return null;
    if (access === 'admin') return err('NO_PERMISSION', 'Ask a Jira admin to set this up.');
    if (access === 'lead' && role === 'agent') return err('NO_PERMISSION', 'Only a desk lead can do this.');
    if (access === 'requester') return err('NOT_VISIBLE');
    return err('NO_PERMISSION', 'You need to be an agent in this space.');
  };

  const invoke = async <K extends ResolverName>(name: K, ...payload: unknown[]): Promise<ResultOf<K>> => {
    const code = forced.get(name);
    if (code) {
      forced.delete(name);
      return err(code, ERROR_MEANINGS[code]) as ResultOf<K>;
    }
    if (settingUp && name !== 'ping') return err('SETTING_UP', undefined, { retryAfterSeconds: 30 }) as ResultOf<K>;
    const refusal = denied(RESOLVERS[name]);
    if (refusal) return refusal as ResultOf<K>;
    // Copied on the way out, as a real reply is when it crosses the bridge. A handler
    // that throws is a bug: the caller gets FAILED, never a half-done state (review L1-12).
    try {
      return copy((handlers[name] as (request: RequestOf<K>) => ResultOf<K>)(payload[0] as RequestOf<K>));
    } catch {
      return err('FAILED') as ResultOf<K>;
    }
  };

  // ------------------------------------------------------------ tools

  const toolError = (code: ErrorCode, message: string = ERROR_MEANINGS[code]): ToolError => ({ error: { code, message } });
  const meta = (text: string): ToolMeta => ({ summary: text, deskRevision: desk.revision, clock: desk.clock, basis: BASIS_NOTE });

  const toolLine = (row: DeskRequestRow): ToolRequestLine => ({
    key: row.key,
    title: row.title,
    earliestFinish: row.earliestFinish,
    promisedDate: row.promisedDate,
    late: row.late,
    status: row.status,
    note:
      row.status === 'none'
        ? `No date yet: ${row.missing.map(describeMissing).join('; ')}.`
        : row.status === 'uncertain'
          ? 'This date could change: a request with missing inputs shares its reviewers.'
          : null,
  });

  const toolMove = (
    impact: { finishBefore: IsoDate | null; finishAfter: IsoDate | null; promisedDate: IsoDate | null; newlyLate: boolean; workingDaysLater: number; firstDivergence: Impact['firstDivergence']; statusAfter?: Impact['statusAfter'] },
    key: string,
    title: string,
    names: NameDirectory,
  ): ToolMove => ({
    key,
    title,
    finishBefore: impact.finishBefore,
    finishAfter: impact.finishAfter,
    promisedDate: impact.promisedDate,
    newlyLate: impact.newlyLate,
    workingDaysLater: impact.workingDaysLater,
    dateSure: impact.statusAfter === undefined ? null : impact.statusAfter === 'firm',
    why: impact.firstDivergence ? describeDivergence(impact.firstDivergence, names) : null,
  });

  const tools: { [K in ActionKey]: (payload: ActionPayloads[K]) => ActionReply<K> } = {
    'compare-offers': ({ requestKey, offers }) => {
      const rush = findByKey(requestKey);
      if (!rush) return toolError('NOT_FOUND', `There is no request ${requestKey} on a desk.`);
      const parsed = parseOfferList(offers);
      if (!parsed.ok) return toolError('INVALID_INPUT', parsed.problem);
      const placements: Placement[] = [];
      for (const placement of parsed.value) {
        if (placement.kind !== 'before' && placement.kind !== 'after') {
          placements.push(placement);
          continue;
        }
        const target = findByKey(placement.requestKey);
        if (!target) return toolError('NOT_FOUND', `There is no request ${placement.requestKey} on this desk.`);
        placements.push({ kind: placement.kind, request: target.id });
      }
      const compared = compare({ requestId: rush.id, placements });
      if (!compared.ok) {
        const failure = compared.result;
        return failure.ok ? toolError('FAILED') : toolError(failure.error.code, failure.error.message);
      }
      const { preview } = compared;
      const rushLine = toolLine(toRow(rush, undefined));
      const toolOffers = preview.offers.map((offer) => ({
        offer: describePlacement(offer.placement, preview.names),
        outcome: offer.outcome,
        place: offer.position === null ? null : offer.position + 1,
        rushFinish: offer.rush?.earliestFinish ?? null,
        rushLate: offer.rush?.late ?? null,
        moved: offer.impacts.map((impact) =>
          toolMove(impact, preview.names.requests[impact.request].key, preview.names.requests[impact.request].title, preview.names),
        ),
        newlyLateKeys: offer.newlyLate.map((id) => preview.names.requests[id].key),
      }));
      const top = toolOffers[0];
      return {
        rush: rushLine,
        offers: toolOffers,
        ...meta(
          `${top.offer}: ${rush.key} finishes ${top.rushFinish ?? 'with no date'}, and ${top.newlyLateKeys.length} other request(s) would miss their promised date${top.newlyLateKeys.length ? ` (${top.newlyLateKeys.join(', ')})` : ''}.`,
        ),
      };
    },

    'explain-date': ({ requestKey }) => {
      const request = findByKey(requestKey);
      if (!request) return toolError('NOT_FOUND', `There is no request ${requestKey} on a desk.`);
      const view = deskView();
      const row = [...view.requests, ...view.unplaced].find((candidate) => candidate.requestId === request.id);
      const explanation = toyScheduler.explain(toyScheduler.schedule(toInput(desk)), request.id);
      if (!row || !explanation) {
        return toolError('INCOMPLETE', `${request.key} has no place in the queue yet, so it has no date.`);
      }
      const names = view.names;
      return {
        request: toolLine(row),
        steps: explanation.steps.map((step) => ({
          team: step.team ? names.teams[step.team] : 'No team yet',
          days: step.days,
          canBeDoneBy: step.eligible.map((id) => names.reviewers[id]),
          only: step.limitedTo === 'named' && step.eligible[0] ? names.reviewers[step.eligible[0]] : null,
          start: step.start,
          finish: step.finish,
          timeline: step.timeline.map((day) => ({ date: day.date, worked: day.state.kind === 'work', what: describeDay(day.state, names) })),
        })),
        ...meta(
          row.earliestFinish
            ? `${row.key} finishes ${row.earliestFinish}${row.late ? `, after its promised date ${row.promisedDate}` : ''}.`
            : `${row.key} has no date yet.`,
        ),
      };
    },

    'get-decision': ({ requestKey }) => {
      const request = findByKey(requestKey);
      if (!request) return toolError('NOT_FOUND', `There is no request ${requestKey} on a desk.`);
      const found = decisionsFor(request.id);
      return {
        requestKey: request.key,
        decisions: found.map((decision) => ({
          decisionId: decision.decisionId,
          rushKey: decision.rush?.key ?? null,
          rushTitle: decision.rush?.title ?? null,
          chosen: decision.chosen ? describePlacement(decision.chosen.placement, decision.names) : 'Reordered the queue',
          approvedBy: decision.approvedBy.displayName,
          approvedAt: decision.approvedAt,
          reason: decision.reason,
          reasonCategory: decision.reasonCategory,
          moved: decision.impacts.map((impact) => toolMove(impact, impact.key, impact.title, decision.names)),
        })),
        ...meta(
          found.length === 0
            ? `No approved decision involves ${request.key}.`
            : `${found.length} approved decision(s) involve ${request.key}. The latest was approved by ${found[0].approvedBy.displayName}.`,
        ),
      };
    },

    'list-desk': ({ spaceKey }) => {
      if (!hasDesk || spaceKey.trim().toUpperCase() !== desk.projectKey) {
        return toolError('NOT_CONFIGURED', `There is no desk for the space ${spaceKey}.`);
      }
      const view = deskView();
      const late = view.requests.filter((row) => row.late).length;
      return {
        spaceKey: desk.projectKey,
        queue: view.requests.map(toolLine),
        unplaced: view.unplaced.map(toolLine),
        ...meta(`${view.requests.length} requests in the queue, ${late} late, ${view.unplaced.length} waiting for a place.`),
      };
    },

    'promise-stats': ({ spaceKey }) => {
      if (!hasDesk || spaceKey.trim().toUpperCase() !== desk.projectKey) {
        return toolError('NOT_CONFIGURED', `There is no desk for the space ${spaceKey}.`);
      }
      const answer = handlers.getDashboard({ deskId: SAMPLE.deskId });
      if (!answer.ok) return toolError(answer.error.code, answer.error.message);
      const board = answer.data;
      const record =
        board.record.state === 'ready'
          ? { state: 'ready' as const, percentKept: board.record.percent, kept: board.record.kept, missed: board.record.missed, since: board.record.since }
          : { state: 'not-enough-history' as const, resolved: board.record.resolved, needed: board.record.needed };
      return {
        spaceKey: desk.projectKey,
        record,
        sampleHistory: board.isSample,
        trend: board.trend.map((week) => ({ weekOf: week.weekOf, resolved: week.resolved, kept: week.kept, percentKept: week.percent })),
        atRisk: board.atRisk.map((risk) => ({ key: risk.key, title: risk.title, reason: RISK_LABELS[risk.reason], promisedDate: risk.promisedDate, earliestFinish: risk.earliestFinish, note: risk.words })),
        busiest: null,
        load: board.load.rows.map((row) => ({
          reviewer: board.names.reviewers[row.reviewer] ?? 'Someone',
          weeks: row.cells.map((cell, index) => ({ from: board.load.weeks[index].from, label: board.load.weeks[index].label, booked: cell.booked, available: cell.available })),
        })),
        ...meta(`The sample desk's promise record: ${record.state === 'ready' ? `${record.percentKept}% kept` : 'not enough history yet'}; ${board.atRisk.length} at risk.`),
      };
    },

    'save-customer-draft': ({ requestKey, decisionId, message }) => {
      const request = findByKey(requestKey);
      if (!request) return toolError('NOT_FOUND', `There is no request ${requestKey} on a desk.`);
      if (typeof decisionId !== 'string' || typeof message !== 'string') return toolError('INVALID_INPUT', 'Give the request key, the decision ID and the message.');
      const saved = saveMessage(decisionId, request.id, message, 'rovo');
      if (!saved.ok) return toolError(saved.error.code, saved.error.message);
      return {
        requestKey: request.key,
        decisionId,
        saved: true,
        problems: saved.data.problems,
        next: CUSTOMER_DRAFT_NEXT_STEP,
        ...meta(`Saved a draft message for the customer of ${request.key}. ${CUSTOMER_DRAFT_NEXT_STEP}`),
      };
    },

    'propose-steps': ({ requestKey, steps }) => {
      const request = findByKey(requestKey);
      if (!request) return toolError('NOT_FOUND', `There is no request ${requestKey} on a desk.`);
      const parsed = parseProposedSteps(steps);
      if (!parsed.ok) return toolError('INVALID_INPUT', parsed.problem);
      // Every quote must really be in the text it names: a proposal never carries invented evidence (review L1-10).
      const citations: TextSpan[] = [];
      for (const [index, step] of parsed.value.entries()) {
        const comment = step.commentId === null ? null : request.comments.find((candidate) => candidate.id === step.commentId);
        if (step.commentId !== null && !comment) {
          return toolError('INVALID_INPUT', `Step ${index + 1} names comment ${step.commentId}, which isn't on ${request.key}.`);
        }
        const text = comment ? comment.body : request.description;
        const start = text.indexOf(step.quote);
        if (start === -1) {
          return toolError(
            'INVALID_INPUT',
            `Step ${index + 1}'s quote isn't in ${comment ? `comment ${step.commentId}` : `the description of ${request.key}`}. Quote its exact words.`,
          );
        }
        citations.push({
          source: comment ? ({ kind: 'comment', commentId: comment.id } as const) : ({ kind: 'description' } as const),
          start,
          end: start + step.quote.length,
          text: step.quote,
        });
      }
      const byName = <T extends { id: string }>(list: T[], name: (item: T) => string, wanted: string | null) =>
        wanted === null ? null : (list.find((item) => name(item).toLowerCase() === wanted.toLowerCase())?.id ?? null);
      const proposal: Proposal = {
        id: nextId('proposal'),
        request: request.id,
        source: 'agent',
        status: 'pending',
        steps: parsed.value.map((step, index) => ({
          teamName: step.team,
          team: byName(desk.teams, (team) => team.name, step.team),
          days: step.days,
          reviewerName: step.reviewer,
          reviewer: byName(desk.reviewers, (reviewer) => reviewer.displayName, step.reviewer),
          citations: [citations[index]],
        })),
        confidence: null,
        unread: [],
        createdBy: VIEWERS[role].accountId,
        createdAt: now(),
        decidedBy: null,
        decidedAt: null,
      };
      proposals.push(proposal);
      return {
        proposalId: proposal.id,
        status: 'pending',
        steps: parsed.value.map(({ team, days, reviewer, quote }) => ({ team, days, reviewer, quote })),
        next: PROPOSAL_NEXT_STEP,
        ...meta(`Saved ${parsed.value.length} proposed step(s) for ${request.key}. ${PROPOSAL_NEXT_STEP}`),
      };
    },
  };

  const action = async <K extends ActionKey>(key: K, payload: ActionPayloads[K]): Promise<ActionReply<K>> => {
    const code = forcedTools.get(key);
    if (code) {
      forcedTools.delete(key);
      return toolError(code);
    }
    if (settingUp) return toolError('SETTING_UP');
    // Tools check the caller the same way resolvers do: reading needs an agent, proposing needs a lead.
    const refusal = denied(ACTIONS[key].verb === 'GET' ? 'viewer' : 'lead');
    if (refusal) return toolError(refusal.error.code, refusal.error.message);
    if (!hasDesk) return toolError('NOT_CONFIGURED', "This space doesn't have a desk yet.");
    if (tooLarge && key !== 'get-decision' && key !== 'propose-steps') return toolError('TOO_LARGE', tooLargeError().error.message);
    const target = 'requestKey' in payload ? findByKey(String(payload.requestKey)) : undefined;
    if (target && hidden.has(target.id)) return toolError('NOT_VISIBLE', `You can't see ${target.key}.`);
    try {
      return copy((tools[key] as (input: ActionPayloads[K]) => ActionReply<K>)(payload));
    } catch {
      return toolError('FAILED');
    }
  };

  return {
    invoke: invoke as Backend['invoke'],
    action,
    control: {
      setRole: (next) => {
        role = next;
      },
      setSettingUp: (on) => {
        settingUp = on;
      },
      otherLeadReorders: () => {
        desk.order = [...desk.order.slice(1), desk.order[0]];
        desk.revision += 1;
      },
      resolveInJira: (requestId) => {
        openInJira.delete(requestId);
      },
      changePromiseInJira: (requestId, promisedDate) => {
        jiraPromised.set(requestId, promisedDate);
      },
      reopenInJira: (requestId) => {
        openInJira.add(requestId);
      },
      moveClock: (days) => {
        desk.clock = { ...desk.clock, today: addDays(desk.clock.today, days) };
      },
      hideRequest: (requestId) => {
        hidden.add(requestId);
      },
      setTooLarge: (on) => {
        tooLarge = on;
      },
      stallMirror: (requestId) => {
        stalled.add(requestId);
      },
      failMirror: (requestId) => {
        failing.add(requestId);
      },
      resumeMirror: (requestId) => {
        stalled.delete(requestId);
      },
      releaseMirrors: () => {
        stalled = new Set();
        for (const { decision, requestId, property } of pendingWrites) {
          writeProperty(requestId, property);
          setMirror(decision.decisionId, requestId, 'done', null);
        }
        pendingWrites = [];
      },
      propertyOf: (requestId) => (properties.has(requestId) ? copy(properties.get(requestId) as DecisionProperty) : null),
      failSeedStep: (step) => {
        seedFailing = step;
      },
      failNext: (name, code) => {
        forced.set(name, code);
      },
      failNextTool: (key, code) => {
        forcedTools.set(key, code);
      },
      deskInput: () => copy(toInput(desk)),
      reset,
      revision: () => desk.revision,
    },
  };
}
