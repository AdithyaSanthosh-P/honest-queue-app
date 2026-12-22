/**
 * The desk as the surfaces see it: the queue in app order, the day grid, the
 * team and calendar, and the one way to change any input (`DeskEdit`).
 */
import type { IsoDate, IsoDateTime, Weekday } from './dates';
import type { StepDraft, StepSource, TextSpan } from './intake';
import type { DateStatus, MissingInput, Policy, RequestId, ReviewerId, TeamId } from './scheduler';

export type DeskId = string;

/** Names for every ID in a payload, so a screen or a tool can show words. */
export interface NameDirectory {
  teams: Record<TeamId, string>;
  reviewers: Record<ReviewerId, string>;
  requests: Record<RequestId, RequestName>;
}

export interface RequestName {
  /** The Jira key, for example `DESK-12`. */
  key: string;
  title: string;
}

/** Who is looking, and what they may do. Checked on the server for every call; this copy only shapes the screen. */
export interface Viewer {
  accountId: string;
  /** An agent in the service space who can browse it. */
  canView: boolean;
  /** One of the desk's leads (by default, the space's administrators). */
  canAct: boolean;
  /** A Jira administrator: may set up desks and the sample desk. */
  isAdmin: boolean;
}

/** The date the desk plans from. A sample desk runs on a frozen day so it gives the same answer on any day. */
export interface Clock {
  mode: 'real' | 'frozen';
  today: IsoDate;
  /**
   * The desk's time zone, as an IANA name such as "Asia/Kolkata" (T-209). "Today" is the date
   * there, so a desk's day turns over at its own midnight, not at midnight UTC. Missing means UTC.
   * Dates themselves never carry a zone.
   */
  timeZone?: string;
}

export interface DeskSummary {
  deskId: DeskId;
  projectId: string;
  projectKey: string;
  projectName: string;
  /** The JQL that says which requests belong to this desk. */
  queueJql: string;
  clock: Clock;
  /** Goes up by one with every change to the order or to any input. */
  revision: number;
  policy: Policy;
  /** Created by "Create sample desk". */
  isSample: boolean;
  /** An issue event arrived since the last read from Jira. */
  needsSync: boolean;
  lastSyncedAt: IsoDateTime | null;
  /**
   * Set when the desk just tried to read its requests from Jira by itself (its first open) and
   * couldn't: why, in plain words. Absent otherwise.
   */
  lastReadProblem?: string;
}

export type RequestState =
  /** In the queue, in the app's order. */
  | 'open'
  /** New to the desk and not yet given a place. */
  | 'unplaced'
  /** Resolved in Jira. */
  | 'done';

export type PromiseSource = 'jira-due-date' | 'manual';

export interface StepView {
  /** Place in the request's steps, 0 first. */
  index: number;
  team: TeamId | null;
  daysTotal: number | null;
  daysRemaining: number | null;
  /** The one reviewer who must do it, or `null`. */
  reviewer: ReviewerId | null;
  /** Who has started it, or `null`. */
  owner: ReviewerId | null;
  source: StepSource;
  /** Where in the request's text the step came from; empty for manual entry. */
  citations: TextSpan[];
}

export interface DeskRequestRow {
  requestId: RequestId;
  key: string;
  title: string;
  state: RequestState;
  /** Place in the queue, 0 first; `null` unless `state` is `open`. */
  position: number | null;
  promisedDate: IsoDate | null;
  promiseSource: PromiseSource | null;
  /** "Earliest finish in this queue order, based on recorded inputs." */
  earliestFinish: IsoDate | null;
  status: DateStatus;
  late: boolean | null;
  missing: MissingInput[];
  uncertainBecause: RequestId[];
  /** A person has confirmed the steps. */
  inputsConfirmed: boolean;
  steps: StepView[];
  hasPendingProposal: boolean;
  /** The most recent decision that moved this request, if any. */
  lastDecisionId: string | null;
}

export interface DeskView {
  desk: DeskSummary;
  viewer: Viewer;
  /** Requests in the queue, in order. */
  requests: DeskRequestRow[];
  /** New requests waiting for a place. */
  unplaced: DeskRequestRow[];
  names: NameDirectory;
  /** A desk plans at most this many requests at once. */
  maxRequests: number;
}

export const MAX_REQUESTS_PER_DESK = 200;

// ---------------------------------------------------------------- day grid

export interface DayColumn {
  date: IsoDate;
  weekday: Weekday;
  working: boolean;
  /** Set when the day is a desk holiday. */
  holidayName: string | null;
}

export type GridCell =
  | { kind: 'work'; request: RequestId; step: number }
  | { kind: 'away'; note: string | null }
  | { kind: 'free' }
  /** The desk doesn't work this day. */
  | { kind: 'closed' };

