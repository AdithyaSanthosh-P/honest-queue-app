/**
 * The scheduler's contract: what goes in, what comes out, and the five
 * functions the engine (`src/scheduler`, lane L2) provides.
 *
 * The scheduler is plain code. Same inputs, same dates. It never calls Jira,
 * storage or AI, and nothing here imports from `@forge/*`.
 *
 * Names follow the engine as ported in T-008 (`Reviewer`, `Absence`, `Step`,
 * `QueuedRequest`, `Policy`, `results`, `finish`) so that lane L2 can swap its
 * own copies for these. What is new here: sizes and teams may be unknown, a
 * step can already have an owner and days done, and the plan says who works
 * on what each day and why a request waited.
 */
import type { IsoDate, Weekday } from './dates';

export type TeamId = string;
export type ReviewerId = string;
/** A request is identified by its Jira issue ID (digits as text), never by its key. */
export type RequestId = string;

// ---------------------------------------------------------------- inputs

/** The rules a desk schedules by (architecture ADR-010). */
export interface Policy {
  /**
   * `true`: whoever starts a step keeps it until it is done, and the step
   * waits while they are away. `false`: any free reviewer on the team may do
   * each day of it.
   */
  stickyOwner: boolean;
  /** Who is offered work first within a team: the desk's listed order, or by name and then ID. */
  reviewerOrder: 'listed' | 'alphabetical';
  /** The days of the week the desk works. */
  workingWeekdays: Weekday[];
}

/** The product's default rules. */
export const DEFAULT_POLICY: Readonly<Policy> = Object.freeze({
  stickyOwner: true,
  reviewerOrder: 'listed',
  workingWeekdays: [1, 2, 3, 4, 5] as Weekday[],
});

export interface Team {
  id: TeamId;
  name: string;
}

/** One person who does review work. The order of the list is the desk's listed order. */
export interface Reviewer {
  id: ReviewerId;
  team: TeamId;
  /** Used for `alphabetical` order and for explanations. */
  name: string;
}

/** One full day on which one reviewer is away. A longer absence is one entry per day. */
export interface Absence {
  reviewer: ReviewerId;
  date: IsoDate;
}

/**
 * One review step. Steps are done in the order given, one at a time.
 *
 * A request can be incomplete: a step with no team, no size, or nobody who can
 * do it. Its steps before the first such gap are still planned and take
 * reviewers' days, as they would on the real desk. The request stops at the
 * gap, gets `status: 'none'` and no finish date, and every request whose date
 * could change because of the gap is marked `uncertain`.
 */
export interface Step {
  /** `null` when nobody has said which team does this step. */
  team: TeamId | null;
  /**
   * Whole working days still to do. `0` means the step is finished. `null`
   * means nobody has sized it, so the request gets no date.
   */
  days: number | null;
  /** The one reviewer who must do it, or `null` for anyone on the team. */
  reviewer: ReviewerId | null;
  /**
   * The reviewer who has already started it. Only meaningful with
   * `stickyOwner`; `rollForward` fills it in for a part-done step.
   */
  owner: ReviewerId | null;
}

export interface QueuedRequest {
  id: RequestId;
  /** The date promised to the requester, or `null` when none was promised. */
  promisedDate: IsoDate | null;
  steps: Step[];
}

/** Everything the scheduler needs to know about a desk on one day. */
export interface DeskInput {
  /** The first day work can be planned. Step sizes are as of the start of this day. */
  today: IsoDate;
  /** The last day the plan may use. Defaults to 365 days after `today`. */
  lastDay?: IsoDate;
  teams: Team[];
  reviewers: Reviewer[];
  absences: Absence[];
  /** Days nobody works, on top of the days outside `workingWeekdays`. */
  holidays: IsoDate[];
  /** The queue, first to be served first. */
  requests: QueuedRequest[];
  /** Missing fields fall back to `DEFAULT_POLICY`. */
  policy?: Partial<Policy>;
}

// ---------------------------------------------------------------- outputs

/** One reviewer doing one day of one step. */
export interface Slot {
  date: IsoDate;
  reviewer: ReviewerId;
  request: RequestId;
  /** Index into the request's `steps`. */
  step: number;
}

/** Why one reviewer who could have done the work didn't, on one day. */
export type Blocker =
  | { reviewer: ReviewerId; why: 'away' }
  | { reviewer: ReviewerId; why: 'busy'; request: RequestId; step: number };

export type WaitReason =
  /** Everyone who could do the step is away. */
  | 'away'
  /** Everyone who could do the step is working on something else. */
  | 'busy'
  /** Some are away and the rest are working on something else. */
  | 'away-and-busy';

