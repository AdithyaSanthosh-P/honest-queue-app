/**
 * Offers and accept (plan T-205), built to T-005's "design, as it should be built" and its rules.
 *
 *  - compareOffers reads Jira afresh (a sync), tries the what-if edits on a copy, rolls the plan
 *    forward to the plan's day and runs the engine once per offer, measured against today's saved
 *    desk. The preview's inputs (desk revision, Jira fingerprint, day, placements, what-if edits)
 *    are saved; its offers are worked out again from them whenever needed, which gives the same
 *    answer while nothing has changed.
 *  - acceptOffer, in this order: well-formed; the retry row (T-005 rule 2: same hash replays,
 *    different hash is refused) BEFORE any freshness check; a preview with what-if edits refused
 *    (a simulation only, Astra final review A1); validation; Jira read again and the desk's
 *    revision, day and the preview's age compared; already decided or no longer waiting;
 *    then ONE insert: the rush's place, the decision with its impacts and the
 *    Jira writes still owed, keyed by the retry ID. A revision collision looks the retry up again
 *    before answering STALE. The insert is measured in UTF-8 bytes and refused over budget.
 *  - explainDate opens a date in today's plan, or under one offer of a preview.
 */
import { createHash } from 'node:crypto';
import { err, ok, type Caller, type ResolverName, type ServiceTable } from '../../../shared';
import type { IsoDate } from '../../../shared/dates';
import { WHAT_IF_KINDS, type WhatIfEdit } from '../../../shared/desk';
import {
  BASIS_NOTE,
  DEFAULT_PLACEMENTS,
  MAX_OFFERS,
  REASON_CATEGORIES,
  REASON_MAX_LENGTH,
  SIMULATION_WORDS,
  type AcceptData,
  type AcceptStaleDetails,
  type ComparePreview,
  type DatedRequest,
  type DecisionImpact,
  type DecisionRecord,
  type OfferView,
  type StaleChange,
} from '../../../shared/offers';
import type { NameDirectory } from '../../../shared/desk';
import type { Row } from '../../../shared/schema';
import type { Comparison, Impact, Placement, Plan, RequestId, RequestResult } from '../../../shared/scheduler';
import { myself } from '../../jira/adapters';
import type { JiraClient } from '../../jira/client';
import { compareOffers, explain, rollForward, schedule } from '../../scheduler';
import { revisions } from '../../store/revisions';
import type { Tables } from '../../store/tables';
import { orderAfter, type DeskChange } from '../desk/changes';
import { advancedTo, applyEdits, EditProblem, idPrefixFor, planDay, todayIn, toInput, type DeskState } from '../desk/model';
import { appendRevision, loadDesk, rowBytes, type DeskTables } from '../desk/store';
import { deskOfIssue } from '../desk/membership';
import { actionRequests, NO_DESK_WORDS, readJira, syncAndLoad, syncDayOf, withJiraNow } from '../desk/sync';
import type { Enqueue } from '../decisions/mirror';
import { forgeEnqueue } from '../decisions/queue';
import { storeGated } from '../desk/service';
import { namesOf, planOf } from '../desk/view';

export type OffersTables = DeskTables & Pick<Tables, 'previews'>;

export interface OffersDeps {
  tables: OffersTables;
  jira: JiraClient;
  now(): string;
  newId(prefix: string): string;
  /** Puts the Jira writes a decision owes on the queue. Best effort: the daily recovery finds any lost. */
  enqueue?: Enqueue;
}

/** How long a preview may be accepted. */
export const PREVIEW_MINUTES = 30;

/** The most comparisons kept per person on a desk; older ones are cleared as new ones are made. */
export const MAX_PREVIEWS_PER_PERSON = 20;

/** The longest retry ID kept: the column holds 64 characters. */
export const MAX_RETRY_ID_LENGTH = 64;

/** The most what-if edits one comparison tries. */
export const MAX_WHAT_IF_EDITS = 50;

/** The most a saved comparison's row may hold, in UTF-8 bytes. */
export const PREVIEW_BYTE_BUDGET = 64 * 1024;

