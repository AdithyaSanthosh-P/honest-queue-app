/**
 * Every resolver: its name, what it takes, what it returns, and the errors
 * that carry typed details. `src/handlers/resolvers.ts` defines one handler
 * per name here; the UI calls them through `Backend.invoke`.
 *
 * Any resolver can also fail with one of the plain errors in `CommonError`.
 */
import type { DeskChoice, PromiseDashboard } from './dashboard';
import type { IsoDate } from './dates';
import type {
  DayGrid,
  DeskEdit,
  DeskId,
  DeskRequestRow,
  DeskSettings,
  DeskSummary,
  DeskView,
  Clock,
  NameDirectory,
  StaleDesk,
  UserOption,
  Viewer,
} from './desk';
import type { Proposal, StepDraft } from './intake';
import type { SlotDecision, SlotOffers, SlotPicked, SlotPickView } from './slots';
import type {
  AcceptData,
  AcceptError,
  AcceptRequest,
  BASIS_NOTE,
  CompareError,
  ComparePreview,
  CompareRequest,
  DecisionRecord,
  DecisionSummary,
  PortalPromise,
  ReasonCategory,
} from './offers';
import type { CustomerMessageProblems, CustomerMessageStale, CustomerMessageView } from './messages';
import type { AppError, AppErrorWith, Result, SettingUpDetails } from './result';
import type { DeskInput, Explanation, Impact, RequestId } from './scheduler';

/** Errors any resolver may return. */
export type CommonError =
  | AppError<'NOT_VISIBLE' | 'NOT_FOUND' | 'NO_PERMISSION' | 'NOT_CONFIGURED' | 'INVALID_INPUT' | 'TOO_LARGE' | 'FAILED'>
  | AppError<'SETTING_UP', SettingUpDetails>;

export type StaleDeskError = AppErrorWith<'STALE', StaleDesk>;

/** What a queue change would move, for a lead to see before deciding (review L1-2). */
export interface WouldMove {
  impacts: Impact[];
  newlyLate: RequestId[];
}

// ---------------------------------------------------------------- get started

/** A service space the admin could set a desk up in. */
export interface ServiceSpace {
  projectId: string;
  projectKey: string;
  name: string;
  /** Already has a desk. */
  deskId: DeskId | null;
}

/** The sample desk is built in short steps so each stays well inside the time limit and can be retried. */
export const SEED_STEPS = ['space', 'team', 'calendar', 'requests', 'steps', 'rush', 'desk'] as const;
export type SeedStepName = (typeof SEED_STEPS)[number];

export const SEED_STEP_LABELS: Readonly<Record<SeedStepName, string>> = {
  space: 'Service space',
  team: 'Teams and reviewers',
  calendar: 'Days off and a holiday',
  requests: 'Sample requests',
  steps: 'Review steps and promised dates',
  rush: 'One rush request',
  desk: 'The desk, on a frozen Monday',
};

export interface SeedStepState {
  name: SeedStepName;
  status: 'todo' | 'done' | 'failed';
  /** How many things this step created. */
  created: number;
  /** Plain words when it failed. */
  problem: string | null;
}

/** Which sample desk "Create sample desk" builds. */
export type SamplePreset = 'legal' | 'it';

/** The sample desks Get started offers, the default first (it is the one the video shows). */
export const SAMPLE_PRESETS: ReadonlyArray<{ id: SamplePreset; title: string; description: string }> = [
  {
    id: 'legal',
    title: 'Legal & privacy review desk',
    description: 'Legal, Privacy, Security and Finance reviewers; contracts, data agreements and an urgent acquisition NDA.',
  },
  {
    id: 'it',
    title: 'IT change desk',
    description: 'Security, Ops, Network and Change Advisory; firewall changes, access requests, a production deploy window and an urgent security patch.',
  },
];

export const isSamplePreset = (value: unknown): value is SamplePreset => SAMPLE_PRESETS.some((preset) => preset.id === value);

export interface SampleDeskState {
  /** Names one run of "Create sample desk"; made up by the caller. */
  runId: string;
  /** The sample desk this run builds. */
  preset: SamplePreset;
  steps: SeedStepState[];
  /** The step the next `seedSampleDesk` call will run; `null` when all are done. */
  nextStep: SeedStepName | null;
  done: boolean;
  /** How many Jira and app objects exist from this run, for "Remove sample data". */
  createdCount: number;
  /** Set once the space exists. */
  projectId: string | null;
  projectKey: string | null;
  deskId: DeskId | null;
  /**
   * Sample requests Jira may have made without confirming it (a lost reply), by title. `madeAgain`
   * is true once a later try made the request (so a copy may now be there twice); false while the
   * step is still to be tried again. A try Jira refused outright made nothing and is not listed. The
   * unconfirmed copy, if Jira made it, has no sample label, never joins the desk, and Remove sample
   * data leaves it alone (it never looks for requests by title). Absent or empty when there is none
   * (Astra's second review, 5.2, and its follow-up).
   */
  unconfirmed?: Array<{ title: string; madeAgain: boolean }>;
}

