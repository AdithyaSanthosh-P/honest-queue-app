/**
 * The promise dashboard (wave 2, D): how well the desk keeps its promises, how that has moved week
 * by week, how loaded each reviewer is over the next four weeks, and which open requests are at risk.
 *
 * "Kept" is measured against the FIRST promise the desk recorded for a request, not the latest:
 * moving a due date does not turn a miss into a keep. Each request's first promise and the day it
 * was resolved are captured by the issue trigger as they happen (`promise_ledger`), so the record
 * is real history, built up from install onwards. Until enough requests are resolved the
 * dashboard says so instead of showing a percentage of two.
 */
import type { IsoDate } from './dates';
import type { Clock, DeskId, NameDirectory } from './desk';
import type { RequestId, ReviewerId, TeamId } from './scheduler';

/** A desk the dashboard gadget's picker offers: one the caller can see as an agent of its space. */
export interface DeskChoice {
  deskId: DeskId;
  projectId: string;
  projectKey: string;
  isSample: boolean;
}

/**
 * The only resolvers a Jira dashboard gadget may call. A gadget has no space on screen, so for these
 * the desk named in the call decides, judged by the caller's rights in that desk's own space.
 */
export const GADGET_RESOLVERS = ['getDashboard', 'listMyDesks'] as const;

/** Resolved requests with a promise needed before a share kept is shown. */
export const MIN_RESOLVED_FOR_RECORD = 5;
/** The record and its trend look back this many weeks, this week included. */
export const RECORD_WEEKS = 12;
/** Reviewer load looks ahead this many weeks, this week included. */
export const LOAD_WEEKS = 4;

/** One request's promise history, as the trigger recorded it. */
export interface PromiseEntry {
  requestId: RequestId;
  /** The first promised date the desk saw; `null` when it never had one. */
  firstPromised: IsoDate | null;
  /** The day it was resolved, in the desk's time zone; `null` while open. */
  resolvedOn: IsoDate | null;
}

export type PromiseRecord =
  | {
      state: 'not-enough-history';
      /** Resolved requests with a promise in the window so far. */
      resolved: number;
      needed: number;
    }
  | {
      state: 'ready';
      kept: number;
      missed: number;
      /** Whole percent kept, rounded down so it never flatters. */
      percent: number;
      /** First day of the window. */
      since: IsoDate;
    };

/** One week of the trend. */
export interface TrendWeek {
  /** The Monday the week starts. */
  weekOf: IsoDate;
  /** "4 Jan". */
  label: string;
  resolved: number;
  kept: number;
  /** Whole percent kept, rounded down; `null` for a week with nothing resolved. */
  percent: number | null;
}

export type LoadLevel = 'light' | 'busy' | 'full' | 'out';

/** One reviewer's load in one week. */
export interface LoadCell {
  /** Days of planned work. */
  booked: number;
  /** Working days the reviewer is in. */
  available: number;
  level: LoadLevel;
  /** "3 of 5 days", "Out all week". */
  label: string;
}

export interface LoadWeek {
  /** First day of the week shown (today, for this week). */
  from: IsoDate;
  /** "This week", "From 11 Jan". */
  label: string;
}

export interface LoadRow {
  reviewer: ReviewerId;
  team: TeamId;
  cells: LoadCell[];
}

export type RiskReason =
  /** Planned to finish after its promise. */
  | 'late'
  /** Planned to finish on its promised day: no slack left. */
  | 'due-day'
  /** Promised, but no date can be worked out yet (missing steps or sizes). */
  | 'no-date'
  /** Promised, but not yet given a place in the queue. */
  | 'no-place';

/** One or two words for each reason, the same on the Dashboard tab and in the promise-stats tool. */
export const RISK_LABELS: Record<RiskReason, string> = { late: 'Late', 'due-day': 'No slack', 'no-date': 'No date', 'no-place': 'No place' };

export interface AtRiskRequest {
  requestId: RequestId;
  key: string;
  title: string;
  promisedDate: IsoDate;
  earliestFinish: IsoDate | null;
  reason: RiskReason;
  /** One plain sentence: "Finishes Thu 7 Jan, after its promise Wed 6 Jan." */
  words: string;
}

export interface PromiseDashboard {
  deskId: DeskId;
  deskRevision: number;
  clock: Clock;
  /** The sample desk: its record is made-up sample history, and the screen says so. */
  isSample: boolean;
  record: PromiseRecord;
  /** Oldest week first, `RECORD_WEEKS` of them, this week last. */
  trend: TrendWeek[];
  load: { weeks: LoadWeek[]; rows: LoadRow[] };
  /** Most urgent first: late, then due on the day, then no date, then no place; by promised date within each. */
  atRisk: AtRiskRequest[];
  names: NameDirectory;
}
