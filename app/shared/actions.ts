/**
 * The tools the Rovo agent and outside MCP clients can call: their keys,
 * inputs and replies. `manifest.yml` declares each one as an `action` module
 * with exactly these keys, verbs and inputs (a test compares the two), and
 * `src/handlers/actions.ts` (lane L5) implements them over the same services
 * the resolvers use.
 *
 * Tool inputs can only be text, numbers and true/false, so requests are named
 * by their Jira key and lists are written as text.
 */
import type { IsoDate, IsoDateTime } from './dates';
import type { Clock } from './desk';
import type { BASIS_NOTE, ReasonCategory } from './offers';
import type { ErrorCode } from './result';
import type { DateStatus, OfferOutcome } from './scheduler';

export type ActionVerb = 'GET' | 'CREATE' | 'UPDATE' | 'DELETE' | 'TRIGGER';
export type ActionInputType = 'string' | 'integer' | 'number' | 'boolean';

export interface ActionInputDef {
  title: string;
  type: ActionInputType;
  required: boolean;
  description: string;
}

/** `forge lint` refuses a tool description longer than this (found in T-003; the docs don't say). */
export const ACTION_DESCRIPTION_MAX = 255;

export interface ActionDef {
  /** The `action` module key. */
  key: string;
  name: string;
  verb: ActionVerb;
  /** What the agent reads to decide when to call the tool. At most `ACTION_DESCRIPTION_MAX` characters. */
  description: string;
  inputs: Readonly<Record<string, ActionInputDef>>;
  /** Listed under `rovo:mcp` `tools`. Only read-only tools are. */
  mcp: boolean;
}

export const ACTIONS = {
  'compare-offers': {
    key: 'compare-offers',
    name: 'Compare offers for a rush request',
    verb: 'GET',
    description:
      "Shows what taking a rush request at different places in a review desk's queue does to every other request: who finishes later, who misses their promised date, and the day-by-day reason. Fixed rules, recorded inputs. Changes nothing.",
    inputs: {
      requestKey: {
        title: 'Rush request key',
        type: 'string',
        required: true,
        description: 'The Jira key of the rush request, for example DESK-42.',
      },
      offers: {
        title: 'Offers to compare',
        type: 'string',
        required: false,
        description:
          'Comma-separated places to try: top, bottom, no-new-missed-promises (the highest place where nobody newly misses a promised date), fairest (every place tried; the one with the fewest missed promises, then the fewest days late), defer (not now), before:KEY or after:KEY. Leave empty for top, no-new-missed-promises, fairest and defer.',
      },
    },
    mcp: true,
  },
  'explain-date': {
    key: 'explain-date',
    name: "Explain a request's date",
    verb: 'GET',
    description:
      "Explains one request's earliest finish date on a review desk: its review steps in order, who can do each, who works on it each day, and for each day it waits, who was away or busy with what. Fixed rules, recorded inputs. Changes nothing.",
    inputs: {
      requestKey: {
        title: 'Request key',
        type: 'string',
        required: true,
        description: 'The Jira key of the request, for example DESK-17.',
      },
    },
    mcp: true,
  },
  'get-decision': {
    key: 'get-decision',
    name: 'Get the decision record for a request',
    verb: 'GET',
    description:
      "Returns the approved decisions that involve one request, newest first: which rush request was taken and where, who approved it, when and why, and every request that moved with its dates before and after. Reads the saved record. Changes nothing.",
    inputs: {
      requestKey: {
        title: 'Request key',
        type: 'string',
        required: true,
        description: 'The Jira key of the rush request or of a request that moved.',
      },
    },
    mcp: true,
  },
  'list-desk': {
    key: 'list-desk',
    name: 'List a review desk',
    verb: 'GET',
    description:
      "Lists a review desk's queue in order: each request's key, title, earliest finish date, promised date and whether it is late, plus new requests with no place in the queue yet. Fixed rules, recorded inputs. Changes nothing.",
    inputs: {
      spaceKey: {
        title: 'Service space key',
        type: 'string',
        required: true,
        description: 'The key of the Jira Service Management space the desk belongs to, for example DESK.',
      },
    },
    mcp: true,
  },
  'promise-stats': {
    key: 'promise-stats',
    name: "A review desk's promise record",
    verb: 'GET',
    description:
      "How well a review desk keeps its promises: the share resolved by the date first promised over 12 weeks, with the weekly trend, the requests at risk now, and each reviewer's load for the next four weeks. Fixed rules, recorded data. Changes nothing.",
    inputs: {
      spaceKey: {
        title: 'Service space key',
        type: 'string',
        required: true,
        description: 'The key of the Jira Service Management space the desk belongs to, for example DESK.',
      },
    },
    mcp: true,
  },
  'propose-steps': {
    key: 'propose-steps',
    name: 'Propose review steps for a request',
    verb: 'UPDATE',
    description:
      "Saves proposed review steps for one request, each with the text it was read from. It only saves a proposal: nothing is scheduled until a desk lead confirms it in the request's Honest Queue panel. Never use it to accept an offer or change a date.",
    inputs: {
      requestKey: {
        title: 'Request key',
        type: 'string',
        required: true,
        description: 'The Jira key of the request the steps are for.',
      },
      steps: {
        title: 'Steps',
        type: 'string',
        required: true,
        description:
          'A JSON list of steps in order. Each step is an object with "team" (name), "days" (whole working days), optionally "reviewer" (the one person who must do it), "quote" (the exact words from the request this step was read from, required; a quote that is not in that text is refused) and optionally "commentId" (the comment the quote is in; leave out if it is in the description). Example: [{"team":"Legal","days":2,"reviewer":"Ana","quote":"has to be Ana for the legal part","commentId":"10042"},{"team":"Privacy","days":1,"quote":"then Privacy 1 day"}]',
      },
    },
    mcp: false,
  },
  'save-customer-draft': {
    key: 'save-customer-draft',
    name: 'Save a draft message to a customer',
    verb: 'UPDATE',
    description:
      "Saves a draft message to the customer of one request that an approved decision moved, for a desk lead to review. It never sends anything: the lead edits and sends it from the request's Honest Queue panel.",
    inputs: {
      requestKey: {
        title: 'Request key',
        type: 'string',
        required: true,
        description: 'The Jira key of the request whose customer the message is for, for example DESK-4.',
      },
      decisionId: {
        title: 'Decision ID',
        type: 'string',
        required: true,
        description: 'The ID of the approved decision that moved the request, as given in the request to draft the message.',
      },
      message: {
        title: 'Message',
        type: 'string',
        required: true,
        description:
          'The draft, in plain words, at most 2,000 characters. Use only the facts given for this customer: no other request, customer, reviewer or date.',
      },
    },
    mcp: false,
  },
} as const satisfies Record<string, ActionDef>;

