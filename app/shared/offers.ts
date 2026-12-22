/**
 * The compare-to-accept contract, the decision record, and what the requester
 * sees in the portal.
 *
 * How the two calls fit together:
 *
 * 1. `compareOffers` reads Jira afresh, rolls the plan forward to the desk's
 *    date and runs the scheduler once per offer. It returns a preview that
 *    says exactly what it was computed on: the desk revision, a fingerprint of
 *    the Jira inputs it read, and the date.
 * 2. `acceptOffer` names that preview and one of its offers. The server reads
 *    Jira again. If the desk revision, the fingerprint or the date differ from
 *    the preview's, nothing is saved and the call fails with `STALE`, carrying
 *    a fresh preview so the screen can show "this changed" without another
 *    call. Otherwise it records the decision in one write.
 * 3. `retryId` is made up by the caller once per press of Accept. Sending the
 *    same `retryId` again returns the first result (`replayed: true`) and
 *    records nothing new.
 */
import type { IsoDate, IsoDateTime } from './dates';
import type { Clock, DeskId, NameDirectory, WhatIfEdit } from './desk';
import type { AppError, AppErrorWith } from './result';
import type {
  DateStatus,
  Divergence,
  FairestPlace,
  Impact,
  MissingInput,
  OfferOutcome,
  Placement,
  RequestId,
} from './scheduler';

/** Shown with every computed date, in the UI and in tool replies. */
export const BASIS_NOTE = 'Computed by fixed rules from recorded inputs.';

/** The offers compared when the caller doesn't choose: top, the highest place with no new missed promises, the fairest place, and not now. */
export const DEFAULT_PLACEMENTS: readonly Placement[] = [
  { kind: 'top' },
  { kind: 'no-new-missed-promises' },
  { kind: 'fairest' },
  { kind: 'defer' },
];

/** At most this many offers in one comparison. */
export const MAX_OFFERS = 6;

// ---------------------------------------------------------------- compare

export interface CompareRequest {
  /** The rush request (Jira issue ID). It must have confirmed steps. */
  requestId: RequestId;
  /** Defaults to `DEFAULT_PLACEMENTS`. */
  placements?: Placement[];
  /**
   * Input changes to try in this comparison only ("what if Maya's day off
   * moved to Friday?", "what if Legal needs one more day?"). A preview made
   * with any of them is a simulation: it is never saved as a decision, and
   * `acceptOffer` refuses it with `SIMULATION_WORDS` (Astra final review, A1).
   * The calendar and the estimates change only through desk settings and the
   * request's steps; the lead then compares again on the recorded inputs.
   */
  whatIf?: WhatIfEdit[];
}

/** One request's date in one plan. */
export interface DatedRequest {
  requestId: RequestId;
  earliestFinish: IsoDate | null;
  status: DateStatus;
  promisedDate: IsoDate | null;
  late: boolean | null;
}

export interface OfferView {
  /** Unique within the preview. Pass it to `acceptOffer` and `explainDate`. */
  offerId: string;
  placement: Placement;
  outcome: OfferOutcome;
  /** Where the rush request lands, 0 first; `null` unless placed. */
  position: number | null;
  /** The request the rush would sit just ahead of; `null` at the bottom or when not placed. */
  aheadOf: RequestId | null;
  /** The rush request's own date under this offer; `null` unless placed. */
  rush: DatedRequest | null;
  /**
   * Every existing request whose date or status changes, in queue order,
   * measured against **today's saved plan**: the desk before this offer,
   * without the what-if edits (CR-3, review L1-1). These are exactly the
   * impacts an accept records and the requests the record is copied to.
   * For "not now" they are the what-if edits' own effect (empty without any).
   */
  impacts: Impact[];
  newlyLate: RequestId[];
  /** Requests that finish later but still meet their promise, or have none (CR-2). */
  slipped: RequestId[];
  /** Requests the claim doesn't cover: uncertain or undated in either plan (CR-2). */
  caveats: { uncertain: RequestId[]; noDate: RequestId[] };
  /**
   * Only when the preview has what-if edits: what the rush alone costs, given
   * them ("what the rush costs given this what-if"), measured against the
   * desk with the edits and without the rush. `null` without what-if edits,
   * where it would equal `impacts`.
   */
  rushCostGivenWhatIf: { impacts: Impact[]; newlyLate: RequestId[] } | null;
  /** Only for the `fairest` offer: how every place ranked, on the desk with any what-if edits. */
  fairest?: FairestPlace;
  /** Only when the harmless-place search stopped at its time limit before finding a place: how many it checked. */
  searched?: { checked: number; total: number };
}