/**
 * Where a judge is in the sample desk's story (design pass: the first-run checklist on Get started).
 * Each flag comes from real state on the site: a saved comparison, a saved decision, a saved or
 * sent customer message. Only for the sample desk's own requests.
 */
export interface SampleTour {
  projectKey: string | null;
  /** The sample's rush request ("CEO office - Acquisition NDA"), by key. */
  rushKey: string | null;
  /** The rush request's title as it is in Jira, for Get started to name it; absent or `null` when unknown. */
  rushTitle?: string | null;
  /** The first request the rush's newest decision moved, by key; `null` until a decision moved one. */
  movedKey: string | null;
  /** Offers were compared for the rush request. */
  compared: boolean;
  /** A lead accepted an offer for the rush request; `fairest` when it was the fairest place. */
  accepted: 'no' | 'fairest' | 'other';
  /** A message to the customer of any request that decision moved was saved, or sent. */
  message: 'none' | 'drafted' | 'sent';
}

export interface StartState {
  viewer: Viewer;
  /** The viewer holds Administer Jira, so the app can create a space for them. */
  canCreateSpace: boolean;
  spaces: ServiceSpace[];
  /** The sample desk on this site, finished or part-built; `null` if there is none. */
  sample: SampleDeskState | null;
  /** How far the sample desk's story has got; `null` until the sample desk is finished. */
  tour: SampleTour | null;
}

export interface SeedRequest {
  runId: string;
  /** Where the sample goes: a new space the app creates, or one the admin picks. */
  space: { kind: 'create' } | { kind: 'existing'; projectId: string };
  /** Which sample desk; defaults to `legal`. Only a run's first call counts: a run keeps its desk. */
  preset?: SamplePreset;
}

export interface RemoveSampleData {
  /** Call again until `true`. */
  done: boolean;
  removed: number;
  remaining: number;
  /** Things that could not be removed, in plain words. */
  problems: string[];
  /**
   * What Remove leaves on purpose, in plain words, on the call that says `done`: the sample space
   * (the app never deletes a space; a Jira admin can) and any request the sample may have made but
   * couldn't confirm. Absent from older back ends.
   */
  leftBehind?: string[];
}

// ---------------------------------------------------------------- request panel

export type DeskMembership =
  /** In the queue. */
  | 'placed'
  /** New to the desk, waiting for a place. */
  | 'unplaced'
  /** Resolved. */
  | 'done'
  /** Not matched by the desk's queue. */
  | 'outside';

export interface RequestPanelView {
  viewer: Viewer;
  desk: DeskSummary;
  membership: DeskMembership;
  /** `null` when `membership` is `outside`. */
  request: DeskRequestRow | null;
  /** A proposal waiting for the lead, if any. */
  proposal: Proposal | null;
  /** Decisions where this request was the rush request or was moved, newest first. */
  decisions: DecisionRecord[];
  names: NameDirectory;
  /** For the "Ask Rovo" button, shown only when `rovo.isEnabled()` is true. */
  agent: { key: string; name: string };
}

/**
 * The queue's scheduler input, for the live drag preview on the queue page (wave 2, C). Only IDs,
 * steps, days off, holidays and the policy: team and reviewer names are blank and there are no
 * titles, so the page's Frame gets nothing the queue page doesn't already show.
 */
export interface PlanInputView {
  /** Send it back as `expectedRevision` when saving the dragged order. */
  deskRevision: number;
  /** The same input `reorderRequests` measures a new order against. */
  input: DeskInput;
}

/** A date opened up, with names for every ID in it. */
export interface DateExplanation {
  explanation: Explanation;
  names: NameDirectory;
  clock: Clock;
  deskRevision: number;
  basis: typeof BASIS_NOTE;
}

// ---------------------------------------------------------------- the contract

interface Def<Request, Response, ExtraError extends AppError = never> {
  request: Request;
  response: Response;
  error: CommonError | ExtraError;
}

export interface ResolverContract {
  /** Is the app installed and ready? */
  ping: Def<void, { message: string }>;

  // Get started (jira:adminPage)
  getStartState: Def<void, StartState>;
  /** Runs the next step of the sample desk. Call until `done`. Safe to repeat. */
  seedSampleDesk: Def<SeedRequest, SampleDeskState>;
  /** Removes a batch of what the sample desk created. Call until `done`. */
  removeSampleData: Def<void, RemoveSampleData>;
  /** Set up a desk on a space. `queueJql` defaults to the space's open requests. */
  createDesk: Def<{ projectId: string; queueJql?: string }, DeskSummary>;