export type ActionKey = keyof typeof ACTIONS;
export const ACTION_KEYS = Object.keys(ACTIONS) as ActionKey[];
/** The tools exposed through `rovo:mcp`. */
export const MCP_TOOL_KEYS = ACTION_KEYS.filter((key) => ACTIONS[key].mcp);

/** Manifest keys of the Rovo modules, for code that needs to name them. */
export const ROVO_AGENT_KEY = 'hq-agent';
export const ROVO_AGENT_NAME = 'Honest Queue';
export const ROVO_MCP_KEY = 'hq-mcp';
export const ROVO_SKILL_KEY = 'rush-request-triage';

// ---------------------------------------------------------------- payloads

export interface ActionPayloads {
  'compare-offers': { requestKey: string; offers?: string };
  'explain-date': { requestKey: string };
  'get-decision': { requestKey: string };
  'list-desk': { spaceKey: string };
  'promise-stats': { spaceKey: string };
  'propose-steps': { requestKey: string; steps: string };
  'save-customer-draft': { requestKey: string; decisionId: string; message: string };
}

/** A place in the queue as a tool caller writes it. Request keys, not IDs. */
export type ToolPlacement =
  | { kind: 'top' }
  | { kind: 'bottom' }
  | { kind: 'no-new-missed-promises' }
  | { kind: 'fairest' }
  | { kind: 'defer' }
  | { kind: 'before'; requestKey: string }
  | { kind: 'after'; requestKey: string };

export type Parsed<T> = { ok: true; value: T } | { ok: false; problem: string };

const KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;

/** Reads the `offers` input of `compare-offers`. Empty or missing means "use the defaults". */
export function parseOfferList(text: string | undefined): Parsed<ToolPlacement[]> {
  const parts = (text ?? '')
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const placements: ToolPlacement[] = [];
  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === 'top' || lower === 'bottom' || lower === 'defer' || lower === 'fairest') {
      placements.push({ kind: lower });
    } else if (lower === 'no-new-missed-promises') {
      placements.push({ kind: 'no-new-missed-promises' });
    } else if (lower.startsWith('before:') || lower.startsWith('after:')) {
      const requestKey = part.slice(part.indexOf(':') + 1).trim().toUpperCase();
      if (!KEY_PATTERN.test(requestKey)) {
        return { ok: false, problem: `"${part}" doesn't name a request. Write it like before:DESK-12.` };
      }
      placements.push({ kind: lower.startsWith('before:') ? 'before' : 'after', requestKey });
    } else {
      return {
        ok: false,
        problem: `"${part}" isn't an offer. Use top, bottom, no-new-missed-promises, fairest, defer, before:KEY or after:KEY.`,
      };
    }
  }
  return { ok: true, value: placements };
}