/**
 * Offers that put the rush request on the same place with the same result, shown as one (final
 * review, section 6, A2): on the sample, "the highest place with no new missed promises" and "the
 * fairest place" are both 3rd, so the lead sees one offer that gives both reasons.
 */
export interface OfferGroup {
  /** The offer to choose and accept: the first of the group, in the order they were compared. */
  offer: OfferView;
  /** Every offer in the group, `offer` first. One entry when nothing else matched it. */
  members: OfferView[];
}

const sameIds = (a: readonly RequestId[], b: readonly RequestId[]): boolean => a.length === b.length && a.every((id, index) => id === b[index]);

/** Two placed offers with the same place, the same rush date and the same requests moved to the same dates. */
export function sameOfferResult(a: OfferView, b: OfferView): boolean {
  if (a.outcome !== 'placed' || b.outcome !== 'placed' || a.position === null || a.position !== b.position || a.aheadOf !== b.aheadOf) return false;
  if ((a.rush?.earliestFinish ?? null) !== (b.rush?.earliestFinish ?? null) || (a.rush?.late ?? null) !== (b.rush?.late ?? null)) return false;
  if (!sameIds(a.newlyLate, b.newlyLate) || !sameIds(a.caveats.uncertain, b.caveats.uncertain) || !sameIds(a.caveats.noDate, b.caveats.noDate)) return false;
  return (
    a.impacts.length === b.impacts.length &&
    a.impacts.every((impact, index) => {
      const other = b.impacts[index];
      return impact.request === other.request && impact.finishAfter === other.finishAfter && impact.newlyLate === other.newlyLate && impact.statusAfter === other.statusAfter;
    })
  );
}

/** The offers in the order compared, with each one that repeats an earlier offer's result folded into it. */
export function groupSameOffers(offers: readonly OfferView[]): OfferGroup[] {
  const groups: OfferGroup[] = [];
  for (const offer of offers) {
    const same = groups.find((group) => sameOfferResult(group.offer, offer));
    if (same) same.members.push(offer);
    else groups.push({ offer, members: [offer] });
  }
  return groups;
}

export interface ComparePreview {
  /** Names this preview. Valid until `expiresAt` or until anything it was computed on changes. */
  previewId: string;
  deskId: DeskId;
  /** The desk revision the preview was computed on. */
  deskRevision: number;
  /**
   * A fingerprint of the Jira inputs the plan depends on: the requests placed
   * in the queue and the rush request, each with whether it is still open and
   * its promised date. New, unplaced requests are left out, so a new ticket
   * doesn't make every open preview stale (review L1-6). Accept reads Jira
   * again and recomputes it.
   */
  jiraFingerprint: string;
  /** When Jira was read for `jiraFingerprint`. */
  observedAt: IsoDateTime;
  /** The day the plan starts from: the real date, or the sample desk's frozen date. */
  effectiveDate: IsoDate;
  clock: Clock;
  computedAt: IsoDateTime;
  expiresAt: IsoDateTime;
  rushRequestId: RequestId;
  /** The what-if edits this preview includes; empty when none. */
  whatIf: WhatIfEdit[];
  /** Every request's date today: the saved desk, without the rush and without what-if edits. */
  baseline: DatedRequest[];
  offers: OfferView[];
  /** The highest place where no request newly misses its promise, or `null` if there is none (CR-2). */
  firstPlaceWithNoNewMissedPromises: number | null;
  names: NameDirectory;
  basis: typeof BASIS_NOTE;
}

/**
 * A preview made with what-if edits is a simulation only: it shows what would happen, and it can't
 * be accepted (Astra final review, A1). Go back to the recorded inputs and compare again to decide.
 */
export function isSimulation(preview: Pick<ComparePreview, 'whatIf'>): boolean {
  return preview.whatIf.length > 0;
}

