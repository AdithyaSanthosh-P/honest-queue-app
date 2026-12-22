/**
 * "Pick a date that keeps everyone's promise" (wave 2, E): the portal side and the desk lead's side.
 *
 * Portal (function `portal-resolver`, access rule `requester`, then this file's reporter check):
 *  - getSlotOffers: the request is weighed at each place in the queue (taken out of its own place
 *    first, like the rush alert); a place gives a date only if nobody else newly misses a promise
 *    and every date involved is firm (`safeSlotDates`). At most four dates, each a random 128-bit
 *    single-use token in `slot_offers` with the place it came from, expiring in 15 minutes. The reply
 *    holds dates and tokens only. At most five lists per request in ten minutes; then the last
 *    list comes back.
 *  - pickSlot: the token must be this request's and this customer's, unused and unexpired; the date
 *    is checked again on the desk as it is now; one row per request in `slot_picks`, so of two picks
 *    the first insert wins. Nothing in the queue moves.
 *
 * Desk lead (request panel, access rule `lead`):
 *  - getSlotPick: the pick, and for a pending one whether it is still safe and whether confirming
 *    moves the request.
 *  - decideSlotPick: confirm and decline name the pick the lead saw (`pickId`: a pick declined and
 *    made again is another pick, though the desk didn't change). Confirm carries the desk revision
 *    the lead saw and claims the pick first
 *    (pending -> confirming, with who and when; a claim older than a minute has lapsed and the pick
 *    counts as pending again, so a confirm cut off midway never holds it for ever), reads Jira afresh (a due date changed since counts as a change), and
 *    checks the date again on the desk as it is now: the request's own date firm and by the picked
 *    date, nobody newly missing a promise, every moved date still firm (`checkPlacement`, on the
 *    desk moved to today first, so the request gets no credit for work before it had a place). The place
 *    and the new promise are saved together as one revision, with a decision record and the Jira
 *    notes it owes (final review #5); any failure puts the pick back to pending. Decline takes only
 *    a pending pick and frees the customer to pick again.
 *
 * Only the request's reporter counts: `GET /rest/servicedeskapi/request/{key}` as the user (scope
 * read:servicedesk-request) names them. A participant, someone in the customer's organisation, or
 * anyone else gets exactly the NOT_VISIBLE a request they can't see gets. Threat model:
 * `docs/security/portal-slots.md`.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  err,
  ok,
  type Caller,
  type RequestOf,
  type ResolverName,
  type ResultOf,
  type ServiceTable,
} from '../../../shared';
import { formatDay, type IsoDate, type IsoDateTime } from '../../../shared/dates';
import type { DeskEdit } from '../../../shared/desk';
import { BASIS_NOTE, type DecisionRecord } from '../../../shared/offers';
import type { Row } from '../../../shared/schema';
import type { Impact, OfferResult, Placement, RequestId } from '../../../shared/scheduler';
import {
  MAX_SLOT_OFFERS,
  SLOT_LISTS_PER_WINDOW,
  SLOT_OFFER_MINUTES,
  SLOT_RATE_WINDOW_MINUTES,
  SLOT_WORDS,
  type NoSlotsReason,
  type SlotOffers,
  type SlotPickView,
} from '../../../shared/slots';
import { myself } from '../../jira/adapters';
import { path } from '../../jira/client';
import { impactsBetween, rollForward, schedule } from '../../scheduler';
import type { Tables } from '../../store/tables';
import { deskService, storeGated, type DeskDeps } from '../desk/service';
import { orderAfter, type DeskChange } from '../desk/changes';
import { advancedTo, applyEdits, planDay, todayIn, toInput, type DeskState, type PlanAdvance } from '../desk/model';
import { appendRevision, loadDesk } from '../desk/store';
import { syncAndLoad } from '../desk/sync';
import { buildComparison, fingerprintOf } from '../offers/service';
import { namesOf } from '../desk/view';
import { jiraVisibility, type Visibility } from '../access';
import { deskOfIssue } from '../desk/membership';

const NOT_VISIBLE_WORDS = "You can't see this request.";
const notVisible = () => err('NOT_VISIBLE', NOT_VISIBLE_WORDS);
const KEY = /^[A-Z][A-Z0-9_]{0,254}-[1-9]\d{0,17}$/;
/** Places tried per request: the top of a long queue is where dates are decided. */
const MAX_PLACES = 60;