/** One step as a tool caller proposes it. */
export interface ToolProposedStep {
  team: string;
  days: number | null;
  reviewer: string | null;
  quote: string;
  commentId: string | null;
}

/** Reads the `steps` input of `propose-steps`. A step with no quote is refused, not saved without evidence. */
export function parseProposedSteps(text: string): Parsed<ToolProposedStep[]> {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, problem: 'The steps must be a JSON list.' };
  }
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, problem: 'The steps must be a JSON list with at least one step.' };
  }
  const steps: ToolProposedStep[] = [];
  for (const [index, item] of raw.entries()) {
    const label = `Step ${index + 1}`;
    if (typeof item !== 'object' || item === null) return { ok: false, problem: `${label} must be an object.` };
    const { team, days, reviewer, quote, commentId } = item as Record<string, unknown>;
    if (typeof team !== 'string' || team.trim() === '') return { ok: false, problem: `${label} needs a team.` };
    if (days !== undefined && days !== null && (typeof days !== 'number' || !Number.isInteger(days) || days < 1)) {
      return { ok: false, problem: `${label}: days must be a whole number of working days, 1 or more.` };
    }
    if (typeof quote !== 'string' || quote.trim() === '') {
      return { ok: false, problem: `${label} needs a quote: the exact words from the request it was read from.` };
    }
    const commentGiven = commentId !== undefined && commentId !== null;
    if (commentGiven && !((typeof commentId === 'string' && commentId.trim() !== '') || (typeof commentId === 'number' && Number.isFinite(commentId)))) {
      return { ok: false, problem: `${label}: commentId must be the comment's ID, or be left out when the quote is in the description.` };
    }
    steps.push({
      team: team.trim(),
      days: typeof days === 'number' ? days : null,
      reviewer: typeof reviewer === 'string' && reviewer.trim() !== '' ? reviewer.trim() : null,
      quote: quote.trim(),
      commentId: commentGiven ? String(commentId).trim() : null,
    });
  }
  return { ok: true, value: steps };
}

// ---------------------------------------------------------------- replies

/** Carried by every successful tool reply. */
export interface ToolMeta {
  /** One or two plain sentences an agent can repeat as they are. */
  summary: string;
  /** The desk revision the answer was computed on. */
  deskRevision: number;
  clock: Clock;
  basis: typeof BASIS_NOTE;
}

/** How every tool reports a failure. `message` is plain words for the person asking. */
export interface ToolError {
  error: { code: ErrorCode; message: string };
}

export interface ToolRequestLine {
  key: string;
  title: string;
  earliestFinish: IsoDate | null;
  promisedDate: IsoDate | null;
  late: boolean | null;
  status: DateStatus;
  /** Plain words when there is no date or it is uncertain; otherwise `null`. */
  note: string | null;
  /**
   * `list-desk` only: its place in the queue, from 1; `null` for a request with no place yet. The
   * queue is listed in this order, which is not finish-date order (on site, 13 Dec).
   */
  position?: number | null;
}

export interface ToolMove {
  key: string;
  title: string;
  finishBefore: IsoDate | null;
  finishAfter: IsoDate | null;
  promisedDate: IsoDate | null;
  newlyLate: boolean;
  workingDaysLater: number;
  /**
   * Whether its new finish date is sure (nothing it waits on lacks a date); `null` when the record
   * doesn't say, as in a decision saved before this was kept (Astra's third review, 5.3 #3).
   */
  dateSure: boolean | null;
  /** The first day its plan changes and why, in plain words. */
  why: string | null;
}

export interface ToolOffer {
  /** Plain words: "At the top of the queue", "Just after DESK-12". */
  offer: string;
  outcome: OfferOutcome;
  /** Place in the queue, 1 first; `null` unless placed. */
  place: number | null;
  rushFinish: IsoDate | null;
  rushLate: boolean | null;
  moved: ToolMove[];
  newlyLateKeys: string[];
  /** Only for the fairest offer: "Fairest place: 3rd. Nobody newly late." and how it was found. */
  fairest?: { headline: string; detail: string };
  /** Only when a search stopped at its time limit: how far it got. */
  note?: string;
}

export interface ToolDayLine {
  date: IsoDate;
  worked: boolean;
  /** "Ana works on it." or "Waits: Maya is away." */
  what: string;
}

export interface ToolExplainedStep {
  team: string;
  days: number | null;
  /** Who may do it, in the order they are offered work. */
  canBeDoneBy: string[];
  /** The one reviewer who must do it, when the step names one; otherwise `null`. */
  only: string | null;
  start: IsoDate | null;
  finish: IsoDate | null;
  /** One line per working day: who works on it, or why it waits. */
  timeline: ToolDayLine[];
}