export interface WaitDetail {
  team: TeamId;
  /**
   * Why only the listed reviewers could do it: the step names one person, its
   * owner has to finish it, or it is open to the whole team.
   */
  limitedTo: 'named' | 'owner' | 'team';
  /** One entry per reviewer who could have done the work that day. */
  blockers: Blocker[];
}

/** A working day on which a request was ready for work and got none. */
export interface Wait {
  date: IsoDate;
  request: RequestId;
  /** Index into the request's `steps`. */
  step: number;
  reason: WaitReason;
  detail: WaitDetail;
}

/** An input the scheduler needs and doesn't have. */
export interface MissingInput {
  request: RequestId;
  /** Index into the request's `steps`, or `null` when the request has no steps at all. */
  step: number | null;
  what:
    | 'steps' // the request has no steps
    | 'size' // a step has no days
    | 'team' // a step has no team
    | 'reviewer'; // nobody on the desk can do the step
}

export type DateStatus =
  /** The date follows from recorded inputs. */
  | 'firm'
  /**
   * There is a date, but another request with missing inputs could change it.
   * Under `stickyOwner` that can be a request behind this one as well as one
   * ahead (it can take a free reviewer and hold them).
   */
  | 'uncertain'
  /** No date: an input is missing (see `missing`). */
  | 'none'
  /** No work left on any step; nothing to plan. */
  | 'done'
  /**
   * No date: the request still has work on the plan's last day
   * (`Plan.lastDay`), so it finishes after it, if at all (CR-2).
   */
  | 'past-horizon';

export interface StepResult {
  team: TeamId | null;
  /** Days still to do at the start of the plan, as given. */
  days: number | null;
  /** The reviewers who may do it, in the order they are offered work. */
  eligible: ReviewerId[];
  /** Why the list is that short or long. */
  limitedTo: 'named' | 'owner' | 'team';
  /** First and last day of planned work; `null` if it has none in this plan. */
  start: IsoDate | null;
  finish: IsoDate | null;
  /** Who does the work in this plan. */
  workedBy: ReviewerId[];
}

/** What the plan says about one request. */
export interface RequestResult {
  id: RequestId;
  /** Place in the queue, 0 first. */
  position: number;
  status: DateStatus;
  /** The working day its last step is finished; `null` unless `status` is `firm` or `uncertain`. */
  finish: IsoDate | null;
  promisedDate: IsoDate | null;
  /**
   * `true` when `finish` is after the promised date; `null` when either is
   * missing. A `past-horizon` request is `true` when its promised date is on
   * or before `Plan.lastDay` (it can only finish later), else `null`.
   */
  late: boolean | null;
  missing: MissingInput[];
  /** When `status` is `uncertain`: the requests with missing inputs that could change this date. */
  uncertainBecause: RequestId[];
  steps: StepResult[];
}

/** The outcome of scheduling a desk. */
export interface Plan {
  today: IsoDate;
  /** The last day the plan looked at. A `past-horizon` request is still unfinished on it. */
  lastDay: IsoDate;
  policy: Policy;
  /** One result per request, in queue order. */
  results: RequestResult[];
  /** Every planned day of work, by date and then queue order. */
  slots: Slot[];
  /** Every working day a ready request got no work, by date and then queue order. */
  waits: Wait[];
}

// ---------------------------------------------------------------- offers

/** Where a rush request could go. */
export type Placement =
  | { kind: 'top' }
  | { kind: 'before'; request: RequestId }
  | { kind: 'after'; request: RequestId }
  /** A place in the queue, 0 first; the request now there and those below move down one. */
  | { kind: 'position'; index: number }
  | { kind: 'bottom' }
  /**
   * The highest place where no request with a promise newly misses it
   * (CR-2). Requests that are uncertain, undated or past the horizon are not
   * covered by that claim: see `OfferResult.caveats`.
   */
  | {
      kind: 'no-new-missed-promises';
      /** The place an earlier, saved comparison found: used as it is, not searched for again. */
      at?: number;
    }
  /**
   * The fairest place: every place in the queue is tried and the one with the
   * fewest sure misses (the rush request's own included) wins, then the fewest
   * existing requests newly late, then the fewest possible misses, then the
   * fewest working days late in all, then the higher place. How every place
   * ranked is in `OfferResult.fairest`. With `at` (the place a saved comparison
   * found) that place is used as it is: no scan, and no ranking in the result.
   */
  | { kind: 'fairest'; at?: number }
  /** Don't take it now. Nothing moves and the rush request stays unplaced. */
  | { kind: 'defer' };

