/**
 * Intake proposals (plan T-207): suggested review steps a desk lead confirms or rejects.
 *
 *  - proposeSteps reads the request's text from Jira as the user (summary, description, the newest
 *    comments), runs the fixed-rule parser (`src/intake/parser`), matches team and reviewer names to
 *    the desk, keeps only steps that cite the text, and saves a pending proposal. Nothing is
 *    scheduled from it. Suggestions by AI are off: this app does not use Forge LLM (U-4).
 *  - createProposal saves one from another route (the Rovo agent's action, L5).
 *  - confirmProposal claims the pending proposal first (so two screens can't both confirm it), then
 *    saves the steps in one desk revision that records where each step came from and its citations;
 *    if the desk refuses the steps, the proposal goes back to pending.
 *  - rejectProposal keeps the record as rejected.
 */
import { createHash } from "node:crypto";
import {
  err,
  ok,
  type Caller,
  type ResolverName,
  type ServiceTable,
} from "../../../shared";
import type {
  ProposalSource,
  Proposal,
  ProposedStep,
  StepDraft,
  TextSpan,
} from "../../../shared/intake";
import type { Row } from "../../../shared/schema";
import { readIssueText } from "../../jira/adapters";
import { toAppError, type JiraClient } from "../../jira/client";
import { parseSteps } from "../../intake/parser";
import { revisions } from "../../store/revisions";
import type { Tables } from "../../store/tables";
import { applyChange, orderAfter, type DeskChange } from "../desk/changes";
import { deskOfIssue } from "../desk/membership";
import {
  advancedTo,
  EditProblem,
  planDay,
  todayIn,
  type DeskState,
} from "../desk/model";
import { storeGated } from "../desk/service";
import {
  appendRevision,
  loadDesk,
  rowBytes,
  type DeskTables,
} from "../desk/store";
import { jiraVisibility, type Visibility } from "../access";
import { proposalOf, visibleToViewer } from "./proposals";

export { pendingProposals, proposalOf } from "./proposals";

export type IntakeTables = DeskTables & Pick<Tables, "proposals">;

export interface IntakeDeps {
  tables: IntakeTables;
  jira: JiraClient;
  now(): string;
  newId(prefix: string): string;
  /** Which requests the caller can open in Jira; by default Jira's own answer, asked as the caller. */
  visibility?: Visibility;
}

const NO_DESK = "This request is not on a review desk.";
const NOT_OPENABLE =
  "You can't open this request in Jira, so its suggestion isn't shown and nothing was changed.";
const STEPS_NOT_SHOWN =
  "Some steps in this suggestion come from comments Jira doesn't show you, so nothing was confirmed. Choose Change first to confirm only the steps you can see.";
const AI_OFF =
  'Suggestions by AI are switched off for this app. Use "Read the request" instead.';

/** The retry ID of the desk revision that saves a proposal's steps: one per proposal. */
const retryIdOf = (row: Row<"proposals">): string =>
  `proposal:${row.proposal_id}`.slice(0, 64);

/** Which steps were confirmed, so a retry with different steps is told it was already decided. */
const draftsHash = (drafts: StepDraft[]): string =>
  createHash("sha256")
    .update(
      JSON.stringify(
        drafts.map((step) => [step.team, step.days, step.reviewer]),
      ),
    )
    .digest("hex");

/** The most a saved proposal may hold, in UTF-8 bytes. */
export const PROPOSAL_BYTE_BUDGET = 64 * 1024;

export class ProposalTooLarge extends Error {
  constructor() {
    super(
      "The suggestion is too big to save. Propose fewer steps or shorter quotes.",
    );
  }
}

const same = (a: string, b: string) =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

/** Matches a step's names to the desk's teams and reviewers. */
function matched(
  state: DeskState,
  step: {
    team: string;
    days: number | null;
    reviewer: string | null;
    spans: TextSpan[];
  },
): ProposedStep {
  const team =
    state.teams.find((candidate) => same(candidate.name, step.team)) ?? null;
  const reviewerName = step.reviewer;
  const reviewer =
    reviewerName === null
      ? null
      : (state.reviewers.find(
          (candidate) =>
            same(candidate.displayName, reviewerName) &&
            (team === null || candidate.team === team.id),
        ) ?? null);
  return {
    teamName: step.team,
    team: team?.id ?? null,
    days: step.days,
    reviewerName,
    reviewer: reviewer?.id ?? null,
    citations: step.spans,
  };
}