export type SlotsDeps = DeskDeps & {
  tables: DeskDeps['tables'] & Pick<Tables, 'slot_offers' | 'slot_picks' | 'previews' | 'decisions'>;
  /** Which requests the caller can open in Jira; by default Jira's own answer, asked as the caller. */
  visibility?: Visibility;
};

type SlotResolver = 'getSlotOffers' | 'pickSlot' | 'getSlotPick' | 'decideSlotPick';
export type SlotServices = { [K in SlotResolver]: (request: RequestOf<K>, caller: Caller) => Promise<ResultOf<K>> };

/**
 * The places that give a date to offer: placed, the request's own date firm, nobody else newly late,
 * no date the claim can't vouch for (`caveats.uncertain`). A request with no date at all doesn't
 * block one: it has no promise date to break and this request's date doesn't rest on it. Earliest
 * date first, one place per date (the highest), at most `MAX_SLOT_OFFERS`.
 */
export function safeSlotDates(offers: readonly OfferResult[], limit = MAX_SLOT_OFFERS): Array<{ date: IsoDate; position: number }> {
  return allSafe(offers).slice(0, limit);
}

function allSafe(offers: readonly OfferResult[]): Array<{ date: IsoDate; position: number }> {
  const byDate = new Map<IsoDate, number>();
  for (const offer of offers) {
    if (offer.outcome !== 'placed' || offer.position === null || offer.rush === null) continue;
    if (offer.rush.status !== 'firm' || offer.rush.finish === null) continue;
    if (offer.newlyLate.length > 0 || offer.caveats.uncertain.length > 0) continue;
    const date = offer.rush.finish;
    const known = byDate.get(date);
    if (known === undefined || offer.position < known) byDate.set(date, offer.position);
  }
  return [...byDate.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([date, position]) => ({ date, position }));
}

type Weighed = { kind: 'none'; reason: NoSlotsReason } | { kind: 'dates'; dates: Array<{ date: IsoDate; position: number }>; revision: number };

/**
 * Every safe place for the request on the desk as it is now, with it taken out of its own place.
 *
 * The whole desk, the request still in its place, is moved to the plan's day first, and only then is
 * the request taken out to be tried elsewhere (Astra's third review, 3.2): work done before today
 * happened on the queue as it was, so a placed request keeps the days already done on it, and the
 * next one in line never gets them.
 */
function weigh(state: DeskState, issueId: RequestId, now: string): Weighed {
  const request = state.requests.find((candidate) => candidate.id === issueId);
  if (request === undefined) return { kind: 'none', reason: 'not-on-desk' };
  if (request.state === 'done') return { kind: 'none', reason: 'done' };
  const day = planDay(state, todayIn(state.clock.timeZone, now));
  let advanced: DeskState;
  try {
    advanced = advancedTo(state, day).state;
  } catch {
    // A plan that can't be worked out offers nothing rather than a date from yesterday's queue.
    return { kind: 'none', reason: 'none-safe' };
  }
  const trial: DeskState = JSON.parse(JSON.stringify(advanced));
  const own = trial.requests.find((candidate) => candidate.id === issueId)!;
  if (own.state === 'open') {
    trial.order = trial.order.filter((id) => id !== issueId);
    own.state = 'unplaced';
  }
  const places = Math.min(trial.order.length, MAX_PLACES);
  const placements: Placement[] = Array.from({ length: places + 1 }, (_, index) => ({ kind: 'position', index }));
  const built = buildComparison(trial, issueId, placements, [], day);
  if (built.kind === 'incomplete') return { kind: 'none', reason: 'no-steps' };
  if (built.kind !== 'built') return { kind: 'none', reason: 'not-on-desk' };
  return { kind: 'dates', dates: allSafe(built.comparison.offers), revision: state.revision };
}

/** Where to put the request so it finishes by `date` with nobody else newly late: the lowest such place. */
function placeFor(dates: Array<{ date: IsoDate; position: number }>, date: IsoDate): number | null {
  const fitting = dates.filter((candidate) => candidate.date <= date);
  return fitting.length === 0 ? null : Math.max(...fitting.map((candidate) => candidate.position));
}

type ConfirmPlan =
  | { kind: 'unsafe'; revision: number }
  | { kind: 'promise-only'; revision: number }
  | { kind: 'move' | 'place'; position: number; revision: number };

const PICKED_AGAIN_WORDS = 'The customer picked again since you looked. Here is the date they picked now.';
/** Neutral: the one deciding may be another lead, or this lead in another tab. */
const BEING_DECIDED_WORDS = 'This date is being decided right now. Look again in a moment.';