  // Desk view (jiraServiceManagement:queuePage)
  getDesk: Def<{ projectId: string }, DeskView>;
  /** Read the desk's requests from Jira now: new ones arrive unplaced, resolved ones leave. */
  syncDesk: Def<{ deskId: DeskId }, DeskView>;
  /**
   * The whole queue in its new order. Fails with `STALE` if the desk moved
   * on. A new order that moves anyone's date is recorded as a `reorder`
   * decision and copied onto each moved request, like an accept. When it
   * makes someone newly miss a promise it needs `reason` and
   * `reasonCategory`; without them it fails with `INVALID_INPUT` carrying
   * what would move (review L1-2).
   */
  reorderRequests: Def<
    {
      deskId: DeskId;
      expectedRevision: number;
      order: RequestId[];
      reason?: string;
      reasonCategory?: ReasonCategory;
    },
    { desk: DeskView; decision: DecisionRecord | null },
    StaleDeskError | AppErrorWith<'INVALID_INPUT', WouldMove>
  >;
  /**
   * Put an unplaced request at the bottom of the queue, only when that moves
   * nobody's date. With step owners the bottom is not always harmless
   * (CR-1), so when it would move someone this fails with `INVALID_INPUT`
   * carrying what would move: compare offers instead (review L1-2).
   */
  placeAtBottom: Def<{ deskId: DeskId; requestId: RequestId }, DeskView, AppErrorWith<'INVALID_INPUT', WouldMove>>;
  /** For the live drag preview (wave 2, C): the queue's scheduler input with no names or titles. */
  getPlanInput: Def<{ deskId: DeskId }, PlanInputView>;
  /** `days` counts working days and defaults to 15. */
  getDayGrid: Def<{ deskId: DeskId; from?: IsoDate; days?: number }, DayGrid>;
  /** The promise dashboard (wave 2, D): the record against first promises, its trend, the next four weeks' load, the requests at risk. */
  getDashboard: Def<{ deskId: DeskId }, PromiseDashboard>;
  /** The desks the caller can see as an agent, for the dashboard gadget's picker. Only those: every other desk is left out. */
  listMyDesks: Def<void, DeskChoice[]>;
  /** Open up a date: in the current plan, or under one offer of a preview. */
  explainDate: Def<{ requestId: RequestId; preview?: { previewId: string; offerId: string } }, DateExplanation>;

  // Team, calendar and settings
  getDeskSettings: Def<{ deskId: DeskId }, DeskSettings>;
  /**
   * Apply edits in order, all or nothing. `createdIds[i]` is the ID made by
   * `edits[i]`, or `null`. Pass `expectedRevision` to refuse the edit if the
   * desk moved on.
   */
  editDesk: Def<
    { deskId: DeskId; edits: DeskEdit[]; expectedRevision?: number },
    { revision: number; createdIds: (string | null)[] },
    StaleDeskError
  >;
  /** People to pick as reviewers or leads. */
  searchUsers: Def<{ deskId: DeskId; query: string }, UserOption[]>;

  // Request panel (jira:issuePanel)
  getRequestPanel: Def<{ requestId: RequestId }, RequestPanelView>;
  /** Read the request's text and save a proposal. `ai` needs Forge LLM to be switched on. */
  proposeSteps: Def<{ requestId: RequestId; source: 'parser' | 'ai' }, Proposal>;
  /** Turn a proposal into the request's steps, as proposed or as corrected by the lead. */
  confirmProposal: Def<{ proposalId: string; steps?: StepDraft[] }, { proposal: Proposal; revision: number }>;
  /** Keep the proposal on record as rejected. */
  rejectProposal: Def<{ proposalId: string }, Proposal>;
  compareOffers: Def<CompareRequest, ComparePreview, CompareError>;
  acceptOffer: Def<AcceptRequest, AcceptData, AcceptError>;
  getDecision: Def<{ decisionId: string }, DecisionRecord>;
  /** Newest first. With `requestId`: only decisions that involve that request. */
  listDecisions: Def<{ deskId: DeskId; requestId?: RequestId }, DecisionSummary[]>;