const STALE_WORDS = 'This changed since you looked. Here is the trade-off as it stands now.';
const GONE_WORDS = "That comparison isn't available any more. Compare again.";

/** Today in the desk's own zone (T-209). */
const today = (deps: OffersDeps, state: DeskState): IsoDate => todayIn(state.clock.timeZone, deps.now());

const dated = (result: RequestResult): DatedRequest => ({
  requestId: result.id,
  earliestFinish: result.finish,
  status: result.status,
  promisedDate: result.promisedDate,
  late: result.late,
});

/** The plan's input on the plan's day: work before it happened as planned. */
function inputOn(state: DeskState, day: IsoDate) {
  const input = toInput(state);
  return day > input.today ? rollForward(input, day) : input;
}

/**
 * The Jira inputs the plan depends on, as one fingerprint: each request in the queue and the rush,
 * open (with its promised date) or closed. New, unplaced requests are left out (review L1-6).
 */
export function fingerprintOf(state: DeskState, rushId: RequestId): string {
  const tracked = [...new Set([...state.order, rushId])].sort();
  const text = tracked
    .map((id) => {
      const request = state.requests.find((candidate) => candidate.id === id);
      return `${id}:${request === undefined || request.state === 'done' ? 'closed' : (request.promisedDate ?? '')}`;
    })
    .join('\n');
  return createHash('sha256').update(text).digest('hex');
}

export interface Built {
  kind: 'built';
  comparison: Comparison;
  rushCost: Map<string, { impacts: Impact[]; newlyLate: RequestId[] }> | null;
  names: NameDirectory;
  input: ReturnType<typeof toInput>;
}

export type BuildError =
  | { kind: 'invalid'; message: string }
  | { kind: 'incomplete'; missing: RequestResult['missing'] }
  | { kind: 'not-found' }
  | { kind: 'placed' };

/** The placements to keep with a preview: each search's answer kept as `at`, so it is never searched for again. */
export function keptPlacements(placements: readonly Placement[], found: { offers: ReadonlyArray<{ position: number | null }> }): Placement[] {
  return placements.map((placement, index) => {
    const position = found.offers[index]?.position ?? null;
    if ((placement.kind === 'fairest' || placement.kind === 'no-new-missed-promises') && position !== null) return { ...placement, at: position };
    return placement;
  });
}

/** A placement as it was asked for, without a kept place. */
export function withoutKeptPlace(placement: Placement): Placement {
  if ((placement.kind === 'fairest' || placement.kind === 'no-new-missed-promises') && placement.at !== undefined) return { kind: placement.kind };
  return placement;
}

/**
 * The offers again, with each fairest offer pinned to the place the first comparison found for it.
 * Both comparisons rank the same desk, so the answer is the same; scanning twice only costs time.
 */
export function reusingRanking<O extends { id: string; placement: Placement }>(offers: readonly O[], found: { offers: ReadonlyArray<{ position: number | null }> }): O[] {
  return offers.map((offer, index) => {
    const position = found.offers[index]?.position ?? null;
    return offer.placement.kind === 'fairest' && position !== null ? { ...offer, placement: { kind: 'position', index: position } } : offer;
  });
}