/** Why `acceptOffer` refuses a simulation, in the words the lead sees. */
export const SIMULATION_WORDS = 'This was a preview with a calendar change. Go back to the recorded calendar and compare again before accepting.';

/** `INCOMPLETE` details: what has to be filled in before a comparison can run. */
export interface IncompleteDetails {
  missing: MissingInput[];
}

export type CompareError = AppErrorWith<'INCOMPLETE', IncompleteDetails>;

// ---------------------------------------------------------------- accept

/** Why the lead chose this. Shown to the affected requester, so every label is safe for a customer to read. */
export const REASON_CATEGORIES = [
  'deal-deadline',
  'regulatory-deadline',
  'leadership-priority',
  'incident',
  'customer-escalation',
  /** A customer picked a date that keeps everyone's promise, and a lead confirmed it (wave 2, E). */
  'customer-picked-date',
  'other',
] as const;

export type ReasonCategory = (typeof REASON_CATEGORIES)[number];

export const REASON_CATEGORY_LABELS: Readonly<Record<ReasonCategory, string>> = {
  'deal-deadline': 'A deal or contract deadline',
  'regulatory-deadline': 'A legal or regulatory deadline',
  'leadership-priority': 'A leadership priority',
  incident: 'An urgent incident',
  'customer-escalation': 'A customer escalation',
  'customer-picked-date': "Another customer's chosen date",
  other: 'Another urgent request',
};

export const REASON_MAX_LENGTH = 500;

export interface AcceptRequest {
  previewId: string;
  /** The chosen offer in that preview. */
  offerId: string;
  /** The place the lead saw for it (`OfferView.position`). The server refuses a mismatch. */
  position: number | null;
  /** In the lead's words. Required, at most `REASON_MAX_LENGTH` characters. */
  reason: string;
  reasonCategory: ReasonCategory;
  /**
   * Made up by the caller (a UUID) for one choice: this preview, this offer,
   * this reason. Keep sending the same `retryId` for that choice until the
   * server gives a definite answer (success or an error), then make a new
   * one. The server keeps it per desk with a hash of (`previewId`,
   * `offerId`, `position`, `reason`, `reasonCategory`, the caller). The same
   * `retryId` with the same contents returns the first result
   * (`replayed: true`); with different contents it is refused with
   * `INVALID_INPUT` (review L1-4).
   */
  retryId: string;
}

export interface AcceptData {
  decision: DecisionRecord;
  /** The desk revision this decision created. */
  deskRevision: number;
  /** `true` when this `retryId` had already been accepted and the first result is returned. */
  replayed: boolean;
}

/** One thing that differs between the preview and now. */
export type StaleChange =
  | { kind: 'desk-changed'; fromRevision: number; toRevision: number }
  /** Resolved or deleted in Jira, or no longer matches the desk's queue. */
  | { kind: 'request-left'; request: RequestId }
  | { kind: 'request-arrived'; request: RequestId }
  /** Its promised date changed in Jira. */
  | { kind: 'request-changed'; request: RequestId }
  | { kind: 'date-moved'; from: IsoDate; to: IsoDate }
  | { kind: 'preview-expired' };

/** `STALE` details on accept when the trade-off changed: what changed, and the comparison as it stands now. */
export interface StaleComparison {
  kind: 'changed';
  changes: StaleChange[];
  /** A fresh preview for the same request, placements and what-if edits. Accept against this one. */
  comparison: ComparePreview;
  /** The offer in `comparison` with the placement the lead had chosen, if it still exists. */
  chosenOfferId: string | null;
}

/**
 * Every way an accept can be too late (review L1-5):
 * - `changed`: the trade-off moved; here it is again.
 * - `already-decided`: another lead decided on this rush request first; here is their decision.
 * - `unavailable`: the rush request left the queue (resolved, deleted, no longer matches it),
 *   so there is nothing to compare.
 */
export type AcceptStaleDetails =
  | StaleComparison
  | { kind: 'already-decided'; decision: DecisionRecord }
  | { kind: 'unavailable'; changes: StaleChange[] };

export type AcceptError = AppErrorWith<'STALE', AcceptStaleDetails> | AppError<'INCOMPLETE', IncompleteDetails>;

