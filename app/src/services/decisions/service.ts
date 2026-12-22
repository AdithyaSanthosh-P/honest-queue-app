/**
 * Decisions and the portal read model (plan T-206).
 *
 *  - getDecision: one record, with each affected request's Jira writes as they stand.
 *  - listDecisions: a desk's decisions, newest first; with a request, only those it was in.
 *  - getPortalPromise: what a requester may see about their own request. Jira must show the
 *    request to the signed-in user first; only then is anything read, by the issue ID Jira gave
 *    (`readPropertyIfVisible`, security review 3). The answer names no other request, customer,
 *    reviewer, nor the lead's own words: only the promised date, the expected finish worked out
 *    from today's plan (review L1-8), and, when a decision moved it, the day and the kind of reason.
 */
import { err, ok, type ResolverName, type ServiceTable } from '../../../shared';
import { DECISION_PROPERTY_KEY, REASON_CATEGORY_LABELS, type DecisionProperty, type ReasonCategory, type DecisionRecord, type DecisionSummary, type PortalPromise } from '../../../shared/offers';
import type { Row } from '../../../shared/schema';
import { readPropertyIfVisible } from '../../jira/adapters';
import type { JiraClient } from '../../jira/client';
import type { Tables } from '../../store/tables';
import { storeGated } from '../desk/service';
import { loadDesk, type DeskTables } from '../desk/store';
import { activeDeskOfIssue } from '../desk/membership';
import { todayIn, type DeskState } from '../desk/model';
import { isIsoDate, type IsoDate } from '../../../shared/dates';
import { planOf } from '../desk/view';
import { mirrorStatusOf } from './mirror';
import { jiraVisibility, maskDecision, requestsIn, type Visibility } from '../access';

export type DecisionsTables = DeskTables & Pick<Tables, 'mirror_status'>;

export interface DecisionsDeps {
  tables: DecisionsTables;
  jira: JiraClient;
  now(): string;
  /** Which requests the caller can open in Jira; by default Jira's own answer for the signed-in user (final review, 2). */
  visibility?: Visibility;
}

/** The most decisions one list returns. */
export const MAX_LISTED_DECISIONS = 100;

const NOT_ON_RECORD = "That decision isn't on record.";

/** A reason kind the app itself defined, or `null`: the property is read back from Jira, so it is checked (security review, 6). */
const knownReason = (value: unknown): ReasonCategory | null =>
  typeof value === 'string' && Object.prototype.hasOwnProperty.call(REASON_CATEGORY_LABELS, value) ? (value as ReasonCategory) : null;

/** A saved decision as the screens read it, with its Jira writes merged in. */
export async function decisionOf(tables: Pick<Tables, 'mirror_status'>, row: Row<'desk_revisions'>): Promise<DecisionRecord | null> {
  if (row.decision_json === null) return null;
  return { ...row.decision_json, mirror: await mirrorStatusOf(tables, row) };
}