export interface ToolDecision {
  decisionId: string;
  /** `null` when the decision was a reorder, not a rush request. */
  rushKey: string | null;
  rushTitle: string | null;
  /** Plain words: where the rush request was taken, or that it was deferred. */
  chosen: string;
  approvedBy: string;
  approvedAt: IsoDateTime;
  reason: string;
  reasonCategory: ReasonCategory | null;
  moved: ToolMove[];
  /**
   * Every offer the desk lead had on the table when they approved, in the order they were compared,
   * the chosen one marked. Empty for a reorder. Always set by the live tool (final review, A3).
   */
  considered?: ToolConsideredOffer[];
  /**
   * Why this place, in plain words, from the saved record alone: where the rush request finishes and
   * whether anyone newly misses a promise, what the other places would have done, and how many other
   * requests still moved. Names no request. `null` for a reorder. Always set by the live tool.
   */
  whyThisPlace?: string | null;
}

/** One offer that was on the table for a decision, as saved with it (final review, A3). */
export interface ToolConsideredOffer {
  /** Plain words, as `chosen`: where the rush request would have gone. */
  offer: string;
  /** Its place in the queue, counting from 1; `null` for "not now" or when no place was found. */
  place: number | null;
  outcome: OfferOutcome;
  /** When the rush request would have finished; `null` when it had no place. */
  rushFinish: IsoDate | null;
  /**
   * Whether that date was sure (nothing it waited on lacked a date); `null` when it had no date or
   * the record doesn't say, as in a decision saved before this was kept (Astra's third review, 5.3 #3).
   */
  rushDateSure: boolean | null;
  /** How many existing requests would have moved. */
  movedCount: number;
  /** How many existing requests would have newly missed their promised date. */
  newlyLateCount: number;
  chosen: boolean;
}

export interface ActionData {
  'compare-offers': { rush: ToolRequestLine; offers: ToolOffer[] };
  'explain-date': { request: ToolRequestLine; steps: ToolExplainedStep[] };
  'get-decision': { requestKey: string; decisions: ToolDecision[] };
  'list-desk': {
    spaceKey: string;
    queue: ToolRequestLine[];
    unplaced: ToolRequestLine[];
    /**
     * Set when the desk's first read of Jira failed: the lists are not the desk's queue, and the
     * summary says so instead of counting late requests (Astra's second review, section 9).
     */
    readProblem?: string;
  };
  'promise-stats': {
    spaceKey: string;
    /** Kept against the date FIRST promised (moving a due date never turns a miss into a keep), over 12 weeks. */
    record:
      | { state: 'ready'; percentKept: number; kept: number; missed: number; since: IsoDate }
      | { state: 'not-enough-history'; resolved: number; needed: number };
    /** The sample desk's record is made-up sample history. */
    sampleHistory: boolean;
    /** Oldest week first, this week last. `percentKept` is `null` for a week with nothing resolved. */
    trend: { weekOf: IsoDate; resolved: number; kept: number; percentKept: number | null }[];
    /** Most urgent first. A request the caller can't open shows no key or title. */
    atRisk: { key: string; title: string; reason: string; promisedDate: IsoDate; earliestFinish: IsoDate | null; note: string }[];
    /** The reviewer with the most of their available days booked over the four weeks; `null` when nobody has any. */
    busiest: { reviewer: string; booked: number; available: number } | null;
    /** Each reviewer, week by week: days of planned work out of the days they are in. */
    load: { reviewer: string; weeks: { from: IsoDate; label: string; booked: number; available: number }[] }[];
  };
  'propose-steps': {
    proposalId: string;
    status: 'pending';
    steps: { team: string; days: number | null; reviewer: string | null; quote: string }[];
    /** Always says a desk lead must confirm before anything is scheduled. */
    next: string;
  };
  'save-customer-draft': {
    requestKey: string;
    decisionId: string;
    saved: true;
    /**
     * What the lead must fix before it can be sent, in words that repeat nothing found (another
     * request, a reviewer, the lead's reason, a date the plan didn't give). Empty when clean.
     */
    problems: string[];
    /** Always says nothing was sent and the lead sends it from the panel. */
    next: string;
  };
}

export type ActionReply<K extends ActionKey> = (ActionData[K] & ToolMeta) | ToolError;

export function isToolError(reply: unknown): reply is ToolError {
  return typeof reply === 'object' && reply !== null && 'error' in reply;
}

export const CUSTOMER_DRAFT_NEXT_STEP =
  "Saved as a draft. Nothing was sent: the desk lead reviews it and sends it from the request's Honest Queue panel.";

export const PROPOSAL_NEXT_STEP =
  "Saved as a proposal. A desk lead must confirm it in the request's Honest Queue panel before it is used.";
