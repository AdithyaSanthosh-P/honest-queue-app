/**
 * The app's storage, described as data: every table, its columns and its
 * keys, with the TypeScript type of a row derived from the description.
 *
 * This is the shape the lanes agree on (architecture §6). Lane L4 writes the
 * real migrations from it in `src/store/schema.ts` (T-201); a test there can
 * compare the two. If spike T-005 moves storage off Forge SQL, the rows stay
 * the same and only the adapter changes.
 *
 * The one rule that matters most: `desk_revisions` is the source of truth for
 * order and decisions. It is append-only, and accepting an offer is exactly
 * one insert into it. Two leads accepting at once write the same
 * (`desk_id`, `revision`) and only one insert can succeed.
 */
import type { CheckImpactOutputs } from './automation';
import type { IsoDate, IsoDateTime } from './dates';
import type { DeskEdit, WhatIfEdit } from './desk';
import type { ProposedStep, TextSpan, Unread } from './intake';
import type { DecisionImpact, DecisionRecord, MirrorState } from './offers';
import type { Placement, Policy, RequestId } from './scheduler';

type ColumnKind = 'id' | 'text' | 'int' | 'bool' | 'date' | 'datetime' | 'json';

interface Column<K extends ColumnKind = ColumnKind, N extends boolean = boolean, T = unknown> {
  kind: K;
  nullable: N;
  /** Longest value in characters, for `id` and `text`. */
  max?: number;
  /** Only for `json`: carries the parsed type. Never set at run time. */
  shape?: T;
}

const id = () => ({ kind: 'id', nullable: false, max: 64 }) as const satisfies Column;
const text = (max: number) => ({ kind: 'text', nullable: false, max }) as const satisfies Column;
const int = () => ({ kind: 'int', nullable: false }) as const satisfies Column;
const bool = () => ({ kind: 'bool', nullable: false }) as const satisfies Column;
const date = () => ({ kind: 'date', nullable: false }) as const satisfies Column;
const datetime = () => ({ kind: 'datetime', nullable: false }) as const satisfies Column;
const json = <T>(): Column<'json', false, T> => ({ kind: 'json', nullable: false });
const optional = <K extends ColumnKind, T>(column: Column<K, false, T>): Column<K, true, T> => ({
  ...column,
  nullable: true,
});

interface Table {
  columns: Record<string, Column>;
  primaryKey: readonly string[];
  unique?: readonly (readonly string[])[];
  indexes?: readonly (readonly string[])[];
  /** Rows are only ever inserted. */
  appendOnly?: boolean;
}

/** The work still to do on one Jira request after a decision is saved. */
export interface MirrorWork {
  requestId: RequestId;
  role: 'rush' | 'moved';
}

/** What happened in one desk revision. */
export type RevisionKind = 'created' | 'accept' | 'reorder' | 'place' | 'edit' | 'sync' | 'roll-forward';