/** Works the comparison out from its inputs. Pure: the same inputs give the same offers. */
export function buildComparison(state: DeskState, rushId: RequestId, placements: readonly Placement[], whatIf: readonly WhatIfEdit[], day: IsoDate): Built | BuildError {
  const rush = state.requests.find((candidate) => candidate.id === rushId);
  if (rush === undefined || rush.state === 'done') return { kind: 'not-found' };
  if (rush.state !== 'unplaced') return { kind: 'placed' };
  // The what-if edits apply to the desk as it stands on the plan's day, exactly as accept saves them
  // (final review, 4 #4): days left typed today count from today.
  const base = advancedTo(state, day).state;
  let trial: DeskState;
  try {
    // Stand-in IDs for anything a what-if edit makes: they never leave this comparison.
    trial = applyEdits(base, whatIf, whatIf.map((edit, index) => (idPrefixFor(edit) === null ? null : `whatif-${index}`)));
  } catch (thrown) {
    if (thrown instanceof EditProblem) return { kind: 'invalid', message: thrown.message };
    throw thrown;
  }
  const trialRush = trial.requests.find((candidate) => candidate.id === rushId);
  if (trialRush === undefined) return { kind: 'not-found' };
  const alone = schedule(toInput({ ...trial, order: [] }, [trialRush])).results[0];
  if (alone.missing.length > 0) return { kind: 'incomplete', missing: alone.missing };
  const input = inputOn(trial, day);
  const against = inputOn(base, day);
  const queued = toInput({ ...trial, order: [] }, [trialRush]).requests[0];
  const offers = placements.map((placement, index) => ({ id: `offer-${index + 1}`, placement }));
  // One baseline for the screen, the record and the mirror: today's saved desk (CR-3, review L1-1).
  // The service's clock bounds the fairest-place scan (review of F, MUST 2); the engine never reads one.
  const comparison = compareOffers(input, queued, offers, { against, clock: () => Date.now() });
  // What the rush alone costs, given the what-if edits: the same offers on the same desk, measured
  // against it. The fairest place is the one just found, not scanned for again (review of F, MUST 2).
  const rushCost =
    whatIf.length > 0
      ? new Map(compareOffers(input, queued, reusingRanking(offers, comparison)).offers.map((offer) => [offer.offerId, { impacts: offer.impacts, newlyLate: offer.newlyLate }]))
      : null;
  return { kind: 'built', comparison, rushCost, names: namesOf(trial), input };
}

function previewOf(row: Row<'previews'>, state: DeskState, built: Built): ComparePreview {
  return {
    previewId: row.preview_id,
    deskId: row.desk_id,
    deskRevision: row.desk_revision,
    jiraFingerprint: row.jira_fingerprint,
    observedAt: row.observed_at,
    effectiveDate: row.effective_date,
    clock: state.clock,
    computedAt: row.created_at,
    expiresAt: row.expires_at,
    rushRequestId: row.issue_id,
    whatIf: row.what_if_json,
    baseline: built.comparison.baseline.results.map(dated),
    offers: built.comparison.offers.map(
      (offer): OfferView => ({
        offerId: offer.offerId,
        placement: withoutKeptPlace(offer.placement),
        outcome: offer.outcome,
        position: offer.position,
        aheadOf: offer.position === null ? null : (built.input.requests[offer.position]?.id ?? null),
        rush: offer.rush ? dated(offer.rush) : null,
        impacts: offer.impacts,
        newlyLate: offer.newlyLate,
        slipped: offer.slipped,
        caveats: offer.caveats,
        rushCostGivenWhatIf: built.rushCost === null ? null : (built.rushCost.get(offer.offerId) ?? { impacts: [], newlyLate: [] }),
        ...(offer.fairest === undefined ? {} : { fairest: offer.fairest }),
        ...(offer.searched === undefined ? {} : { searched: offer.searched }),
      }),
    ),
    firstPlaceWithNoNewMissedPromises: built.comparison.firstPlaceWithNoNewMissedPromises,
    names: built.names,
    basis: BASIS_NOTE,
  };
}

/** The retry ID stands for one choice: this preview, offer, place, reason, kind and caller (review L1-4). */
export function retryHashOf(parts: { previewId: string; offerId: string; position: number | null; reason: string; reasonCategory: string; accountId: string }): string {
  return createHash('sha256')
    .update(JSON.stringify([parts.previewId, parts.offerId, parts.position, parts.reason, parts.reasonCategory, parts.accountId]))
    .digest('hex');
}

/** A decision as the screens read it: Jira writes still owed show as pending until T-206 records them. */
function withPendingMirror(row: Row<'desk_revisions'>): DecisionRecord {
  const decision = row.decision_json as DecisionRecord;
  const owed = row.mirror_pending_json ?? [];
  return { ...decision, mirror: owed.map((work) => ({ requestId: work.requestId, property: 'pending', note: 'pending', problem: null })) };
}