// ---------------------------------------------------------------- the record

export interface DecisionImpact {
  requestId: RequestId;
  key: string;
  title: string;
  finishBefore: IsoDate | null;
  finishAfter: IsoDate | null;
  promisedDate: IsoDate | null;
  lateBefore: boolean | null;
  lateAfter: boolean | null;
  newlyLate: boolean;
  workingDaysLater: number;
  /** The first day its plan changed and why, as recorded at the time. */
  firstDivergence: Divergence | null;
  /**
   * How sure its new date was when decided: `firm`, or a date that could still change. Absent on
   * records made before 22 Dec 2026 (Astra's second review, 5.3).
   */
  statusAfter?: DateStatus;
}

/** An offer that was on the table, kept so the record shows what else the lead could have chosen. */
export interface ConsideredOffer {
  placement: Placement;
  outcome: OfferOutcome;
  position: number | null;
  rushFinish: IsoDate | null;
  /**
   * How sure the rush request's date at this place was: `firm`, or a date that could still change.
   * Absent when it had no date, and on records made before 23 Dec 2026 (Astra's third review, 5.3 #3).
   */
  rushStatus?: DateStatus;
  movedCount: number;
  newlyLateCount: number;
  chosen: boolean;
}

export type MirrorState = 'pending' | 'done' | 'failed';

/** Whether the record has been written onto one affected Jira request. */
export interface MirrorStatus {
  requestId: RequestId;
  property: MirrorState;
  note: MirrorState;
  /** Plain words when either failed. */
  problem: string | null;
}

/**
 * The approved trade-off. Written once, never edited.
 *
 * `kind` is `accept` for a rush request taken or deferred through compare and
 * accept, and `reorder` for a lead dragging the queue into a new order that
 * moved someone's date (review L1-2). A `reorder` record has no `rush` and no
 * `chosen`, and needs a reason and a category only when someone newly misses
 * a promise.
 *
 * A rush request decided "not now" (a `defer` placement) stays without a place,
 * so it can be compared and decided again later; each decision is its own
 * record, and the newest one is the one in force.
 */
export interface DecisionRecord {
  decisionId: string;
  kind: 'accept' | 'reorder';
  deskId: DeskId;
  /** The desk revision the decision was based on, and the one it created. */
  basedOnRevision: number;
  deskRevision: number;
  rush: {
    requestId: RequestId;
    key: string;
    title: string;
    promisedDate: IsoDate | null;
    /** Its date under the chosen offer; `null` when deferred. */
    earliestFinish: IsoDate | null;
    late: boolean | null;
    /**
     * How sure that date was when decided. Absent when deferred, and on records made before 22 Dec
     * 2026. Words about the record say "met its date" only when it was `firm` (Astra's second review, 5.3).
     */
    status?: DateStatus;
  } | null;
  chosen: {
    placement: Placement;
    outcome: OfferOutcome;
    position: number | null;
  } | null;
  /** Empty for a `reorder`. */
  considered: ConsideredOffer[];
  /** May be empty only for a `reorder` that makes nobody newly late. */
  reason: string;
  /** `null` only for a `reorder` that makes nobody newly late. */
  reasonCategory: ReasonCategory | null;
  approvedBy: { accountId: string; displayName: string };
  approvedAt: IsoDateTime;
  /** The day the plan started from, and whether that was a frozen sample date. */
  effectiveDate: IsoDate;
  clock: Clock;
  jiraFingerprint: string;
  /**
   * The what-if edits saved with this decision. Always empty for a new
   * decision: a preview with what-if edits can't be accepted (Astra final
   * review, A1). Kept for decisions recorded before that rule.
   */
  inputEdits: WhatIfEdit[];
  /**
   * Every existing request that moved, in queue order: the saved desk before
   * this accept compared with the whole desk after it (the what-if edits and
   * the rush's place together), the same as the chosen `OfferView.impacts`
   * (review L1-1).
   */
  impacts: DecisionImpact[];
  /**
   * One entry for the rush request (when there is one) and one per moved
   * request. Not stored in the record: merged in from `mirror_status` each
   * time the record is read, so it shows `pending` and `failed` as they are
   * now (review L1-7).
   */
  mirror: MirrorStatus[];
  /** Names for the IDs inside `firstDivergence` and `inputEdits`, as they were at the time. */
  names: NameDirectory;
  basis: typeof BASIS_NOTE;
}