/** Saves a pending proposal from any route. A step without a citation is dropped (shared/intake.ts). */
export async function createProposal(
  deps: Pick<IntakeDeps, "tables" | "now" | "newId">,
  input: {
    deskId: string;
    requestId: string;
    source: ProposalSource;
    createdBy: string;
    steps: ProposedStep[];
    confidence?: number | null;
    unread?: Row<"proposals">["unread_json"];
  },
): Promise<Proposal> {
  const row: Row<"proposals"> = {
    proposal_id: deps.newId("proposal"),
    desk_id: input.deskId,
    issue_id: input.requestId,
    source: input.source,
    status: "pending",
    steps_json: input.steps.filter(
      (step) => Array.isArray(step.citations) && step.citations.length > 0,
    ),
    confidence_pct:
      input.confidence === undefined || input.confidence === null
        ? null
        : Math.round(Math.max(0, Math.min(1, input.confidence)) * 100),
    unread_json: input.unread ?? [],
    created_by: input.createdBy,
    created_at: deps.now(),
    decided_by: null,
    decided_at: null,
  };
  // Every quote together, measured as it is stored (review of T-207, 3).
  if (rowBytes(row) > PROPOSAL_BYTE_BUDGET) throw new ProposalTooLarge();
  // An agent proposing again for the same request replaces its own pending proposal (review of T-401, 3).
  if (input.source === 'agent') {
    const mine = (await deps.tables.proposals.find({ desk_id: input.deskId, issue_id: input.requestId, status: 'pending' })).find(
      (candidate) => candidate.source === 'agent' && candidate.created_by === input.createdBy,
    );
    if (mine) {
      const changed = { steps_json: row.steps_json, unread_json: row.unread_json, confidence_pct: row.confidence_pct, created_at: row.created_at };
      // Only while it is still pending: a lead may have confirmed or rejected it meanwhile. Then the
      // new steps are saved as a fresh proposal below, and that is what is returned (coord follow-up 3).
      if ((await deps.tables.proposals.update({ proposal_id: mine.proposal_id, status: 'pending' }, changed)) === 1) return proposalOf({ ...mine, ...changed });
    }
  }
  const saved = await deps.tables.proposals.insert(row);
  if (!saved.ok) throw new Error("The suggestion could not be saved.");
  return proposalOf(row);
}

