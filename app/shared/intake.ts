/**
 * Intake: turning a request's text into review steps.
 *
 * Three routes produce the same thing, a proposal a person confirms: the
 * rule-based parser (`src/intake/parser`, lane L2, pure code), the Rovo agent
 * (`propose-steps`), and Forge LLM if it is approved. Nothing is scheduled
 * from a proposal until a desk lead confirms it.
 */
import type { IsoDateTime } from './dates';
import type { RequestId, ReviewerId, TeamId } from './scheduler';

/** Where a piece of text came from on the Jira request. */
export type SourceRef = { kind: 'summary' } | { kind: 'description' } | { kind: 'comment'; commentId: string };

/** A quoted piece of the request's text: the evidence for a proposed step. */
export interface TextSpan {
  source: SourceRef;
  /** Character offsets into that source's plain text; `end` is exclusive. */
  start: number;
  end: number;
  /** The quoted text itself, so a reader doesn't need the original. */
  text: string;
}

// ---------------------------------------------------------------- the parser (pure)

export interface ParseComment {
  id: string;
  author: string;
  created: IsoDateTime;
  body: string;
}

export interface ParseInput {
  summary: string;
  description: string;
  /** Oldest first. A later comment can correct earlier text. */
  comments: ParseComment[];
  /** Team and reviewer names the desk knows, so "Ana only" can be recognised. */
  teamNames: string[];
  reviewerNames: string[];
}

/** A step as written: names, not IDs. */
export interface ParsedStep {
  team: string;
  /** `null` when the text gives no size. The parser never guesses one. */
  days: number | null;
  /** A named reviewer ("has to be Ana"), or `null`. */
  reviewer: string | null;
  /** The text this step was read from. Never empty. */
  spans: TextSpan[];
}

/** Something the parser saw and could not turn into a step. */
export interface Unread {
  why: 'size-missing' | 'team-unknown' | 'reviewer-unknown' | 'unclear';
  span: TextSpan;
}

export interface ParseResult {
  steps: ParsedStep[];
  /** 0 to 1. Below `PARSER_CONFIDENT` the UI asks the lead to check every step. */
  confidence: number;
  unread: Unread[];
}

export const PARSER_CONFIDENT = 0.8;

/** The function `src/intake/parser` exports. */
export type ParseSteps = (input: ParseInput) => ParseResult;

// ---------------------------------------------------------------- steps and proposals

/** A step as a person enters or confirms it. */
export interface StepDraft {
  team: TeamId | null;
  days: number | null;
  reviewer: ReviewerId | null;
}

export type ProposalSource = 'parser' | 'ai' | 'agent';
export type ProposalStatus = 'pending' | 'confirmed' | 'rejected';

/** How a saved step came to be: typed in by a person, or confirmed from a proposal. */
export type StepSource = 'manual' | ProposalSource;

export interface ProposedStep {
  /** As written, and matched to the desk where a match was found. */
  teamName: string;
  team: TeamId | null;
  days: number | null;
  reviewerName: string | null;
  reviewer: ReviewerId | null;
  /** The text each step came from. A proposed step with no citation is dropped before saving. */
  citations: TextSpan[];
}

export interface Proposal {
  id: string;
  request: RequestId;
  source: ProposalSource;
  status: ProposalStatus;
  steps: ProposedStep[];
  /** The parser's confidence; `null` for the other sources. */
  confidence: number | null;
  unread: Unread[];
  /** Account ID of whoever asked for it. */
  createdBy: string;
  createdAt: IsoDateTime;
  decidedBy: string | null;
  decidedAt: IsoDateTime | null;
}