const summaryOf = (decision: DecisionRecord): DecisionSummary => ({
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

type PortalExpected = Extract<PortalPromise, { state: 'promised' }>['expected'];

export function decisionsService(deps: DecisionsDeps): ServiceTable {
  const visibility = deps.visibility ?? jiraVisibility(deps.jira);
  /**
   * The day a decision moved the request, in the desk's zone. On a desk whose clock is pinned (the
   * sample), the plan's own day from the decision record, so it matches the dates around it; the real
   * moment stays in the record for the audit.
   */
  async function movedOn(state: DeskState, property: DecisionProperty): Promise<IsoDate> {
    const real = todayIn(state.clock.timeZone, property.approvedAt);
    if (state.clock.mode !== 'frozen') return real;
    const decision = (await deps.tables.decisions.find({ decision_id: property.decisionId }, { limit: 1 }))[0];
    if (decision === undefined || decision.desk_id !== state.deskId) return state.clock.today;
    const record = (await deps.tables.desk_revisions.find({ desk_id: state.deskId, revision: decision.revision }, { limit: 1 }))[0]?.decision_json ?? null;
    return record !== null && isIsoDate(record.effectiveDate) ? record.effectiveDate : state.clock.today;
  }

  const services: ServiceTable = {
    async getDecision({ decisionId }, caller) {
      const decision = (await deps.tables.decisions.find({ decision_id: decisionId }, { limit: 1 }))[0];
      if (decision === undefined) return err('NOT_FOUND', NOT_ON_RECORD);
      const row = (await deps.tables.desk_revisions.find({ desk_id: decision.desk_id, revision: decision.revision }, { limit: 1 }))[0];
      const record = row ? await decisionOf(deps.tables, row) : null;
      if (record === null) return err('NOT_FOUND', NOT_ON_RECORD);
      // A request the caller can't open in Jira is named without its key, title or the written reason.
      return ok(maskDecision(record, await visibility(caller, requestsIn(record))));
    },

    async listDecisions({ deskId, requestId }, caller) {
      // Catch up first, so a decision just saved is listed.
      const loaded = await loadDesk(deps.tables, { deskId });
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', 'This space has no review desk yet.');
      let decisions = await deps.tables.decisions.find({ desk_id: deskId });
      if (typeof requestId === 'string') {
        const moved = new Set((await deps.tables.decision_impacts.find({ issue_id: requestId })).map((impact) => impact.decision_id));
        decisions = decisions.filter((decision) => decision.rush_issue_id === requestId || moved.has(decision.decision_id));
      }
      const newest = decisions.sort((a, b) => b.revision - a.revision).slice(0, MAX_LISTED_DECISIONS);
      if (newest.length === 0) return ok([]);
      const rows = await deps.tables.desk_revisions.find({ desk_id: deskId }, { anyOf: { column: 'revision', values: newest.map((decision) => decision.revision) } });
      const byRevision = new Map(rows.map((row) => [row.revision, row.decision_json]));
      const records = newest.flatMap((decision) => {
        const record = byRevision.get(decision.revision);
        return record ? [record] : [];
      });
      const visible = await visibility(caller, records.flatMap(requestsIn));
      const summaries = records.map((record) => summaryOf(maskDecision(record, visible)));
      return ok(summaries);
    },

    async getPortalPromise({ requestKey }) {
      const none: PortalPromise = { state: 'none' };
      if (typeof requestKey !== 'string') return err('NOT_VISIBLE', "You can't see this request.");
      // Jira decides first whether this person may see the request (security review, 3).
      const read = await readPropertyIfVisible<DecisionProperty>(deps.jira, requestKey, DECISION_PROPERTY_KEY);
      if (!read.ok) return err('FAILED', "Couldn't check this request in Jira. Try again in a moment.");
      if (!read.data.visible) return err('NOT_VISIBLE', "You can't see this request.");
      const issueId = read.data.issueId;
      // The one desk that holds the request open now (Astra's third review, 3.5).
      const deskId = await activeDeskOfIssue(deps.tables, issueId);
      if (deskId === null) return ok(none);
      const loaded = await loadDesk(deps.tables, { deskId });
      if (loaded.kind === 'none') return ok(none);
      const request = loaded.state.requests.find((candidate) => candidate.id === issueId);
      if (request === undefined || request.state === 'done' || request.promisedDate === null) return ok(none);
      // The expected finish from the plan as it is now, not from a decision (review L1-8).
      const state = loaded.state;
      const result = planOf(state, todayIn(state.clock.timeZone, deps.now())).results.find((candidate) => candidate.id === issueId);
      const finish = result?.finish ?? null;
      // A confident "on time" or "late" only for a date the plan is sure of (final review #7).
      const expected: PortalExpected = finish === null ? 'no-date' : result?.status !== 'firm' ? 'needs-info' : finish > request.promisedDate ? 'late' : 'on-time';
      const property = read.data.value;
      const moved =
        property !== null && property.role === 'moved' && typeof property.approvedAt === 'string'
          ? { on: await movedOn(state, property), reasonCategory: knownReason(property.reasonCategory) }
          : null;
      const sample = state.isSample || state.clock.mode === 'frozen';
      return ok({
        state: 'promised',
        promisedDate: request.promisedDate,
        expectedFinish: finish,
        expected,
        moved,
        ...(sample ? { sample: true } : {}),
      });
    },
  };
  return services;
}

/** The resolver names this service answers. */
export const DECISIONS_RESOLVERS: readonly ResolverName[] = ['getDecision', 'listDecisions', 'getPortalPromise'];

/** The decisions resolvers on the real store and Jira, for the resolver table (wired by L1). */
export function liveDecisionsServices(): ServiceTable {
  const build = async (): Promise<ServiceTable> => {
    const [{ forgeTransport, jiraClient: makeClient }, { forgeRunner }, { sqlTables }] = await Promise.all([
      import('../../jira/client'),
      import('../../store/sql'),
      import('../../store/tables'),
    ]);
    return decisionsService({ tables: sqlTables(await forgeRunner()), jira: makeClient(await forgeTransport()), now: () => new Date().toISOString() });
  };
  return storeGated(DECISIONS_RESOLVERS, build);
}