export const SCHEMA = {
  desks: {
    columns: {
      desk_id: id(),
      project_id: text(32),
      project_key: text(32),
      queue_jql: text(2000),
      clock_mode: text(8),
      frozen_today: optional(date()),
      /** The planning rules, plus the desk's IANA time zone (T-209; no migration: the column is JSON). */
      policy_json: json<Policy & { timeZone?: string }>(),
      /**
       * The highest revision whose effects are already applied to the read
       * tables (requests, steps, calendar, decisions). It is **not** the
       * current revision: that is always MAX(revision) in `desk_revisions`.
       * Before any read, revisions above it are applied from their
       * `edits_json` / `order_json` / `decision_json`, so a function cut off
       * right after the revision insert leaves nothing half-done (review L1-9).
       */
      projected_revision: int(),
      anchor_date: date(),
      needs_sync: bool(),
      is_sample: bool(),
      leads_json: json<string[]>(),
      last_synced_at: optional(datetime()),
      created_at: datetime(),
    },
    primaryKey: ['desk_id'],
    unique: [['project_id']],
  },
  teams: {
    columns: { team_id: id(), desk_id: id(), name: text(80), sort: int() },
    primaryKey: ['team_id'],
    indexes: [['desk_id']],
  },
  reviewers: {
    columns: {
      reviewer_id: id(),
      desk_id: id(),
      team_id: id(),
      display_name: text(120),
      account_id: optional(text(128)),
      /** Listed order within the team: lowest is offered work first. */
      sort: int(),
    },
    primaryKey: ['reviewer_id'],
    indexes: [['desk_id']],
  },
  absences: {
    columns: {
      absence_id: id(),
      desk_id: id(),
      reviewer_id: id(),
      from_date: date(),
      to_date: date(),
      note: optional(text(200)),
    },
    primaryKey: ['absence_id'],
    indexes: [['desk_id']],
  },
  holidays: {
    columns: { holiday_id: id(), desk_id: id(), holiday_date: date(), name: text(120) },
    primaryKey: ['holiday_id'],
    unique: [['desk_id', 'holiday_date']],
  },
  requests: {
    columns: {
      desk_id: id(),
      issue_id: text(32),
      issue_key: text(64),
      title: text(255),
      state: text(12),
      promised_date: optional(date()),
      promise_source: optional(text(16)),
      inputs_confirmed: bool(),
      /** The Jira `updated` value last seen, so repeated events are ignored. */
      jira_updated: optional(text(40)),
    },
    primaryKey: ['desk_id', 'issue_id'],
    indexes: [['issue_key']],
  },
  steps: {
    columns: {
      desk_id: id(),
      issue_id: text(32),
      seq: int(),
      team_id: optional(id()),
      days_total: optional(int()),
      days_remaining: optional(int()),
      named_reviewer_id: optional(id()),
      owner_reviewer_id: optional(id()),
      source: text(8),
      citations_json: json<TextSpan[]>(),
    },
    primaryKey: ['desk_id', 'issue_id', 'seq'],
  },
  proposals: {
    columns: {
      proposal_id: id(),
      desk_id: id(),
      issue_id: text(32),
      source: text(8),
      status: text(12),
      steps_json: json<ProposedStep[]>(),
      /** The parser's confidence as a whole-number percentage, 0 to 100 (review L1-11); `null` for other sources. */
      confidence_pct: optional(int()),
      unread_json: json<Unread[]>(),
      created_by: text(128),
      created_at: datetime(),
      decided_by: optional(text(128)),
      decided_at: optional(datetime()),
    },
    primaryKey: ['proposal_id'],
    indexes: [['desk_id', 'issue_id']],
  },
  previews: {
    columns: {
      preview_id: id(),
      desk_id: id(),
      issue_id: text(32),
      desk_revision: int(),
      jira_fingerprint: text(64),
      /** When Jira was read for the fingerprint (review L1-6). */
      observed_at: datetime(),
      effective_date: date(),
      placements_json: json<Placement[]>(),
      what_if_json: json<WhatIfEdit[]>(),
      created_by: text(128),
      created_at: datetime(),
      expires_at: datetime(),
    },
    primaryKey: ['preview_id'],
  },
  desk_revisions: {
    columns: {
      desk_id: id(),
      revision: int(),
      kind: text(16),
      /** The whole queue after this revision, first to be served first. */
      order_json: json<RequestId[]>(),
      /** Set when `kind` is `accept`: the full record, impacts included. */
      decision_json: optional(json<DecisionRecord>()),
      impacts_json: optional(json<DecisionImpact[]>()),
      /** The Jira writes this decision still owes. Read by the mirror consumer and by recovery. */
      mirror_pending_json: optional(json<MirrorWork[]>()),
      /** Input edits made in this revision (an edit, or what-if edits saved with a decision). */
      edits_json: optional(json<DeskEdit[]>()),
      /** The caller's retry ID for an accept. Unique per desk, so a retry finds the first result. */
      retry_id: optional(text(64)),
      /**
       * A hash of what the retry ID was first used for: preview, offer,
       * place, reason, category and caller. A retry with different contents
       * is refused (review L1-4). On a duplicate-key error the accept reads
       * this row back and returns it as a replay.
       */
      retry_hash: optional(text(64)),
      anchor_date: date(),
      actor_account_id: text(128),
      created_at: datetime(),
    },
    primaryKey: ['desk_id', 'revision'],
    unique: [['desk_id', 'retry_id']],
    appendOnly: true,
  },
  decisions: {
    columns: {
      decision_id: id(),
      desk_id: id(),
      revision: int(),
      kind: text(8),
      /** `null` for a `reorder` (review L1-2). */
      rush_issue_id: optional(text(32)),
      rush_issue_key: optional(text(64)),
      outcome: optional(text(16)),
      reason_category: optional(text(32)),
      approved_by: text(128),
      approved_at: datetime(),
      moved_count: int(),
      newly_late_count: int(),
    },
    primaryKey: ['decision_id'],
    indexes: [['desk_id', 'approved_at'], ['rush_issue_id']],
  },
  decision_impacts: {
    columns: {
      decision_id: id(),
      issue_id: text(32),
      issue_key: text(64),
      finish_before: optional(date()),
      finish_after: optional(date()),
      promised_date: optional(date()),
      late_before: optional(bool()),
      late_after: optional(bool()),
      newly_late: bool(),
    },
    primaryKey: ['decision_id', 'issue_id'],
    indexes: [['issue_id']],
  },
  mirror_status: {
    columns: {
      decision_id: id(),
      issue_id: text(32),
      /** The desk revision of the decision; the property write is skipped when Jira already holds a newer one (review L1-7). */
      desk_revision: int(),
      property_state: text(8),
      note_state: text(8),
      attempts: int(),
      problem: optional(text(500)),
      updated_at: datetime(),
    },
    primaryKey: ['decision_id', 'issue_id'],
  },
  audit_log: {
    columns: {
      audit_id: id(),
      desk_id: id(),
      revision: int(),
      actor_account_id: text(128),
      at: datetime(),
      kind: text(32),
      payload_json: json<DeskEdit | { order: RequestId[] }>(),
    },
    primaryKey: ['audit_id'],
    indexes: [['desk_id', 'at']],
    appendOnly: true,
  },
  seed_registry: {
    columns: {
      registry_id: id(),
      run_id: text(64),
      step: text(16),
      /** What was created: `project`, `issue`, `desk`, and so on. */
      object_kind: text(24),
      object_id: text(128),
      created_at: datetime(),
      removed_at: optional(datetime()),
    },
    primaryKey: ['registry_id'],
    indexes: [['run_id']],
  },
  /**
   * The message to the customer of one request one decision moved (wave 2, feature B; CR-4): the
   * draft as it stands, and whether it was sent as a public comment. Added by migration v003.
   */
  customer_messages: {
    columns: {
      decision_id: id(),
      issue_id: text(32),
      desk_id: id(),
      draft_text: text(2000),
      /** `template`, `rovo` or `lead`. */
      draft_source: text(8),
      draft_by: text(128),
      draft_at: datetime(),
      /** `not-sent`, `sending`, `sent` or `failed`. */
      send_state: text(8),
      /** Every send attempt moves this on by one; a send claims the row only at the count it read. */
      send_attempts: int(),
      /**
       * The key of the facts the draft was written for (16 hex characters), so a draft is shown
       * again only while they hold (final review R-D). Rows from before held the sent comment's
       * reference (`HQ-1A2B3C4D`), which is always worked out again, never read from here.
       */
      send_marker: optional(text(16)),
      /** What was sent, reference line included. */
      sent_text: optional(text(2200)),
      sent_by: optional(text(128)),
      sent_by_name: optional(text(255)),
      sent_at: optional(datetime()),
      comment_id: optional(text(32)),
      problem: optional(text(500)),
      updated_at: datetime(),
    },
    primaryKey: ['decision_id', 'issue_id'],
    indexes: [['issue_id']],
  },
  /**
   * The Automation action's answers, reused for 10 minutes per input so a rule that fires on every
   * update doesn't redo the work (wave 2, J). Counts and dates only, like the action's output; one
   * row per request at a time. Added by migration v004.
   */
  automation_results: {
    columns: {
      issue_id: text(32),
      /** What the answer depends on: the desk's revision, Jira's due date and the day. */
      fingerprint: text(64),
      result_json: json<CheckImpactOutputs>(),
      created_at: datetime(),
      expires_at: datetime(),
    },
    primaryKey: ['issue_id', 'fingerprint'],
    indexes: [['expires_at']],
  },
  /**
   * Each request's promise history on a desk, for the promise dashboard (wave 2, D): the first
   * promised date the desk saw and the day it was resolved, recorded by the issue trigger as they
   * happen. "Kept" is measured against the first promise. Added by migration v005.
   */
  promise_ledger: {
    columns: {
      desk_id: id(),
      issue_id: text(32),
      /** The first promised date the desk saw; null when the request never had one. */
      first_promised: optional(date()),
      /** The day it was resolved, in the desk's time zone; null while open. */
      resolved_on: optional(date()),
      updated_at: datetime(),
    },
    primaryKey: ['desk_id', 'issue_id'],
    indexes: [['issue_id']],
  },
  /**
   * Dates offered to a request's reporter in the portal (wave 2, E), one row per date. The token is
   * random (128 bits), single-use and expires; the row keeps the place the date came from so the
   * customer never sees it. Added by migration v007.
   */
  slot_offers: {
    columns: {
      token: text(32),
      /** Rows offered together share a list, so a rate-limited call can show the last list again. */
      list_id: text(32),
      issue_id: text(32),
      desk_id: id(),
      account_id: text(128),
      desk_revision: int(),
      position: int(),
      date: date(),
      created_at: datetime(),
      expires_at: datetime(),
      used_at: optional(datetime()),
    },
    primaryKey: ['token'],
    indexes: [['issue_id'], ['expires_at']],
  },
  /**
   * The customer's pick for a request: one row per request, so of two picks the first insert wins.
   * `pending` until a desk lead confirms or declines; after a decline the customer may pick again.
   * Added by migration v007.
   */
  slot_picks: {
    columns: {
      issue_id: text(32),
      desk_id: id(),
      account_id: text(128),
      date: date(),
      position: int(),
      /** `pending`, `confirming` (a lead's confirm holds it), `confirmed` or `declined` (also: void, its desk no longer holds the request). */
      state: text(10),
      picked_at: datetime(),
      decided_by: optional(text(128)),
      decided_at: optional(datetime()),
    },
    primaryKey: ['issue_id'],
    indexes: [['desk_id']],
  },
  /**
   * Earlier drafts of a customer message (coord's review of B, item 7): when Rovo's draft replaces
   * one a desk lead edited, the lead's text is kept here, so it can be put back after the panel is
   * closed. The app only adds rows, but it is a working table, not append-only: Remove sample data
   * clears a sample's draft text by issue (coord, 14 Dec). Added by migration v006.
   */
  customer_message_drafts: {
    columns: {
      draft_id: id(),
      decision_id: id(),
      issue_id: text(32),
      /** `lead` or `rovo`: who wrote the kept text. */
      source: text(8),
      draft_text: text(2000),
      saved_by: text(128),
      /** When that text was saved as the draft. */
      saved_at: datetime(),
      /** When it was replaced. */
      replaced_at: datetime(),
    },
    primaryKey: ['draft_id'],
    indexes: [['decision_id', 'issue_id']],
  },
} as const satisfies Record<string, Table>;