  // Portal promise (jiraServiceManagement:portalRequestDetailPanel)
  /** Takes the key because that is what the portal gives the panel. */
  getPortalPromise: Def<{ requestKey: string }, PortalPromise>;
  /**
   * Dates the customer may pick that keep everyone's promise (wave 2, E). Only for the request's
   * reporter; anyone else gets NOT_VISIBLE, the same as for a request they can't see.
   */
  getSlotOffers: Def<{ requestKey: string }, SlotOffers>;
  /** Pick one offered date. `STALE` (with the dates that work now) when it is no longer safe or the offer expired. */
  pickSlot: Def<{ requestKey: string; token: string }, SlotPicked, AppErrorWith<'STALE', SlotOffers>>;
  /** The customer's pick on this request, for a desk lead (request panel). */
  getSlotPick: Def<{ requestId: RequestId }, SlotPickView>;
  /** Confirm (moves the request only if needed, then sets its promised date) or decline the customer's pick. */
  decideSlotPick: Def<{ requestId: RequestId; decision: SlotDecision; expectedRevision: number; pickId: string }, SlotPickView, AppErrorWith<'STALE', SlotPickView>>;

  // The message to a customer whose request a decision moved (request panel; wave 2, B; CR-4)
  /**
   * The draft for this request and decision: the saved one, or the plain template. `NOT_FOUND`
   * when the decision didn't move this request.
   */
  getCustomerMessage: Def<{ requestId: RequestId; decisionId: string }, CustomerMessageView>;
  /**
   * Save the lead's edited draft. Saved even with problems, which come back in the view; refused
   * with `STALE` once a newer decision has touched the request or the message was sent.
   * `factsKey` is the view's: a draft written from facts that no longer hold is refused with `STALE`
   * and today's view, the lead's words kept aside (final review R-D).
   */
  saveCustomerMessage: Def<{ requestId: RequestId; decisionId: string; text: string; factsKey?: string }, CustomerMessageView, AppErrorWith<'STALE', CustomerMessageStale>>;
  /**
   * Send `text` to the customer as a public comment on the request, as the lead. Checked again
   * first: the decision must still be the newest for this request, the request still visible, and
   * the text free of problems (`INVALID_INPUT` with them). Sent once: a repeat finds the first.
   * `factsKey` is the view's: when the plan has changed since the decision, the send goes only with
   * the key of the facts as they are now, so the lead has read the new ones (final review #6).
   */
  sendCustomerMessage: Def<
    { requestId: RequestId; decisionId: string; text: string; factsKey?: string },
    CustomerMessageView,
    AppErrorWith<'STALE', CustomerMessageStale> | AppErrorWith<'INVALID_INPUT', CustomerMessageProblems>
  >;
}

export type ResolverName = keyof ResolverContract;
export type RequestOf<K extends ResolverName> = ResolverContract[K]['request'];
export type ResponseOf<K extends ResolverName> = ResolverContract[K]['response'];
export type ErrorOf<K extends ResolverName> = ResolverContract[K]['error'];
export type ResultOf<K extends ResolverName> = Result<ResponseOf<K>, ErrorOf<K>>;

/** Who may call a resolver. The server checks this every time and fails closed. */
export type Access =
  /** Any signed-in user of the site. */
  | 'anyone'
  /** A Jira administrator. */
  | 'admin'
  /** An agent in the service space who can browse it. */
  | 'viewer'
  /** One of the desk's leads. */
  | 'lead'
  /** The request's reporter or a participant, in the portal. */
  | 'requester';

/** Every resolver name with who may call it. The single list other code and tests iterate. */
export const RESOLVERS = {
  ping: 'anyone',
  getStartState: 'admin',
  seedSampleDesk: 'admin',
  removeSampleData: 'admin',
  createDesk: 'admin',
  getDesk: 'viewer',
  syncDesk: 'viewer',
  reorderRequests: 'lead',
  placeAtBottom: 'lead',
  getPlanInput: 'lead',
  getDayGrid: 'viewer',
  getDashboard: 'viewer',
  listMyDesks: 'anyone',
  explainDate: 'viewer',
  getDeskSettings: 'viewer',
  editDesk: 'lead',
  searchUsers: 'lead',
  getRequestPanel: 'viewer',
  proposeSteps: 'lead',
  confirmProposal: 'lead',
  rejectProposal: 'lead',
  compareOffers: 'lead',
  acceptOffer: 'lead',
  getDecision: 'viewer',
  listDecisions: 'viewer',
  getPortalPromise: 'requester',
  getSlotOffers: 'requester',
  pickSlot: 'requester',
  getSlotPick: 'lead',
  decideSlotPick: 'lead',
  getCustomerMessage: 'lead',
  saveCustomerMessage: 'lead',
  sendCustomerMessage: 'lead',
} as const satisfies Record<ResolverName, Access>;

export const RESOLVER_NAMES = Object.keys(RESOLVERS) as ResolverName[];

/** The one way a surface talks to the back end. `@forge/bridge` `invoke` and the fakes both fit it. */
export interface Backend {
  invoke<K extends ResolverName>(
    name: K,
    ...payload: RequestOf<K> extends void ? [] : [payload: RequestOf<K>]
  ): Promise<ResultOf<K>>;
}