export interface Offer {
  /** Unique among the offers compared together. */
  id: string;
  placement: Placement;
}

/** What a request was doing on one day of a plan. */
export type DayState = { kind: 'work'; slot: Slot } | { kind: 'wait'; wait: Wait } | { kind: 'idle' };

/** The first day a request's plan differs between "without the rush" and "with it". */
export interface Divergence {
  date: IsoDate;
  before: DayState;
  after: DayState;
}

/** How one offer changes one existing request. */
export interface Impact {
  request: RequestId;
  finishBefore: IsoDate | null;
  finishAfter: IsoDate | null;
  promisedDate: IsoDate | null;
  lateBefore: boolean | null;
  lateAfter: boolean | null;
  /** On time (or undated) before, late after. */
  newlyLate: boolean;
  /** Working days later it finishes; negative if earlier; 0 when a date is missing. */
  workingDaysLater: number;
  statusBefore: DateStatus;
  statusAfter: DateStatus;
  /** The first day its plan changes, with what it was doing before and after. */
  firstDivergence: Divergence | null;
}

/** How one place for a rush request ranks (placement `fairest`). Fewer is fairer, in this order. */
export interface PlaceScore {
  /** The place in the queue, 0 first. */
  position: number;
  /**
   * Requests sure to miss their promised date with the rush request here, the rush request
   * included: planned late on a date no missing input can change.
   */
  missedPromises: number;
  /**
   * Existing requests (not the rush) that newly miss a promise they were keeping: the second key, so
   * the rush's own miss counts less than breaking a promise already made (coord, wave 2).
   */
  newlyLate: number;
  /** Requests planned late on a date a step with no size (or no team) yet could still change. */
  possibleMisses: number;
  /**
   * Working days past their promised dates, added up over the sure misses. A request still
   * unfinished on the plan's last day counts up to that day only.
   */
  overdueDays: number;
  /**
   * The scan stopped playing this place part-way, once more requests were already past their
   * promise than the winner misses in all: `missedPromises` is then a lower bound, and the other
   * counts are 0.
   */
  partial?: true;
}

/** The fairest place for a rush request, and how the places ranked. */
export interface FairestPlace extends PlaceScore {
  /** The sure misses at the fairest place, in queue order. */
  missed: RequestId[];
  /** Requests with a promised date whose date at the fairest place could still change (`uncertain`). */
  uncertain: RequestId[];
  /**
   * Requests with a promised date that have no date at the fairest place: an input is missing,
   * or they are still unfinished on the plan's last day with a promise beyond it.
   */
  unknown: RequestId[];
  /** The requests with no size (or no team) yet that `uncertain` and `unknown` come back to, in queue order. */
  dependsOn: RequestId[];
  /** A sure miss runs past the plan's last day, so `overdueDays` is a lower bound. */
  overdueAtLeast: boolean;
  /** Places scored before the scan's time budget ran out; `total` when every place was. */
  checked: number;
  /** Places there are: one more than the requests in the queue. */
  total: number;
  /** The rush request has a promised date of its own, so it is among the promises counted. */
  rushPromised: boolean;
  /** When the rush itself is a sure miss at the fairest place: by how many working days; otherwise `null`. */
  rushDaysLate: number | null;
  /** Every place scored, 0 first. */
  scores: PlaceScore[];
}

export type OfferOutcome =
  | 'placed'
  | 'deferred'
  /** For `no-new-missed-promises` when every place makes somebody miss a promise. */
  | 'not-possible';

export interface OfferResult {
  offerId: string;
  placement: Placement;
  outcome: OfferOutcome;
  /** Where the rush request lands, 0 first; `null` unless `outcome` is `placed`. */
  position: number | null;
  /** The rush request's own result; `null` unless placed. */
  rush: RequestResult | null;
  /** Every existing request whose finish date or status changes, in queue order. */
  impacts: Impact[];
  /** The requests in `impacts` with `newlyLate`. */
  newlyLate: RequestId[];
  /** Requests in `impacts` that finish later but still meet their promise, or have none (CR-2). */
  slipped: RequestId[];
  /**
   * What the "who becomes late" claim does not cover: requests whose date is
   * uncertain, or that have no date (`none` or `past-horizon`), in the
   * baseline or under this offer (CR-2).
   */
  caveats: { uncertain: RequestId[]; noDate: RequestId[] };
  /**
   * The whole plan under this offer: `input` (with any what-if edits) and the
   * rush in its place. When not placed, the plan of `input` alone.
   */
  plan: Plan;
  /** Only for a `fairest` offer: the ranking that chose its place, worked out on `input`. */
  fairest?: FairestPlace;
  /**
   * Only for a `no-new-missed-promises` offer whose search stopped at the time budget before it
   * found a place: how many places it checked. `not-possible` then means "none in those".
   */
  searched?: { checked: number; total: number };
}