export type TableName = keyof typeof SCHEMA;
export const TABLE_NAMES = Object.keys(SCHEMA) as TableName[];

type ValueOf<C> = C extends Column<infer K, infer N, infer T>
  ? (K extends 'json' ? T : K extends 'int' ? number : K extends 'bool' ? boolean : string) | (N extends true ? null : never)
  : never;

/** One row of a table, with JSON columns already parsed. Dates are `IsoDate`, times `IsoDateTime`, both text. */
export type Row<T extends TableName> = { -readonly [C in keyof (typeof SCHEMA)[T]['columns']]: ValueOf<(typeof SCHEMA)[T]['columns'][C]> };

/** Text columns that only ever hold one of a fixed set of values. */
export interface ColumnValues {
  'desks.clock_mode': 'real' | 'frozen';
  'requests.state': 'open' | 'unplaced' | 'done';
  'requests.promise_source': 'jira-due-date' | 'manual';
  'steps.source': 'manual' | 'parser' | 'ai' | 'agent';
  'proposals.source': 'parser' | 'ai' | 'agent';
  'proposals.status': 'pending' | 'confirmed' | 'rejected';
  'desk_revisions.kind': RevisionKind;
  'decisions.kind': 'accept' | 'reorder';
  'mirror_status.property_state': MirrorState;
  'mirror_status.note_state': MirrorState;
}

/** For readers of this file: the two text types used for every date and time column. */
export type DateColumn = IsoDate;
export type DateTimeColumn = IsoDateTime;