export function intakeService(deps: IntakeDeps): ServiceTable {
  // The one desk the request is on now: a request that moved projects keeps a done row on its old
  // desk, and that row never hides the desk that holds it open (Astra's third review, 3.5).
  const deskOf = (requestId: string): Promise<string | null> =>
    deskOfIssue(deps.tables, requestId);
  const reread = async (row: Row<"proposals">) =>
    (
      await deps.tables.proposals.find(
        { proposal_id: row.proposal_id },
        { limit: 1 },
      )
    )[0] ?? row;

  /** Moves a pending proposal to `status`, only if it is still pending; answers whether it did. */
  const claim = async (
    row: Row<"proposals">,
    status: "confirmed" | "rejected",
    caller: Caller,
  ): Promise<boolean> =>
    (await deps.tables.proposals.update(
      { proposal_id: row.proposal_id, status: "pending" },
      { status, decided_by: caller.accountId, decided_at: deps.now() },
    )) === 1;

  /** Marks it confirmed once its steps are saved; the saved revision wins over a reject that raced it. */
  const markConfirmed = async (
    row: Row<"proposals">,
    saved: Row<"desk_revisions">,
    caller: Caller,
  ) => {
    const current = await reread(row);
    if (current.status === "confirmed") return;
    await deps.tables.proposals.update(
      { proposal_id: row.proposal_id },
      {
        status: "confirmed",
        decided_by: saved.actor_account_id ?? caller.accountId,
        decided_at: saved.created_at,
      },
    );
  };

  /**
   * Whether the caller can open this request in Jira (second final review, 5.1 #3, W3-A follow-up):
   * being a desk lead is not enough. Fails closed: on any doubt, no.
   */
  const canOpen = async (caller: Caller, requestId: string): Promise<boolean> => {
    try {
      return (
        await (deps.visibility ?? jiraVisibility(deps.jira))(caller, [requestId])
      ).has(requestId);
    } catch {
      return false;
    }
  };

  /** The proposal as the caller may see it: no quote from a comment Jira doesn't show them. */
  const shownTo = (row: Row<"proposals">) =>
    visibleToViewer(deps.jira, proposalOf(row));

  const alreadyDecided = (row: Row<"proposals">) =>
    err(
      "INVALID_INPUT",
      `This suggestion was already ${row.status === "rejected" ? "rejected" : "confirmed"}.`,
    );

  const services: ServiceTable = {
    async proposeSteps({ requestId, source }, caller) {
      if (source === "ai") return err("INVALID_INPUT", AI_OFF);
      if (source !== "parser")
        return err("INVALID_INPUT", "Choose how to suggest the steps.");
      const deskId =
        typeof requestId === "string" ? await deskOf(requestId) : null;
      if (deskId === null) return err("NOT_FOUND", NO_DESK);
      const loaded = await loadDesk(deps.tables, { deskId });
      if (loaded.kind === "none") return err("NOT_FOUND", NO_DESK);
      const state = loaded.state;
      // As the user: the parser reads only what this person can see.
      const text = await readIssueText(deps.jira, requestId);
      if (!text.ok) return toAppError(text.error);
      const parsed = parseSteps({
        summary: text.data.summary,
        description: text.data.description,
        comments: text.data.comments,
        teamNames: state.teams.map((team) => team.name),
        reviewerNames: state.reviewers.map((reviewer) => reviewer.displayName),
      });
      try {
        return ok(
          await createProposal(deps, {
            deskId,
            requestId,
            source: "parser",
            createdBy: caller.accountId,
            steps: parsed.steps.map((step) => matched(state, step)),
            confidence: parsed.confidence,
            unread: parsed.unread,
          }),
        );
      } catch (thrown) {
        if (thrown instanceof ProposalTooLarge)
          return err("INVALID_INPUT", thrown.message);
        throw thrown;
      }
    },

    async confirmProposal({ proposalId, steps }, caller) {
      const row =
        typeof proposalId === "string"
          ? (
              await deps.tables.proposals.find(
                { proposal_id: proposalId },
                { limit: 1 },
              )
            )[0]
          : undefined;
      if (row === undefined)
        return err("NOT_FOUND", "That suggestion isn't on record.");
      // Before anything about it is read out or changed: can this lead open the request at all?
      if (!(await canOpen(caller, row.issue_id)))
        return err("NOT_VISIBLE", NOT_OPENABLE);
      if (row.status === "rejected") return alreadyDecided(row);
      // The steps as this lead was shown them: a step read from a comment Jira doesn't show them is
      // not there, and no quote from such a comment is saved or sent back (W3-A follow-up).
      const shown = (await shownTo(row)).steps;
      const someHidden =
        shown.length !== row.steps_json.length ||
        shown.some(
          (step, index) =>
            step.citations.length !== row.steps_json[index]?.citations.length,
        );
      const drafts: StepDraft[] = Array.isArray(steps)
        ? steps
        : shown.map((step) => ({
            team: step.team,
            days: step.days,
            reviewer: step.reviewer,
          }));
      const hash = draftsHash(drafts);
      // The steps already saved for this proposal (a retry, or another screen first): finish and answer that.
      const finish = async (saved: Row<"desk_revisions">) => {
        if (saved.retry_hash !== hash && Array.isArray(steps))
          return alreadyDecided({ ...row, status: "confirmed" });
        await markConfirmed(row, saved, caller);
        return ok({
          proposal: await shownTo(await reread(row)),
          revision: saved.revision,
        });
      };
      const earlier = await revisions(deps.tables).byRetryId(
        row.desk_id,
        retryIdOf(row),
      );
      if (earlier !== null) return finish(earlier);
      if (row.status !== "pending") return alreadyDecided(row);
      // Plain Confirm means "the steps I see": never confirm a step this lead wasn't shown.
      if (!Array.isArray(steps) && someHidden)
        return err("INVALID_INPUT", STEPS_NOT_SHOWN);
      const missing = drafts.findIndex(
        (step) => step.team === null || step.days === null,
      );
      if (missing >= 0)
        return err(
          "INVALID_INPUT",
          `Step ${missing + 1} needs a team and a number of days before it can be saved.`,
        );
      // A corrected step keeps the citation of the proposed step it replaced only when its team is the
      // same. The steps are counted as the lead was shown them, so only quotes they could see are kept.
      const citations = drafts.map((step, index) =>
        shown[index]?.team === step.team ? shown[index].citations : [],
      );
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const loaded = await loadDesk(deps.tables, { deskId: row.desk_id });
        if (loaded.kind === "none") return err("NOT_FOUND", NO_DESK);
        const state = loaded.state;
        // The steps are measured on today's plan (final review, 4 #4): the plan moves to today in the
        // same revision, so a reload doesn't take days already passed off the new steps.
        const { advance } = advancedTo(
          state,
          planDay(state, todayIn(state.clock.timeZone, deps.now())),
        );
        const change: DeskChange = {
          kind: "confirm",
          proposalId: row.proposal_id,
          requestId: row.issue_id,
          steps: drafts,
          source: row.source as ProposalSource,
          citations,
          ...(advance === null ? {} : { advance }),
        };
        try {
          applyChange(
            state,
            change,
            state.revision + 1,
            orderAfter(state, change),
          ); // checked before saving
        } catch (thrown) {
          if (thrown instanceof EditProblem)
            return err("INVALID_INPUT", thrown.message);
          throw thrown;
        }
        // The steps first, keyed by the proposal: a confirm cut off before this changed nothing, and one
        // cut off after it is finished by the retry, which finds this revision (review of T-207, 1).
        const saved = await appendRevision(deps.tables, {
          deskId: state.deskId,
          revision: state.revision + 1,
          change,
          order: orderAfter(state, change),
          anchorDate: advance?.anchorDate ?? state.anchorDate,
          actor: caller.accountId,
          now: deps.now(),
          retryId: retryIdOf(row),
          retryHash: hash,
        });
        if (saved.kind === "saved") {
          await loadDesk(deps.tables, { deskId: state.deskId }).catch(
            () => undefined,
          );
          const savedRow = await revisions(deps.tables).byRetryId(
            row.desk_id,
            retryIdOf(row),
          );
          if (savedRow) return finish(savedRow);
          return err(
            "FAILED",
            "Couldn't tell whether the steps were saved. Press Confirm again; they will be saved only once.",
          );
        }
        if (saved.kind === "retry") {
          if (saved.existing) return finish(saved.existing);
          return err(
            "FAILED",
            "Couldn't tell whether the steps were saved. Press Confirm again; they will be saved only once.",
          );
        }
        if (saved.kind === "too-large")
          return err(
            "INVALID_INPUT",
            "Those steps are too big to save in one go.",
          );
        // The desk moved on meanwhile: read it again and retry.
      }
      return err(
        "FAILED",
        "The desk kept changing while the steps were saved. Try again.",
      );
    },

    async rejectProposal({ proposalId }, caller) {
      const row =
        typeof proposalId === "string"
          ? (
              await deps.tables.proposals.find(
                { proposal_id: proposalId },
                { limit: 1 },
              )
            )[0]
          : undefined;
      if (row === undefined)
        return err("NOT_FOUND", "That suggestion isn't on record.");
      if (!(await canOpen(caller, row.issue_id)))
        return err("NOT_VISIBLE", NOT_OPENABLE);
      // Steps already saved for it (a confirm cut off before marking it): it is confirmed, not rejected.
      const saved = await revisions(deps.tables).byRetryId(
        row.desk_id,
        retryIdOf(row),
      );
      if (saved !== null) {
        await markConfirmed(row, saved, caller);
        return alreadyDecided({ ...row, status: "confirmed" });
      }
      if (row.status !== "pending" || !(await claim(row, "rejected", caller)))
        return alreadyDecided(await reread(row));
      return ok(await shownTo(await reread(row)));
    },
  };
  return services;
}

/** The resolver names this service answers. */
export const INTAKE_RESOLVERS: readonly ResolverName[] = [
  "proposeSteps",
  "confirmProposal",
  "rejectProposal",
];

/** The intake resolvers on the real store and Jira, for the resolver table (wired by L1). */
export function liveIntakeServices(): ServiceTable {
  const build = async (): Promise<ServiceTable> => {
    const [
      { forgeTransport, jiraClient },
      { forgeRunner },
      { sqlTables },
      { randomUUID },
    ] = await Promise.all([
      import("../../jira/client"),
      import("../../store/sql"),
      import("../../store/tables"),
      import("node:crypto"),
    ]);
    return intakeService({
      tables: sqlTables(await forgeRunner()),
      jira: jiraClient(await forgeTransport()),
      now: () => new Date().toISOString(),
      newId: (prefix) => `${prefix}-${randomUUID()}`,
    });
  };
  return storeGated(INTAKE_RESOLVERS, build);
}