/**
 * How long a confirm holds a pick (Astra's follow-up to 3.2). A confirm takes seconds; one cut off
 * before it finished (a timeout, a crash between the claim and its release) would otherwise leave the
 * pick held for ever, with nothing a lead can press and the customer left waiting. After this long the
 * pick counts as pending again: it is shown, and can be confirmed or declined, as any pending pick.
 */
export const CONFIRMING_HOLD_MS = 60_000;

/** Whether a `confirming` pick's claim is older than the hold. A claim with no time (made before claims were timed) counts from the pick. */
export function confirmLapsed(pick: Pick<Row<'slot_picks'>, 'state' | 'decided_at' | 'picked_at'>, now: string): boolean {
  if (pick.state !== 'confirming') return false;
  const since = Date.parse(pick.decided_at ?? pick.picked_at);
  return Number.isNaN(since) || Date.parse(now) - since >= CONFIRMING_HOLD_MS;
}
const UNSAFE_WORDS = "This date would now make someone else's request late, or the team can no longer be sure of it, so it can't be confirmed. Decline it, and the customer can pick again.";

/** What confirming would take on `state`: only the promise, a move within the queue, a first place, or nothing safe. */
function confirmPlanOn(state: DeskState, issueId: RequestId, date: IsoDate, now: string): ConfirmPlan {
  const revision = state.revision;
  const request = state.requests.find((candidate) => candidate.id === issueId);
  if (request === undefined || request.state === 'done') return { kind: 'unsafe', revision };
  if (request.state === 'open') {
    // Where it is now already gives the date: only the promise changes, if that keeps everyone's promise too.
    const here = state.order.indexOf(issueId);
    if (here >= 0 && checkPlacement(state, issueId, here, date, now).kind === 'safe') return { kind: 'promise-only', revision };
  }
  const weighed = weigh(state, issueId, now);
  if (weighed.kind === 'none') return { kind: 'unsafe', revision };
  const position = placeFor(weighed.dates, date);
  if (position === null) return { kind: 'unsafe', revision };
  if (checkPlacement(state, issueId, position, date, now).kind !== 'safe') return { kind: 'unsafe', revision };
  return { kind: request.state === 'open' ? 'move' : 'place', position, revision };
}

/** `advance`: the plan moved to `day` first, to be saved with the placement (`null` when already there). */
type Checked = { kind: 'unsafe' } | { kind: 'safe'; final: DeskState; finish: IsoDate; day: IsoDate; impacts: Impact[]; advance: PlanAdvance | null };

/** The plan's input on the plan's day: work before it happened as planned. */
function inputOn(state: DeskState, day: IsoDate) {
  const input = toInput(state);
  return day > input.today ? rollForward(input, day) : input;
}

/**
 * The request at `position` with `date` as its promise, against the desk as it is: safe only if its
 * own date is firm and by `date`, nobody else newly misses a promise compared with the desk now, and
 * every request that moves still has a firm date.
 *
 * The desk is moved to the plan's day first, and only then is the request put in its place (second
 * final review, 5.1 #5): work done before today happened on the queue as it was, so a request placed
 * today never gets credit for it. The move comes back as `advance`, to be saved with the placement.
 */
export function checkPlacement(state: DeskState, issueId: RequestId, position: number, date: IsoDate, now: string): Checked {
  const day = planDay(state, todayIn(state.clock.timeZone, now));
  let base: DeskState;
  let advance: PlanAdvance | null;
  let final: DeskState;
  try {
    ({ state: base, advance } = advancedTo(state, day));
    final = applyEdits(base, [{ kind: 'set-promised-date', request: issueId, promisedDate: date }], [null]);
  } catch {
    return { kind: 'unsafe' };
  }
  const own = final.requests.find((candidate) => candidate.id === issueId);
  if (own === undefined || own.state === 'done') return { kind: 'unsafe' };
  own.state = 'open';
  const order = final.order.filter((id) => id !== issueId);
  order.splice(Math.max(0, Math.min(order.length, position)), 0, issueId);
  final.order = order;
  const after = schedule(inputOn(final, day));
  const result = after.results.find((candidate) => candidate.id === issueId);
  if (result === undefined || result.status !== 'firm' || result.finish === null || result.finish > date || result.late === true) return { kind: 'unsafe' };
  const before = inputOn({ ...base, order: base.order.filter((id) => id !== issueId) }, day);
  const wasOpen = base.order.includes(issueId);
  const moves = impactsBetween(wasOpen ? inputOn(base, day) : before, inputOn(final, day));
  const others = moves.impacts.filter((impact) => impact.request !== issueId);
  if (others.some((impact) => impact.newlyLate || impact.statusAfter === 'uncertain')) return { kind: 'unsafe' };
  if (moves.newlyLate.some((id) => id !== issueId)) return { kind: 'unsafe' };
  return { kind: 'safe', final, finish: result.finish, day, impacts: others, advance };
}