/**
 * Whether the lead accepted the fairest place's result. The request panel shows offers with the same
 * place and the same result as one card, and that card submits the first offer of the group: on the
 * sample, "the highest place where nobody newly misses a promise", which is also the fairest place
 * (Astra's second review, 5.2). One preview, one place: the same plan, so the same result.
 */
export function choseFairestResult(record: Pick<DecisionRecord, 'chosen' | 'considered'>): boolean {
  const chosen = record.chosen;
  if (chosen === null) return false;
  if (chosen.placement.kind === 'fairest') return true;
  if (chosen.outcome !== 'placed' || chosen.position === null) return false;
  const fairest = record.considered.find((offer) => offer.placement.kind === 'fairest');
  const picked = record.considered.find((offer) => offer.chosen);
  if (fairest === undefined || fairest.outcome !== 'placed' || fairest.position !== chosen.position) return false;
  // The record keeps a summary of each offer; when it has the chosen one, its result must match too.
  return picked === undefined || (picked.rushFinish === fairest.rushFinish && picked.movedCount === fairest.movedCount && picked.newlyLateCount === fairest.newlyLateCount);
}

/** One line per decision, for lists. */
export interface DecisionSummary {
  decisionId: string;
  kind: DecisionRecord['kind'];
  /** `null` for a `reorder`. */
  rushKey: string | null;
  rushTitle: string | null;
  outcome: OfferOutcome | null;
  approvedByName: string;
  approvedAt: IsoDateTime;
  reasonCategory: ReasonCategory | null;
  movedCount: number;
  newlyLateCount: number;
}

// ---------------------------------------------------------------- on the Jira request

/** The issue property that carries the record's summary on each affected request. */
export const DECISION_PROPERTY_KEY = 'honestQueue.decision';

/**
 * The property's value. Small on purpose: the full record stays in the app.
 *
 * A customer can read this through Jira's REST API on their own request, so it
 * holds only what the portal shows them, plus the decision ID and the revision
 * used for ordering: never another request's key, an account ID or a date
 * (T-206 security review, MUST 1).
 *
 * One property per request holds the latest decision that touched it. A
 * write replaces the stored value only when its `deskRevision` is higher, so
 * a slow write from an older decision can't overwrite a newer one (review
 * L1-7). The internal note carries the decision ID as a marker, so a retry
 * finds the note it already wrote instead of adding a second.
 */
export interface DecisionProperty {
  decisionId: string;
  /** The desk revision the decision created. Writes only ever move this forward. */
  deskRevision: number;
  /** Whether this request was the rush request or one that moved, in that decision. */
  role: 'rush' | 'moved';
  approvedAt: IsoDateTime;
  reasonCategory: ReasonCategory | null;
}

/** Every Jira object the sample desk creates carries this label. */
export const SAMPLE_LABEL = 'honest-queue-sample';

// ---------------------------------------------------------------- the portal

/**
 * What a requester may see about their own request. Nothing here names
 * another request, another customer, a reviewer or the lead's own words.
 */
export type PortalPromise =
  | { state: 'none' }
  | {
      state: 'promised';
      promisedDate: IsoDate;
      /**
       * The expected finish from the plan as it is **now**, computed when the
       * panel is read, not copied from a decision (review L1-8). `null` when
       * there is no date (inputs missing, not yet placed, or past the plan's
       * last day).
       */
      expectedFinish: IsoDate | null;
      /**
       * `on-time` and `late` only for a date the plan is sure of (firm). `needs-info`: there is a
       * date, but it rests on work the team hasn't sized yet, so it is not a promise (final review #7).
       */
      expected: 'on-time' | 'late' | 'no-date' | 'needs-info';
      /** The request is on the sample desk, whose dates are pinned to the sample's day. Absent: a real desk. */
      sample?: boolean;
      /** Set when an approved decision moved this request: only when, and the kind of reason. */
      moved: {
        /** The day it was decided. */
        on: IsoDate;
        reasonCategory: ReasonCategory | null;
      } | null;
    };