const toDecisionImpact = (impact: Impact, names: NameDirectory): DecisionImpact => ({
  requestId: impact.request,
  key: names.requests[impact.request]?.key ?? impact.request,
  title: names.requests[impact.request]?.title ?? '',
  finishBefore: impact.finishBefore,
  finishAfter: impact.finishAfter,
  promisedDate: impact.promisedDate,
  lateBefore: impact.lateBefore,
  lateAfter: impact.lateAfter,
  newlyLate: impact.newlyLate,
  workingDaysLater: impact.workingDaysLater,
  firstDivergence: impact.firstDivergence,
  statusAfter: impact.statusAfter,
});

export function offersService(deps: OffersDeps): ServiceTable {
  /** Saves a preview's inputs and answers the preview, after a fresh read of Jira. */
  async function compare(request: { requestId: RequestId; placements?: Placement[]; whatIf?: WhatIfEdit[] }, caller: Caller, deskId: string) {
    const placements = Array.isArray(request.placements) && request.placements.length > 0 ? request.placements : [...DEFAULT_PLACEMENTS];
    if (placements.length > MAX_OFFERS) return err('INVALID_INPUT', `Compare at most ${MAX_OFFERS} offers at a time.`);
    // A copy: what the caller does to its own list afterwards must not change the preview.
    const whatIf = JSON.parse(JSON.stringify(Array.isArray(request.whatIf) ? request.whatIf : [])) as WhatIfEdit[];
    if (whatIf.length > MAX_WHAT_IF_EDITS) return err('INVALID_INPUT', `Try at most ${MAX_WHAT_IF_EDITS} changes in one comparison.`);
    if (whatIf.some((edit) => !(WHAT_IF_KINDS as readonly string[]).includes(edit?.kind))) {
      return err('INVALID_INPUT', "That change can't be tried inside a comparison.");
    }
    // A comparison always reads Jira afresh.
    const synced = await syncAndLoad(deps.tables, deps.jira, deskId, caller.accountId, deps.now);
    if (!synced.ok) return synced;
    const state = synced.state;
    const day = planDay(state, today(deps, state));
    const built = buildComparison(state, request.requestId, placements, whatIf, day);
    if (built.kind === 'not-found') return err('NOT_FOUND', "That request isn't on this desk.");
    if (built.kind === 'placed') return err('INVALID_INPUT', 'This request already has a place in the queue.');
    if (built.kind === 'invalid') return err('INVALID_INPUT', built.message);
    if (built.kind === 'incomplete') return err('INCOMPLETE', 'This request needs its review steps and sizes before offers can be compared.', { missing: built.missing });
    const now = deps.now();
    const row: Row<'previews'> = {
      preview_id: deps.newId('preview'),
      desk_id: state.deskId,
      issue_id: request.requestId,
      desk_revision: state.revision,
      jira_fingerprint: fingerprintOf(state, request.requestId),
      observed_at: now,
      effective_date: day,
      // The places found are kept, so accept and explain use exactly the place on screen (review of F, last round, 3).
      placements_json: keptPlacements(placements, built.comparison),
      what_if_json: whatIf,
      created_by: caller.accountId,
      created_at: now,
      expires_at: new Date(Date.parse(now) + PREVIEW_MINUTES * 60_000).toISOString(),
    };
    if (rowBytes(row) > PREVIEW_BYTE_BUDGET) return err('TOO_LARGE', 'These changes are too big to keep with a comparison. Try fewer or shorter ones.');
    const saved = await deps.tables.previews.insert(row);
    if (!saved.ok) return err('FAILED', "Couldn't keep the comparison. Compare again.");
    // At most MAX_PREVIEWS_PER_PERSON kept per person on a desk; the oldest go (review of T-401, 4).
    const mine = (await deps.tables.previews.find({ desk_id: row.desk_id, created_by: row.created_by })).sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));
    if (mine.length > MAX_PREVIEWS_PER_PERSON) {
      await deps.tables.previews.removeBefore({ desk_id: row.desk_id, created_by: row.created_by }, { column: 'created_at', value: mine[MAX_PREVIEWS_PER_PERSON - 1].created_at });
    }
    return ok(previewOf(row, state, built));
  }

  /**
   * STALE with the decision another lead made on this rush request after the preview, if any
   * (review L1-5). Read from the revisions themselves, not the decisions table, which catch-up
   * fills later: a lead who lost the insert race must see the winner's decision at once.
   */
  async function alreadyDecided(deskId: string, rushId: RequestId, sinceRevision: number) {
    const answer = (row: Row<'desk_revisions'>) => {
      const details: AcceptStaleDetails = { kind: 'already-decided', decision: withPendingMirror(row) };
      return err('STALE', 'Another lead decided on this request first. Here is their decision.', details);
    };
    const isThisRush = (row: Row<'desk_revisions'>) => {
      const decision = row.decision_json as DecisionRecord | null;
      return decision !== null && decision.kind === 'accept' && decision.rush?.requestId === rushId;
    };
    // Decisions already caught up: the decisions table, by the rush request (review of T-205, 2).
    const projected = (await deps.tables.decisions.find({ desk_id: deskId, rush_issue_id: rushId }))
      .filter((decision) => decision.kind === 'accept' && decision.revision > sinceRevision)
      .sort((a, b) => a.revision - b.revision)[0];
    if (projected) {
      const row = (await deps.tables.desk_revisions.find({ desk_id: deskId, revision: projected.revision }, { limit: 1 }))[0];
      if (row && isThisRush(row)) return answer(row);
    }
    // Saved but not caught up yet (the loser of an insert race): only the revisions above the cursor.
    const desk = (await deps.tables.desks.find({ desk_id: deskId }, { limit: 1 }))[0];
    const history = revisions(deps.tables);
    let from = Math.max(sinceRevision, desk?.projected_revision ?? sinceRevision);
    const latest = await history.latest(deskId);
    if (latest === null || latest.revision <= from) return null;
    for (;;) {
      const rows = await history.after(deskId, from, 50);
      const found = rows.find(isThisRush);
      if (found) return answer(found);
      if (rows.length < 50) return null;
      from = rows[rows.length - 1].revision;
    }
  }

  // The one desk that holds the request now (Astra's third review, 3.5).
  const deskOfRequest = async (requestId: RequestId): Promise<string | null> => deskOfIssue(deps.tables, requestId);

  const services: ServiceTable = {
    async compareOffers(request, caller) {
      const deskId = await deskOfRequest(request.requestId);
      if (deskId === null) return err('NOT_FOUND', "That request isn't on this desk.");
      return compare(request, caller, deskId);
    },

    async acceptOffer(request, caller) {
      const { previewId, offerId, position, reason, reasonCategory, retryId } = request;
      // A request with a field missing or of the wrong kind is refused before anything else, replay included.
      const wellFormed =
        [previewId, offerId, retryId, reason].every((value) => typeof value === 'string' && value !== '') &&
        (position === null || (Number.isInteger(position) && position >= 0));
      if (!wellFormed) return err('INVALID_INPUT', 'That accept request is missing something. Compare again, then accept.');
      if (retryId.length > MAX_RETRY_ID_LENGTH) return err('INVALID_INPUT', `The retry ID can be at most ${MAX_RETRY_ID_LENGTH} characters.`);
      const previewRow = (await deps.tables.previews.find({ preview_id: previewId }, { limit: 1 }))[0];
      if (previewRow === undefined) return err('NOT_FOUND', GONE_WORDS);
      const deskId = previewRow.desk_id;
      const hash = retryHashOf({ previewId, offerId, position, reason, reasonCategory: String(reasonCategory), accountId: caller.accountId });
      const history = revisions(deps.tables);

      // T-005 rule 2: the retry first, before any freshness check.
      const replay = (row: Row<'desk_revisions'>) => {
        if (row.retry_hash !== hash) return err('INVALID_INPUT', 'That retry ID was already used for a different choice. Press Accept again.');
        const data: AcceptData = { decision: withPendingMirror(row), deskRevision: row.revision, replayed: true };
        return ok(data);
      };
      const earlier = await history.byRetryId(deskId, retryId);
      if (earlier !== null) return replay(earlier);

      // A preview made with what-if edits is a simulation only (Astra final review, A1): it is never
      // turned into a decision. The calendar changes only through desk settings; then compare again.
      if (previewRow.what_if_json.length > 0) return err('INVALID_INPUT', SIMULATION_WORDS);

      if (reason.trim() === '' || reason.length > REASON_MAX_LENGTH) return err('INVALID_INPUT', `Give a reason, in at most ${REASON_MAX_LENGTH} characters.`);
      if (!REASON_CATEGORIES.includes(reasonCategory)) return err('INVALID_INPUT', 'Choose a kind of reason.');

      const loaded = await loadDesk(deps.tables, { deskId });
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK_WORDS);
      const state = loaded.state;
      const rushId = previewRow.issue_id;

      // Read Jira again, exactly as the preview did, and compare with what it saw (review L1-6).
      // The rush and the queue it would move, as Jira holds them now, not as search last saw them
      // (Astra's third review, 3.6): a due date changed a moment ago counts.
      const fresh = await readJira(deps.jira, state, { reconcile: actionRequests(state, rushId) });
      if (!fresh.ok) return fresh;
      // In memory only, the plan moved to today before Jira's change, as a saved read does (second final review, 5.1 #6).
      const seen = withJiraNow(state, fresh.change, syncDayOf(state, deps.now()));
      const changes: StaleChange[] = [];
      if (state.revision !== previewRow.desk_revision) changes.push({ kind: 'desk-changed', fromRevision: previewRow.desk_revision, toRevision: state.revision });
      if (fingerprintOf(seen, rushId) !== previewRow.jira_fingerprint) {
        const tracked = new Set([...state.order, rushId]);
        if (fresh.change !== null && fresh.change.kind === 'sync') {
          for (const id of [...fresh.change.left, ...(fresh.change.moved ?? [])]) if (tracked.has(id)) changes.push({ kind: 'request-left', request: id });
          for (const id of fresh.change.reopened) changes.push({ kind: 'request-arrived', request: id });
          for (const changed of fresh.change.changed) if (tracked.has(changed.id)) changes.push({ kind: 'request-changed', request: changed.id });
        }
        if (!changes.some((change) => change.kind !== 'desk-changed') && state.revision === previewRow.desk_revision) {
          changes.push({ kind: 'desk-changed', fromRevision: previewRow.desk_revision, toRevision: state.revision });
        }
      }
      const day = planDay(state, today(deps, state));
      if (day !== previewRow.effective_date) changes.push({ kind: 'date-moved', from: previewRow.effective_date, to: day });
      if (Date.parse(deps.now()) > Date.parse(previewRow.expires_at)) changes.push({ kind: 'preview-expired' });

      // Too late for this rush request at all (review L1-5).
      const decided = await alreadyDecided(deskId, rushId, previewRow.desk_revision);
      if (decided !== null) return decided;
      const rushNow = seen.requests.find((candidate) => candidate.id === rushId);
      if (rushNow === undefined || rushNow.state !== 'unplaced') {
        const details: AcceptStaleDetails = { kind: 'unavailable', changes };
        return err('STALE', 'This request is no longer waiting for a place, so there is nothing to accept.', details);
      }
      const placements = previewRow.placements_json;
      const staleWithFresh = async (moreChanges: StaleChange[]) => {
        // The desk changed: search again, from the placements as they were asked for.
        const asked = placements.map(withoutKeptPlace);
        const again = await compare({ requestId: rushId, placements: asked }, caller, deskId);
        if (!again.ok) return again;
        const chosenPlacement = asked[Number(offerId.replace('offer-', '')) - 1];
        const details: AcceptStaleDetails = {
          kind: 'changed',
          changes: moreChanges,
          comparison: again.data,
          chosenOfferId: again.data.offers.find((offer) => JSON.stringify(offer.placement) === JSON.stringify(chosenPlacement))?.offerId ?? null,
        };
        return err('STALE', STALE_WORDS, details);
      };
      if (changes.length > 0) return staleWithFresh(changes);

      // Nothing changed: the comparison works out exactly as the lead saw it.
      const built = buildComparison(state, rushId, placements, [], day);
      if (built.kind !== 'built') return err('NOT_FOUND', GONE_WORDS);
      const chosen = built.comparison.offers.find((offer) => offer.offerId === offerId);
      if (chosen === undefined) return err('NOT_FOUND', GONE_WORDS);
      if (chosen.position !== position) return err('INVALID_INPUT', "That isn't the place this offer puts the request.");
      if (chosen.outcome === 'not-possible') return err('INVALID_INPUT', "This offer isn't possible, so it can't be accepted.");

      // Build everything first, then one insert (T-005). Only previews on the recorded inputs get
      // here, so the decision saves no input change of its own.
      // The plan moves to the preview's day in the same revision as the decision (final review, 4 #4),
      // so a reload plans the new order from that day and shows what the lead accepted.
      const { advance } = advancedTo(state, day);
      const change: DeskChange = {
        kind: 'accept',
        edits: [],
        createdIds: [],
        requestId: rushId,
        position: chosen.position,
        ...(advance === null ? {} : { advance }),
      };
      const me = await myself(deps.jira, 'user');
      const rush = state.requests.find((candidate) => candidate.id === rushId);
      const decision: DecisionRecord = {
        decisionId: deps.newId('decision'),
        kind: 'accept',
        deskId,
        basedOnRevision: state.revision,
        deskRevision: state.revision + 1,
        rush: {
          requestId: rushId,
          key: rush?.key ?? rushId,
          title: rush?.title ?? '',
          promisedDate: rush?.promisedDate ?? null,
          earliestFinish: chosen.rush?.finish ?? null,
          late: chosen.rush?.late ?? null,
          // How sure that date was, so the record never words an uncertain date as kept (Astra's second review, 5.3).
          ...(chosen.rush ? { status: chosen.rush.status } : {}),
        },
        chosen: { placement: withoutKeptPlace(chosen.placement), outcome: chosen.outcome, position: chosen.position },
        considered: built.comparison.offers.map((offer) => ({
          placement: withoutKeptPlace(offer.placement),
          outcome: offer.outcome,
          position: offer.position,
          rushFinish: offer.rush?.finish ?? null,
          ...(offer.rush && offer.rush.finish !== null ? { rushStatus: offer.rush.status } : {}),
          movedCount: offer.impacts.length,
          newlyLateCount: offer.newlyLate.length,
          chosen: offer.offerId === offerId,
        })),
        reason: reason.trim(),
        reasonCategory,
        approvedBy: { accountId: caller.accountId, displayName: me.ok ? me.data.displayName : 'A desk lead' },
        approvedAt: deps.now(),
        effectiveDate: previewRow.effective_date,
        clock: state.clock,
        jiraFingerprint: previewRow.jira_fingerprint,
        inputEdits: [],
        // Measured against today's saved desk, the same list the lead saw (review L1-1).
        impacts: chosen.impacts.map((impact) => toDecisionImpact(impact, built.names)),
        mirror: [],
        names: built.names,
        basis: BASIS_NOTE,
      };
      const mirror = [{ requestId: rushId, role: 'rush' as const }, ...chosen.impacts.map((impact) => ({ requestId: impact.request, role: 'moved' as const }))];
      const saved = await appendRevision(deps.tables, {
        deskId,
        revision: state.revision + 1,
        change,
        order: orderAfter(state, change),
        anchorDate: advance?.anchorDate ?? state.anchorDate,
        actor: caller.accountId,
        now: deps.now(),
        decision,
        mirror,
        retryId,
        retryHash: hash,
      });
      if (saved.kind === 'too-large') return err('TOO_LARGE', 'This decision is too big to save in one go.');
      if (saved.kind === 'retry') {
        if (saved.existing !== null) return replay(saved.existing);
        return err('FAILED', "Couldn't tell whether this was recorded. Press Accept again; it will be recorded only once.");
      }
      if (saved.kind === 'stale') {
        // The desk moved on between the read and the insert; the retry was looked up again (rule 2).
        // If that was another lead deciding this same request, say so with their decision.
        const decidedMeanwhile = await alreadyDecided(deskId, rushId, previewRow.desk_revision);
        if (decidedMeanwhile !== null) return decidedMeanwhile;
        return staleWithFresh([{ kind: 'desk-changed', fromRevision: state.revision, toRevision: state.revision + 1 }]);
      }
      await deps.enqueue?.({ deskId, revision: saved.revision }).catch(() => {
        // No payload in the log. The daily recovery puts the job back on the queue.
        console.warn('[mirror] could not queue the Jira writes for a decision; the daily run will do it');
      });
      // Catch up now, so the next read is quick; the decision is made whatever happens here.
      await loadDesk(deps.tables, { deskId }).catch(() => undefined);
      const data: AcceptData = {
        decision: { ...decision, mirror: mirror.map((work) => ({ requestId: work.requestId, property: 'pending', note: 'pending', problem: null })) },
        deskRevision: saved.revision,
        replayed: false,
      };
      return ok(data);
    },

    async explainDate({ requestId, preview }) {
      const previewRow = preview ? (await deps.tables.previews.find({ preview_id: preview.previewId }, { limit: 1 }))[0] : undefined;
      if (preview && previewRow === undefined) return err('NOT_FOUND', GONE_WORDS);
      const deskId = previewRow?.desk_id ?? (await deskOfRequest(requestId));
      if (deskId === null) return err('NOT_FOUND', "That request isn't on this desk.");
      const loaded = await loadDesk(deps.tables, { deskId });
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK_WORDS);
      const state = loaded.state;
      let plan: Plan = planOf(state, today(deps, state));
      let names = namesOf(state);
      if (preview && previewRow) {
        // Worked out again from today's desk: only while that is still the desk the preview saw (review of T-205, 1).
        if (state.revision !== previewRow.desk_revision || fingerprintOf(state, previewRow.issue_id) !== previewRow.jira_fingerprint) return err('NOT_FOUND', GONE_WORDS);
        const built = buildComparison(state, previewRow.issue_id, previewRow.placements_json, previewRow.what_if_json, planDay(state, today(deps, state)));
        if (built.kind !== 'built') return err('NOT_FOUND', GONE_WORDS);
        const offer = built.comparison.offers.find((candidate) => candidate.offerId === preview.offerId);
        if (offer === undefined) return err('NOT_FOUND', GONE_WORDS);
        plan = offer.plan;
        names = built.names;
      }
      const explanation = explain(plan, requestId);
      if (explanation === null) return err('NOT_FOUND', "That request isn't in this plan.");
      return ok({ explanation, names, clock: state.clock, deskRevision: state.revision, basis: BASIS_NOTE });
    },
  };
  return services;
}

/** The resolver names this service answers. */
export const OFFERS_RESOLVERS: readonly ResolverName[] = ['compareOffers', 'acceptOffer', 'explainDate'];

/** The offers resolvers on the real store and Jira, for the resolver table (wired by L1). */
export function liveOffersServices(): ServiceTable {
  const build = async (): Promise<ServiceTable> => {
    const [{ forgeTransport, jiraClient: makeClient }, { forgeRunner }, { sqlTables }, { randomUUID }] = await Promise.all([
      import('../../jira/client'),
      import('../../store/sql'),
      import('../../store/tables'),
      import('node:crypto'),
    ]);
    return offersService({
      tables: sqlTables(await forgeRunner()),
      jira: makeClient(await forgeTransport()),
      now: () => new Date().toISOString(),
      newId: (prefix) => `${prefix}-${randomUUID()}`,
      enqueue: forgeEnqueue(),
    });
  };
  return storeGated(OFFERS_RESOLVERS, build);
}