export interface Comparison {
  /** The plan every offer is measured against: `options.against`, or `input` when none is given. */
  baseline: Plan;
  /** One result per offer, in the order asked. */
  offers: OfferResult[];
  /** Same answer as `firstPlaceWithNoNewMissedPromises`, computed once. */
  firstPlaceWithNoNewMissedPromises: number | null;
}

/**
 * Options for a comparison (CR-3, review L1-1).
 *
 * `against` is the desk every offer is measured against. Pass today's saved
 * desk whenever `input` carries what-if edits: then "newly late" and every
 * impact mean "compared with what was promised today", which is what the
 * screen shows, what the decision records and who the record is copied to.
 * Left out, offers are measured against `input` itself, which answers "what
 * does the rush alone cost, given these what-if edits".
 *
 * `against` must hold the same requests as `input` (only inputs differ).
 */
export interface CompareOptions {
  against?: DeskInput;
  /**
   * How long the fairest-place scan may run, in milliseconds, before it keeps the best place found
   * so far (`FairestPlace.checked` says how many it scored). Defaults to 6 seconds. Only applies
   * with `clock`.
   */
  scanBudgetMs?: number;
  /**
   * The caller's clock in milliseconds, such as `Date.now`, for the scan's time budget. The engine
   * never reads the time itself (same input, same answer); without a clock every place is scored.
   */
  clock?: () => number;
}

// ---------------------------------------------------------------- explanation

export interface ExplainedDay {
  date: IsoDate;
  /** `work` or `wait`. Days the desk doesn't work are left out. */
  state: DayState;
}

export interface ExplainedStep extends StepResult {
  /** Every working day from when the step was ready until it finished. */
  timeline: ExplainedDay[];
}

/** One request's date, opened up: its steps, who could do them, and each day. */
export interface Explanation extends Omit<RequestResult, 'steps'> {
  steps: ExplainedStep[];
}

// ---------------------------------------------------------------- the engine

/**
 * Thrown by the engine when inputs are malformed, never when they are merely
 * incomplete. `BAD_STEP`: days negative or not whole, a team that isn't in
 * `teams`, or a named reviewer or owner who isn't on the step's team.
 * `UNKNOWN_REVIEWER`: an ID that isn't in `reviewers`. `BAD_INPUT`: any
 * other value the engine can't use, such as a queue position that isn't a
 * finite number or a policy field outside its allowed values (review L1-13).
 * A team with nobody on it is not an error: it is a `MissingInput` of
 * `reviewer`.
 */
export type SchedulerErrorCode =
  | 'BAD_INPUT'
  | 'BAD_DATE'
  | 'BAD_STEP'
  | 'DUPLICATE_REQUEST'
  | 'DUPLICATE_REVIEWER'
  | 'UNKNOWN_REVIEWER'
  | 'UNKNOWN_REQUEST'
  /** No longer thrown by `schedule`: an unfinished request is `past-horizon` (CR-2). */
  | 'DID_NOT_FINISH';

/**
 * The functions `src/scheduler` exports. Services, resolvers and actions call
 * the engine only through this shape, so the stand-in in `shared/fakes` and
 * the real engine are interchangeable.
 */
export interface Scheduler {
  /** Plan the desk from `input.today`. Incomplete requests get `status: 'none'`, not an error. */
  schedule(input: DeskInput): Plan;
  /**
   * Compare ways of taking a rush request. `input` is the desk without the
   * rush request; each offer is planned with it inserted.
   */
  compareOffers(input: DeskInput, rush: QueuedRequest, offers: Offer[], options?: CompareOptions): Comparison;
  /**
   * The highest place (0 first) where no request newly misses its promise,
   * measured as `compareOffers` measures, or `null` if there is none.
   */
  firstPlaceWithNoNewMissedPromises(input: DeskInput, rush: QueuedRequest, options?: CompareOptions): number | null;
  /**
   * Move the plan's start to `today`, assuming work before then happened as
   * planned: days done are subtracted and part-done steps keep their owner.
   * Scheduling the result gives the same dates as scheduling `input`.
   */
  rollForward(input: DeskInput, today: IsoDate): DeskInput;
  /** Open up one request's date. `null` if the request isn't in the plan. */
  explain(plan: Plan, request: RequestId): Explanation | null;
}