export interface ReviewerRow {
  reviewer: ReviewerId;
  team: TeamId;
  /** One cell per entry in `days`, same order. */
  cells: GridCell[];
}

/** Reviewers down the side, days across the top. */
export interface DayGrid {
  deskRevision: number;
  clock: Clock;
  days: DayColumn[];
  /** In team order, then the desk's listed reviewer order. */
  rows: ReviewerRow[];
  names: NameDirectory;
}

// ---------------------------------------------------------------- team, calendar, settings

export interface ReviewerView {
  id: ReviewerId;
  team: TeamId;
  displayName: string;
  /** The Atlassian account this reviewer is, if linked. Sample reviewers have none. */
  accountId: string | null;
}

export interface TeamView {
  id: TeamId;
  name: string;
  /** In listed order: the first free reviewer is offered work first. */
  reviewers: ReviewerView[];
}

export interface AbsenceView {
  id: string;
  reviewer: ReviewerId;
  /** First and last day away, both included. */
  from: IsoDate;
  to: IsoDate;
  note: string | null;
}

export interface HolidayView {
  id: string;
  date: IsoDate;
  name: string;
}

export interface UserOption {
  accountId: string;
  displayName: string;
  avatarUrl: string | null;
}

export interface DeskSettings {
  desk: DeskSummary;
  viewer: Viewer;
  teams: TeamView[];
  absences: AbsenceView[];
  holidays: HolidayView[];
  /** Empty means the default: the space's administrators. */
  leads: UserOption[];
  /** The desk's time zone (IANA name); a lead can change it with `set-time-zone` (T-209). */
  timeZone: string;
}

// ---------------------------------------------------------------- edits

/**
 * Every change to a desk's inputs is one of these.
 *
 * Every edit is checked before it is saved or tried (`editDesk`,
 * `confirmProposal`, what-if edits), and refused with `INVALID_INPUT` and
 * plain words when it would leave the desk unplannable (review L1-3): dates
 * must be real `YYYY-MM-DD` days and ranges in order; every team, reviewer,
 * absence, holiday and request named must exist; a step's named reviewer
 * must be on its team; a team can't be removed while a step uses it, nor a
 * reviewer while a step names them or they own a started step; a holiday
 * date can't be added twice; days are whole numbers, 0 or more. The same shape is used to
 * save an edit (`editDesk`), to try one without saving it (`compareOffers`
 * `whatIf`), to record it in the audit log, and to list the edits a decision
 * was based on.
 */
export type DeskEdit =
  | { kind: 'add-team'; name: string }
  | { kind: 'rename-team'; team: TeamId; name: string }
  | { kind: 'remove-team'; team: TeamId }
  | { kind: 'add-reviewer'; team: TeamId; displayName: string; accountId: string | null }
  | { kind: 'update-reviewer'; reviewer: ReviewerId; displayName?: string; team?: TeamId; accountId?: string | null }
  | { kind: 'remove-reviewer'; reviewer: ReviewerId }
  /** The full listed order for one team. */
  | { kind: 'order-reviewers'; team: TeamId; reviewers: ReviewerId[] }
  | { kind: 'add-absence'; reviewer: ReviewerId; from: IsoDate; to: IsoDate; note: string | null }
  | { kind: 'move-absence'; absence: string; from: IsoDate; to: IsoDate }
  | { kind: 'remove-absence'; absence: string }
  | { kind: 'add-holiday'; date: IsoDate; name: string }
  | { kind: 'remove-holiday'; holiday: string }
  /** Replace a request's steps and mark them confirmed by a person. */
  | { kind: 'set-steps'; request: RequestId; steps: StepDraft[] }
  /** "Legal didn't get to Globex yesterday": correct the days left on one step. */
  | { kind: 'set-days-remaining'; request: RequestId; step: number; days: number }
  | { kind: 'set-promised-date'; request: RequestId; promisedDate: IsoDate | null }
  | { kind: 'set-leads'; accountIds: string[] }
  | { kind: 'set-queue-jql'; jql: string }
  /** An IANA time zone name, such as "Europe/London" (T-209). */
  | { kind: 'set-time-zone'; timeZone: string };

export type DeskEditKind = DeskEdit['kind'];

/** The edits a lead may try inside a comparison without saving them first. */
export type WhatIfEdit = Extract<
  DeskEdit,
  { kind: 'add-absence' | 'move-absence' | 'remove-absence' | 'set-steps' | 'set-days-remaining' }
>;

export const WHAT_IF_KINDS = [
  'add-absence',
  'move-absence',
  'remove-absence',
  'set-steps',
  'set-days-remaining',
] as const satisfies readonly WhatIfEdit['kind'][];

/** `STALE` details when a desk changed under an edit or a reorder. */
export interface StaleDesk {
  currentRevision: number;
}