const token = () => randomBytes(16).toString('base64url');

/**
 * Which pick this is (second final review, 5.3): the same request can be picked again after a
 * decline, with nothing on the desk changing. The lead's view carries this, and confirm or decline
 * must send it back, so a tab left open never acts on a pick it didn't show.
 */
export function pickIdOf(pick: Pick<Row<'slot_picks'>, 'issue_id' | 'account_id' | 'date' | 'picked_at'>): string {
  return createHash('sha256').update([pick.issue_id, pick.account_id, pick.date, pick.picked_at].join('|')).digest('hex').slice(0, 16);
}
const minutesFrom = (iso: string, minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString() as IsoDateTime;

export function slotsService(deps: SlotsDeps): SlotServices {
  const deskServices = deskService(deps);
  // The service this one uses; it exists in its table (pinned by the resolver tests).
  const desk = { editDesk: deskServices.editDesk! };

  /** The request, if the caller is its reporter and it is on one live desk; else `null` (NOT_VISIBLE). */
  async function asReporter(requestKey: unknown, caller: Caller): Promise<{ ok: true; issueId: string; deskId: string } | { ok: false; failed: boolean }> {
    const key = typeof requestKey === 'string' ? requestKey.trim().toUpperCase() : '';
    if (!KEY.test(key)) return { ok: false, failed: false };
    const read = await deps.jira.call<unknown>('user', 'GET', path`/rest/servicedeskapi/request/${key}`);
    if (!read.ok) return { ok: false, failed: read.error.kind !== 'not-found' && read.error.kind !== 'forbidden' };
    const data = (typeof read.data === 'object' && read.data !== null ? read.data : {}) as { issueId?: unknown; reporter?: { accountId?: unknown } | null };
    const issueId = typeof data.issueId === 'string' || typeof data.issueId === 'number' ? String(data.issueId) : null;
    const reporter = data.reporter?.accountId;
    if (issueId === null || typeof reporter !== 'string' || reporter === '' || reporter !== caller.accountId) return { ok: false, failed: false };
    // The one desk that holds it now (Astra's third review, 3.5). Not on a desk is not a secret from
    // the reporter: it is answered as "no dates", below.
    return { ok: true, issueId, deskId: (await deskOfIssue(deps.tables, issueId)) ?? '' };
  }

  // Any failure reads as NOT_VISIBLE, Jira not answering included, so no answer tells a key apart (review of E, N1).
  const refused = (who: { ok: false; failed: boolean }) => {
    void who;
    return notVisible();
  };

  /** A fresh list (or the last one, when rate-limited), or why there is none. */
  async function listFor(issueId: string, deskId: string, accountId: string): Promise<{ ok: true; value: SlotOffers } | { ok: false; wait: true }> {
    if (deskId === '') return { ok: true, value: { state: 'none', reason: 'not-on-desk' } };
    const now = deps.now();
    const recent = (await deps.tables.slot_offers.find({ issue_id: issueId }, { limit: 200 })).filter((row) => row.created_at > minutesFrom(now, -SLOT_RATE_WINDOW_MINUTES));
    const lists = [...new Set(recent.map((row) => row.list_id))];
    if (lists.length >= SLOT_LISTS_PER_WINDOW) {
      const newest = [...recent].sort((a, b) => (a.created_at < b.created_at ? 1 : -1))[0];
      const last = recent.filter((row) => row.list_id === newest.list_id && row.account_id === accountId && row.used_at === null && row.expires_at > now);
      if (last.length === 0) return { ok: false, wait: true };
      return {
        ok: true,
        value: { state: 'offers', offers: last.sort((a, b) => (a.date < b.date ? -1 : 1)).map((row) => ({ token: row.token, date: row.date })), expiresAt: last[0].expires_at },
      };
    }
    const loaded = await loadDesk(deps.tables, { deskId });
    if (loaded.kind === 'none') return { ok: true, value: { state: 'none', reason: 'not-on-desk' } };
    const weighed = weigh(loaded.state, issueId, now);
    if (weighed.kind === 'none') return { ok: true, value: { state: 'none', reason: weighed.reason } };
    const dates = weighed.dates.slice(0, MAX_SLOT_OFFERS);
    if (dates.length === 0) return { ok: true, value: { state: 'none', reason: 'none-safe' } };
    await deps.tables.slot_offers.removeBefore({ issue_id: issueId }, { column: 'expires_at', value: now });
    const listId = token();
    const expiresAt = minutesFrom(now, SLOT_OFFER_MINUTES);
    const offered: Array<{ token: string; date: IsoDate }> = [];
    for (const { date, position } of dates) {
      const row = { token: token(), list_id: listId, issue_id: issueId, desk_id: deskId, account_id: accountId, desk_revision: weighed.revision, position, date, created_at: now as IsoDateTime, expires_at: expiresAt, used_at: null };
      await deps.tables.slot_offers.insert(row);
      offered.push({ token: row.token, date });
    }
    return { ok: true, value: { state: 'offers', offers: offered, expiresAt } };
  }

  async function pickOf(issueId: string) {
    return (await deps.tables.slot_picks.find({ issue_id: issueId }, { limit: 1 }))[0];
  }

  /**
   * The request's pick, with a pending one on a desk that no longer holds the request made void (as if
   * declined), so the customer is never stuck waiting (review of E, S2).
   */
  async function currentPick(issueId: string, deskId: string) {
    const pick = await pickOf(issueId);
    if (pick !== undefined && (pick.state === 'pending' || pick.state === 'confirming') && pick.desk_id !== deskId) {
      await deps.tables.slot_picks.update({ issue_id: issueId, state: pick.state }, { state: 'declined', decided_by: null, decided_at: deps.now() as IsoDateTime });
      return pickOf(issueId);
    }
    return pick;
  }

  /**
   * A lead's call about one request's pick (Astra's third review, 3.2): the request must be on a desk
   * now, that desk is the one the pick is read and decided on, and the lead must be able to open the
   * request in Jira (work item security can keep one request from some leads). Checked before
   * anything about the pick is read out or changed: its date, when it was made, whether it is safe.
   * Any doubt is the same NOT_VISIBLE.
   */
  async function asLead(requestId: unknown, caller: Caller): Promise<{ ok: true; issueId: string; deskId: string } | { ok: false }> {
    const issueId = typeof requestId === 'string' || typeof requestId === 'number' ? String(requestId) : '';
    if (issueId === '') return { ok: false };
    const deskId = await deskOfIssue(deps.tables, issueId);
    if (deskId === null) return { ok: false };
    try {
      const visible = await (deps.visibility ?? jiraVisibility(deps.jira))(caller, [issueId]);
      return visible.has(issueId) ? { ok: true, issueId, deskId } : { ok: false };
    } catch {
      return { ok: false };
    }
  }

  /**
   * The pick on `deskId`, the desk that holds the request now. A pending pick made on another desk is
   * void (as `currentPick`); a decided one from another desk is that desk's history, not shown here.
   */
  async function pickOn(issueId: string, deskId: string) {
    const pick = await currentPick(issueId, deskId);
    return pick !== undefined && pick.desk_id === deskId ? pick : undefined;
  }

  /** For a lead: the pick, and for a pending one whether it is still safe now and whether confirming moves the request. */
  async function viewOf(issueId: string, deskId: string): Promise<SlotPickView> {
    const pick = await pickOn(issueId, deskId);
    if (pick === undefined) return { state: 'none' };
    const check = await confirmPlan(pick.desk_id, issueId, pick.date);
    const base = { date: pick.date, pickedAt: pick.picked_at, deskRevision: check.revision, pickId: pickIdOf(pick) };
    if (pick.state === 'confirmed' || pick.state === 'declined') return { state: pick.state, ...base, stillSafe: null, moves: null };
    // Being confirmed right now: shown as pending, with nothing to act on until it settles. A confirm
    // cut off before it finished counts as pending again after the hold (`CONFIRMING_HOLD_MS`).
    if (pick.state === 'confirming' && !confirmLapsed(pick, deps.now())) return { state: 'pending', ...base, stillSafe: null, moves: null };
    return { state: 'pending', ...base, stillSafe: check.kind !== 'unsafe', moves: check.kind === 'unsafe' ? null : check.kind !== 'promise-only' };
  }

  /** What confirming would take now: only the promise, a move within the queue, a first place, or nothing safe. */
  async function confirmPlan(deskId: string, issueId: string, date: IsoDate): Promise<ConfirmPlan> {
    const loaded = await loadDesk(deps.tables, { deskId });
    if (loaded.kind === 'none') return { kind: 'unsafe', revision: -1 };
    return confirmPlanOn(loaded.state, issueId, date, deps.now());
  }

  /**
   * One revision that gives the request its place and the customer's date as its promise, with a
   * decision record and the Jira notes it owes, like an accepted offer. `false`: the desk moved on.
   */
  async function saveCustomerDate(state: DeskState, issueId: RequestId, position: number, date: IsoDate, checked: Extract<Checked, { kind: 'safe' }>, reason: string, caller: Caller): Promise<boolean> {
    const request = state.requests.find((candidate) => candidate.id === issueId)!;
    const edits: DeskEdit[] = [{ kind: 'set-promised-date', request: issueId, promisedDate: date }];
    // The plan's move to today is saved with the placement, as checked (second final review, 5.1 #5).
    const change: DeskChange = { kind: 'accept', edits, createdIds: [null], requestId: issueId, position, ...(checked.advance === null ? {} : { advance: checked.advance }) };
    const placement: Placement = { kind: 'position', index: position };
    const me = await myself(deps.jira, 'user');
    const names = namesOf(checked.final);
    const decision: DecisionRecord = {
      decisionId: deps.newId('decision'),
      kind: 'accept',
      deskId: state.deskId,
      basedOnRevision: state.revision,
      deskRevision: state.revision + 1,
      // Only a firm date is ever safe to confirm (`checkPlacement`), so the record says so.
      rush: { requestId: issueId, key: request.key, title: request.title, promisedDate: date, earliestFinish: checked.finish, late: false, status: 'firm' },
      chosen: { placement, outcome: 'placed', position },
      considered: [{ placement, outcome: 'placed', position, rushFinish: checked.finish, rushStatus: 'firm', movedCount: checked.impacts.length, newlyLateCount: 0, chosen: true }],
      reason,
      reasonCategory: 'customer-picked-date',
      approvedBy: { accountId: caller.accountId, displayName: me.ok ? me.data.displayName : 'A desk lead' },
      // The real moment, for the audit; the plan's own day is `effectiveDate`.
      approvedAt: deps.now() as IsoDateTime,
      effectiveDate: checked.day,
      clock: state.clock,
      jiraFingerprint: fingerprintOf(state, issueId),
      inputEdits: [],
      impacts: checked.impacts.map((impact) => ({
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
      })),
      mirror: [],
      names,
      basis: BASIS_NOTE,
    };
    const mirror = [{ requestId: issueId, role: 'rush' as const }, ...checked.impacts.map((impact) => ({ requestId: impact.request, role: 'moved' as const }))];
    const saved = await appendRevision(deps.tables, {
      deskId: state.deskId,
      revision: state.revision + 1,
      change,
      order: orderAfter(state, change),
      anchorDate: checked.advance?.anchorDate ?? state.anchorDate,
      actor: caller.accountId,
      now: deps.now(),
      decision,
      mirror,
      retryId: randomUUID(),
      retryHash: null,
    });
    if (saved.kind !== 'saved') return false;
    await deps.enqueue?.({ deskId: state.deskId, revision: saved.revision }).catch(() => {
      console.warn('[slots] could not queue the Jira writes for a confirmed date; the daily run will do it');
    });
    await loadDesk(deps.tables, { deskId: state.deskId }).catch(() => undefined);
    return true;
  }

  const viewOn = viewOf;

  return {
    async getSlotOffers({ requestKey }, caller) {
      const who = await asReporter(requestKey, caller);
      if (!who.ok) return refused(who);
      const pick = await currentPick(who.issueId, who.deskId);
      if (pick !== undefined && pick.state !== 'declined') {
        return ok({ state: 'picked', date: pick.date, status: pick.state === 'confirmed' ? 'confirmed' : 'pending' });
      }
      const list = await listFor(who.issueId, who.deskId, caller.accountId);
      return list.ok ? ok(list.value) : err('FAILED', SLOT_WORDS.wait);
    },

    async pickSlot({ requestKey, token: given }, caller) {
      const who = await asReporter(requestKey, caller);
      if (!who.ok) return refused(who);
      const row = typeof given === 'string' && given.length <= 64 ? (await deps.tables.slot_offers.find({ token: given }, { limit: 1 }))[0] : undefined;
      // Someone else's token, or none at all: the same answer as for a request they can't see.
      if (row === undefined || row.issue_id !== who.issueId || row.account_id !== caller.accountId) return notVisible();
      const fresh = async (): Promise<SlotOffers> => {
        const list = await listFor(who.issueId, who.deskId, caller.accountId);
        return list.ok ? list.value : { state: 'none', reason: 'none-safe' };
      };
      const existing = await currentPick(who.issueId, who.deskId);
      if (existing !== undefined && existing.state !== 'declined') {
        return err('STALE', SLOT_WORDS.stale, { state: 'picked', date: existing.date, status: existing.state === 'confirmed' ? 'confirmed' : 'pending' } as SlotOffers);
      }
      const now = deps.now();
      if (row.used_at !== null || row.expires_at <= now) return err('STALE', SLOT_WORDS.stale, await fresh());
      // Only on the desk that holds the request now (review of E, S2).
      if (row.desk_id !== who.deskId) return err('STALE', SLOT_WORDS.stale, await fresh());
      // Spend the token before any work, and only if nobody spent it first: each token is checked at
      // most once, and tokens come only from rate-limited lists (review of E, S1 and N3).
      if ((await deps.tables.slot_offers.update({ token: row.token, used_at: null }, { used_at: now as IsoDateTime })) !== 1) {
        return err('STALE', SLOT_WORDS.stale, await fresh());
      }
      // Checked again on the desk as it is now: the date must still be one that keeps everyone's promise.
      const loaded = await loadDesk(deps.tables, { deskId: row.desk_id });
      const weighed = loaded.kind === 'desk' ? weigh(loaded.state, who.issueId, now) : null;
      const still = weighed !== null && weighed.kind === 'dates' ? weighed.dates.find((candidate) => candidate.date === row.date) : undefined;
      if (still === undefined) return err('STALE', SLOT_WORDS.stale, await fresh());
      const booking = { desk_id: row.desk_id, account_id: caller.accountId, date: row.date, position: still.position, state: 'pending', picked_at: now as IsoDateTime, decided_by: null, decided_at: null };
      // One booking per request: a declined pick may be replaced; otherwise the first insert wins.
      const booked =
        existing !== undefined
          ? (await deps.tables.slot_picks.update({ issue_id: who.issueId, state: 'declined' }, booking)) === 1
          : (await deps.tables.slot_picks.insert({ issue_id: who.issueId, ...booking })).ok;
      if (!booked) {
        const winner = await pickOf(who.issueId);
        return err('STALE', SLOT_WORDS.stale, (winner ? { state: 'picked', date: winner.date, status: winner.state === 'confirmed' ? 'confirmed' : 'pending' } : { state: 'none', reason: 'none-safe' }) as SlotOffers);
      }
      return ok({ state: 'pending', date: row.date });
    },

    async getSlotPick({ requestId }, caller) {
      const lead = await asLead(requestId, caller);
      if (!lead.ok) return notVisible();
      return ok(await viewOf(lead.issueId, lead.deskId));
    },

    async decideSlotPick({ requestId, decision, expectedRevision, pickId }, caller) {
      const lead = await asLead(requestId, caller);
      if (!lead.ok) return notVisible();
      const { issueId, deskId } = lead;
      const viewOf = (id: string) => viewOn(id, deskId);
      // The lead acts on the pick they were shown, named by its ID (second final review, 5.3).
      if (typeof pickId !== 'string' || pickId === '') return err('INVALID_INPUT', 'Look at the date again, then confirm or decline it.');
      const pick = await pickOn(issueId, deskId);
      const open = pick !== undefined && (pick.state === 'pending' || (pick.state === 'confirming' && confirmLapsed(pick, deps.now())));
      if (pick === undefined) return err('NOT_FOUND', 'There is no date waiting for you to confirm.');
      if (pick.state === 'confirming' && !open) return err('STALE', BEING_DECIDED_WORDS, await viewOf(issueId));
      if (!open) return err('NOT_FOUND', 'There is no date waiting for you to confirm.');
      if (pickIdOf(pick) !== pickId) return err('STALE', PICKED_AGAIN_WORDS, await viewOf(issueId));
      // Only this pick, as it was read: a pick declined and made again meanwhile is another pick, and a
      // confirm that took the pick since is not overtaken. A lapsed confirm's claim is matched exactly.
      const thisPick = { issue_id: issueId, state: pick.state, account_id: pick.account_id, date: pick.date, picked_at: pick.picked_at, decided_by: pick.decided_by, decided_at: pick.decided_at };
      const decidedNow = () => ({ decided_by: caller.accountId, decided_at: deps.now() as IsoDateTime });
      if (decision === 'decline') {
        // Only a pending pick: never one a confirm is working on (review of E, S3).
        if ((await deps.tables.slot_picks.update(thisPick, { state: 'declined', ...decidedNow() })) !== 1) {
          return err('STALE', BEING_DECIDED_WORDS, await viewOf(issueId));
        }
        return ok(await viewOf(issueId));
      }
      if (decision !== 'confirm') return err('INVALID_INPUT', 'Choose confirm or decline.');
      if (typeof expectedRevision !== 'number') return err('INVALID_INPUT', 'Look at the date again, then confirm.');
      // Claim the pick first, so a decline (or a second confirm) can't run alongside (review of E, S3).
      // The claim records who took it and when, so one cut off lapses after CONFIRMING_HOLD_MS and only
      // this confirm can settle it.
      const claim = { issue_id: issueId, state: 'confirming', decided_by: caller.accountId, decided_at: deps.now() as IsoDateTime };
      if ((await deps.tables.slot_picks.update(thisPick, { state: 'confirming', decided_by: claim.decided_by, decided_at: claim.decided_at })) !== 1) {
        return err('STALE', BEING_DECIDED_WORDS, await viewOf(issueId));
      }
      const release = async (message: string) => {
        await deps.tables.slot_picks.update(claim, { state: 'pending', decided_by: null, decided_at: null });
        return err('STALE', message, await viewOf(issueId));
      };
      const changed = 'The desk changed while confirming. Look again.';
      // Jira is read afresh first: a due date changed since the lead looked counts as a change to the desk.
      // The request and the queue it would move as Jira holds them now (Astra's third review, 3.6).
      const synced = await syncAndLoad(deps.tables, deps.jira, pick.desk_id, caller.accountId, deps.now, { reconcileFor: issueId });
      if (!synced.ok) return release("Couldn't read the requests in Jira just now, so nothing was confirmed. Try again in a moment.");
      const state = synced.state;
      // The lead confirms what they saw: any change to the desk since then is looked at again first.
      if (state.revision !== expectedRevision) return release('The desk changed since you looked. Here is how this date stands now.');
      const plan = confirmPlanOn(state, issueId, pick.date, deps.now());
      if (plan.kind === 'unsafe') return release(UNSAFE_WORDS);
      const reason = `The customer picked ${formatDay(pick.date)}, a date that keeps everyone's promise.`;
      if (plan.kind === 'promise-only') {
        const promised = await desk.editDesk(
          { deskId: pick.desk_id, expectedRevision: state.revision, edits: [{ kind: 'set-promised-date', request: issueId, promisedDate: pick.date }] },
          caller,
        );
        if (!promised.ok) return release(changed);
      } else {
        // The place and the new promise are checked together on this desk, and saved as one revision.
        const checked = checkPlacement(state, issueId, plan.position, pick.date, deps.now());
        if (checked.kind === 'unsafe') return release(UNSAFE_WORDS);
        const saved = await saveCustomerDate(state, issueId, plan.position, pick.date, checked, reason, caller);
        if (!saved) return release(changed);
      }
      // Only this confirm's claim is settled. A claim lapsed and taken over meanwhile cannot happen
      // within one call's time limit; if it ever did, the later decision stands as recorded.
      await deps.tables.slot_picks.update(claim, { state: 'confirmed', ...decidedNow() });
      return ok(await viewOf(issueId));
    },
  };
}

/** The resolver names this service answers. */
export const SLOT_RESOLVERS: readonly ResolverName[] = ['getSlotOffers', 'pickSlot', 'getSlotPick', 'decideSlotPick'];

/** The slot resolvers on the real store and Jira, for the resolver table. */
export function liveSlotsServices(): ServiceTable {
  const build = async (): Promise<ServiceTable> => {
    const [{ forgeTransport, jiraClient: makeClient }, { forgeRunner }, { sqlTables }, { jiraRights }, { forgeEnqueue }] = await Promise.all([
      import('../../jira/client'),
      import('../../store/sql'),
      import('../../store/tables'),
      import('../access'),
      import('../decisions/queue'),
    ]);
    const jira = makeClient(await forgeTransport());
    return slotsService({
      tables: sqlTables(await forgeRunner()),
      jira,
      rights: jiraRights(jira),
      now: () => new Date().toISOString(),
      newId: (prefix) => `${prefix}-${randomUUID()}`,
      enqueue: forgeEnqueue(),
    }) as unknown as ServiceTable;
  };
  return storeGated(SLOT_RESOLVERS, build);
}
