/**
 * The message to a customer whose request a decision moved (wave 2, feature B).
 *
 *  - getCustomerMessage: the draft for one moved request and one decision (the saved one, or the
 *    plain template), its problems, and whether it was sent.
 *  - saveCustomerMessage, and `saveDraft` for the Rovo tool: keep a draft. Saved even with
 *    problems, so nothing typed is lost; refused once the decision is out of date or it was sent,
 *    and refused (the words kept aside) when the panel saw facts that are no longer today's. The
 *    draft is stored with the key of the facts it was written for, so it is shown again only while
 *    they still hold (final review R-D).
 *  - sendCustomerMessage: posts the text once, as a public comment, as the lead. Before it posts,
 *    it reads Jira again (a due date changed or a request resolved since the last sync counts, not
 *    saved), works the request's facts out on that, and checks that the decision is still the
 *    newest for this request, that the lead read today's facts, that Jira still shows the request
 *    to the lead, and that the text has no problems. The send claims the row at
 *    the attempt count it read, so two sends at once post one comment; and it looks for its own
 *    reference line in the comments before posting and after any failure, so a lost reply or a
 *    run cut off half-way never posts twice.
 *
 * What a customer may be told is only `CustomerFacts`: their own request's dates, the day it
 * moved and the kind of reason. Every draft is checked against the desk's other requests, its
 * reviewers and the lead's own words before it can go (`draftProblems`).
 */
import { createHash } from 'node:crypto';
import { err, ok, type Caller, type ResolverName, type Result, type ServiceTable } from '../../../shared';
import { CUSTOMER_MESSAGE_MAX, PROBLEM_WORDS, type CustomerFacts, type CustomerMessageView, type DraftGuard, type DraftSource, type SendState } from '../../../shared/messages';
import type { DecisionRecord } from '../../../shared/offers';
import type { Row } from '../../../shared/schema';
import { canSeeRequest, myself } from '../../jira/adapters';
import type { JiraClient, JiraError } from '../../jira/client';
import type { Tables } from '../../store/tables';
import { jiraVisibility, type Visibility } from '../access';
import { storeGated } from '../desk/service';
import { loadDesk, type DeskTables } from '../desk/store';
import { deskOfIssue } from '../desk/membership';
import { actionRequests, readJira, syncDayOf, withJiraNow } from '../desk/sync';
import { todayIn, type DeskState } from '../desk/model';
import { planOf } from '../desk/view';
import { findSentComment, postPublicComment, type FoundComment } from './jira';
import { draftProblems, draftTemplate, factsFor, factsKeyOf, liveFactsOf, referenceFor, rovoPromptFor, sampleNote, withReference } from './words';

export type MessagesTables = DeskTables & Pick<Tables, 'customer_messages' | 'customer_message_drafts'>;

export interface MessagesDeps {
  tables: MessagesTables;
  jira: JiraClient;
  now(): string;
  /** Which requests the caller can open in Jira; by default Jira's own answer, asked as the caller. */
  visibility?: Visibility;
}

/** How long a send marked "sending" is left alone before another send may take over. */
export const SENDING_HOLD_MS = 2 * 60_000;

const NO_DECISION = "That decision isn't on record.";
const NOT_MOVED = "That decision didn't move this request, so there is no message to send.";
const NOT_ON_DESK = 'This request is no longer on the desk.';
const OUT_OF_DATE = 'A newer decision has moved this request since, so this message is out of date.';
const ALREADY_SENT = 'This message was already sent.';
const HIDDEN = "You can't see this request in Jira any more, so the message wasn't sent.";
const PLAN_CHANGED = "The plan has changed since this decision, so the dates in the message were out of date. Here is a new draft with today's dates. Read it before you send it.";
const PLAN_CHANGED_SAVED = "The plan has changed since this decision. The draft below was saved for today's dates. Read it before you send it.";
const NOT_PLACED = 'This request no longer has a place in the queue, so this message is out of date.';
const NOT_OPENABLE = "You can't open this request in Jira, so its customer message isn't shown and nothing was changed.";
const JIRA_UNREAD = "Couldn't read the request in Jira just now, so nothing was sent. Try again in a moment.";
const ROVO_LATE =
  "The facts changed while Rovo was writing this draft, so it wasn't saved. Open the request's Honest Queue panel and ask Rovo again: the panel gives today's facts.";
const UNCHECKED =
  "Honest Queue couldn't check every comment on this request, so it didn't send the message again in case an earlier try already posted it. Look at the request's comments in Jira, and add it there yourself if it isn't there.";
/** A facts key as `factsKeyOf` makes it; anything else in `send_marker` is from before keys were kept. */
const FACTS_KEY = /^[0-9a-f]{16}$/;

const SEND_PROBLEM: Record<JiraError['kind'], string> = {
  'bad-request': 'Jira refused the comment.',
  unauthorized: "Jira didn't allow you to add a public comment on this request.",
  forbidden: "Jira didn't allow you to add a public comment on this request.",
  'not-found': 'The request is no longer in Jira, or you can no longer see it.',
  conflict: 'Jira was busy with this request. Try again.',
  'rate-limited': 'Jira asked the app to slow down. Try again in a minute.',
  failed: "Jira couldn't be reached. Try again.",
};

interface Context {
  record: DecisionRecord;
  state: DeskState;
  requestId: string;
  decisionId: string;
  facts: CustomerFacts;
  guard: DraftGuard;
  current: boolean;
  row: Row<'customer_messages'> | undefined;
  /** The newest kept earlier draft, if any. */
  kept: Row<'customer_message_drafts'> | undefined;
  /** Plain words when today's plan no longer matches the decision's facts (`facts` are then today's). */
  changedSince: string | null;
  /** The saved draft was written for other facts than today's, so it is not shown or sent. */
  draftOutOfDate: boolean;
  sample: boolean;
  factsKey: string;
  /** The facts as the decision recorded them. */
  decided: CustomerFacts;
  /** Plain words for why nothing can be sent for this decision any more; `null` while current. */
  whyNotCurrent: string | null;
  /**
   * Who is looking (an account ID): a draft with problems and a lead's earlier words are shown only
   * to the lead who wrote them (Astra's third review, 3.3).
   */
  viewer: string;
}

type ContextError = ReturnType<typeof err<'NOT_FOUND' | 'NOT_VISIBLE' | 'INVALID_INPUT' | 'FAILED'>>;

const isText = (value: unknown): value is string => typeof value === 'string' && value !== '';

/**
 * Everything about one request and one decision, read fresh. With `readJira`, Jira is read too and
 * what it changed (a due date, a request resolved or back) is applied to the desk without saving,
 * so the facts are worked out on the requests as Jira has them right now (final review R-D).
 */
async function contextOf(
  deps: MessagesDeps,
  requestId: unknown,
  decisionId: unknown,
  options: { readJira?: boolean; viewer?: string } = {},
): Promise<{ ok: true; context: Context } | { ok: false; error: ContextError }> {
  if (!isText(requestId) || !isText(decisionId)) return { ok: false, error: err('INVALID_INPUT') };
  // The one desk that holds the request now (Astra's third review, 3.5).
  const deskId = await deskOfIssue(deps.tables, requestId);
  if (deskId === null) return { ok: false, error: err('NOT_VISIBLE', NOT_ON_DESK) };
  // Catch the desk up first, so a decision saved a moment ago is found.
  const loaded = await loadDesk(deps.tables, { deskId });
  if (loaded.kind === 'none') return { ok: false, error: err('NOT_VISIBLE', NOT_ON_DESK) };
  let state = loaded.state;
  if (options.readJira) {
    // Not saved: a partial read must never take requests off the desk from here.
    // This request and the queue ahead of it as Jira holds them now (Astra's third review, 3.6).
    const fresh = await readJira(deps.jira, state, { reconcile: actionRequests(state, requestId) });
    if (!fresh.ok) return { ok: false, error: err('FAILED', JIRA_UNREAD) };
    // The plan moves to today before Jira's change, as a saved read does (second final review, 5.1 #6).
    state = withJiraNow(state, fresh.change, syncDayOf(state, deps.now()));
  }
  const decision = (await deps.tables.decisions.find({ decision_id: decisionId }, { limit: 1 }))[0];
  if (decision === undefined || decision.desk_id !== state.deskId) return { ok: false, error: err('NOT_FOUND', NO_DECISION) };
  const record = (await deps.tables.desk_revisions.find({ desk_id: state.deskId, revision: decision.revision }, { limit: 1 }))[0]?.decision_json ?? null;
  if (record === null) return { ok: false, error: err('NOT_FOUND', NO_DECISION) };
  const request = state.requests.find((candidate) => candidate.id === requestId);
  if (request === undefined) return { ok: false, error: err('NOT_VISIBLE', NOT_ON_DESK) };
  const decided = factsFor(record, requestId, state.clock.timeZone);
  if (decided === null) return { ok: false, error: err('NOT_FOUND', NOT_MOVED) };
  // Today's plan, worked out now: the message must say what is true now, not what was true when the
  // decision was made (final review #6).
  const placed = request.state === 'open' && state.order.includes(requestId);
  const result = placed ? planOf(state, todayIn(state.clock.timeZone, deps.now())).results.find((candidate) => candidate.id === requestId) : undefined;
  const live = liveFactsOf(decided, { promisedDate: request.promisedDate, status: result?.status ?? null, finish: result?.finish ?? null });
  const facts = live.facts;

  // Current: no decision on this desk that touched the request is newer than this one.
  const asRush = await deps.tables.decisions.find({ desk_id: state.deskId, rush_issue_id: requestId });
  const movedIn = [...new Set((await deps.tables.decision_impacts.find({ issue_id: requestId })).map((impact) => impact.decision_id))];
  const moved = movedIn.length === 0 ? [] : await deps.tables.decisions.find({ desk_id: state.deskId }, { anyOf: { column: 'decision_id', values: movedIn } });
  const newest = Math.max(...[...asRush, ...moved].map((row) => row.revision));
  // Not in the queue any more (finished, or taken out): there is nothing true left to tell.
  const current = newest === decision.revision && placed;
  const whyNotCurrent = current ? null : !placed ? NOT_PLACED : OUT_OF_DATE;

  const others = state.requests.filter((candidate) => candidate.id !== requestId);
  const recorded = Object.entries(record.names.requests ?? {}).filter(([id]) => id !== requestId).map(([, value]) => value);
  const guard: DraftGuard = {
    otherKeys: [...others.map((other) => other.key), ...recorded.map((value) => value.key), ...(record.rush ? [record.rush.key] : [])],
    otherTitles: [...others.map((other) => other.title), ...recorded.map((value) => value.title), ...(record.rush ? [record.rush.title] : [])],
    reviewerNames: [...state.reviewers.map((reviewer) => reviewer.displayName), ...Object.values(record.names.reviewers ?? {})],
    leadReason: record.reason,
    // This request's own reference line is fine in a draft, and only that one (coord's review).
    reference: referenceFor(decisionId, requestId),
  };
  const row = (await deps.tables.customer_messages.find({ decision_id: decisionId, issue_id: requestId }, { limit: 1 }))[0];
  const kept = (await deps.tables.customer_message_drafts.find({ decision_id: decisionId, issue_id: requestId }, { orderBy: [['replaced_at', 'desc']], limit: 1 }))[0];
  const sample = state.isSample || state.clock.mode === 'frozen';
  const factsKey = factsKeyOf(facts, sample);
  // A draft is kept with the key of the facts it was written for: shown again only while they hold,
  // whatever else on the desk changed. A row from before keys were kept counts as written for the
  // decision's own facts.
  const draftKey = row !== undefined && row.send_marker !== null && FACTS_KEY.test(row.send_marker) ? row.send_marker : null;
  const draftOutOfDate = row !== undefined && row.send_state !== 'sent' && (draftKey !== null ? draftKey !== factsKey : live.changed);
  const fresh = row === undefined || draftOutOfDate;
  // Only said while something can still be sent; a decision that is no longer current says why instead.
  const changedSince = current && live.changed ? (fresh ? PLAN_CHANGED : PLAN_CHANGED_SAVED) : null;
  return {
    ok: true,
    context: { record, state, requestId, decisionId, facts, guard, current, row, kept, changedSince, draftOutOfDate, sample, factsKey, decided, whyNotCurrent, viewer: options.viewer ?? '' },
  };
}

const SEND_STATES: readonly SendState[] = ['not-sent', 'sending', 'sent', 'failed'];
const DRAFT_SOURCES: readonly DraftSource[] = ['template', 'rovo', 'lead'];

/**
 * Whether the saved draft is shared with this viewer (Astra's third review, 3.3). A draft is kept
 * even with problems, so its author loses nothing they typed; but text with problems can name
 * another request, its customer or the lead's private reason, and another lead may not be able to
 * open that request. So until a draft is free of problems, only its author sees it; anyone else gets
 * the plain template from this request's facts.
 */
function sharedWith(context: Context, row: Row<'customer_messages'>): boolean {
  return row.draft_by === context.viewer || draftProblems(row.draft_text, context.facts, context.guard).length === 0;
}

function viewOf(context: Context): CustomerMessageView {
  const { facts, row } = context;
  const template = draftTemplate(facts, context.sample);
  const fresh = row === undefined || (row.send_state !== 'sent' && (context.draftOutOfDate || !sharedWith(context, row)));
  const text = fresh ? template : row.draft_text;
  const state: SendState = row && (SEND_STATES as readonly string[]).includes(row.send_state) ? (row.send_state as SendState) : 'not-sent';
  const sent = state === 'sent';
  return {
    requestId: context.requestId,
    decisionId: context.decisionId,
    facts,
    draft: {
      text,
      source: !fresh && (DRAFT_SOURCES as readonly string[]).includes(row.draft_source) ? (row.draft_source as DraftSource) : 'template',
      savedAt: fresh ? null : row.draft_at,
    },
    problems: draftProblems(text, facts, context.guard),
    send: {
      state,
      sentAt: sent ? (row?.sent_at ?? null) : null,
      sentByName: sent ? (row?.sent_by_name ?? null) : null,
      sentText: sent ? (row?.sent_text ?? null) : null,
      problem: state === 'failed' ? (row?.problem ?? null) : null,
    },
    current: context.current,
    rovoPrompt: rovoPromptFor(facts, context.decisionId, context.factsKey),
    template,
    replacedLeadDraft: sent ? null : replacedLeadDraftOf(context, fresh),
    factsKey: context.factsKey,
    changedSince: context.changedSince,
    sample: context.sample,
    whyNotCurrent: context.whyNotCurrent,
    timeZone: context.state.clock.timeZone ?? 'UTC',
  };
}

/**
 * A lead's own words that are not the draft any more, so they can be put back: replaced by Rovo's
 * draft, set aside because the plan changed after they were written, or refused on a save because
 * the panel showed facts that no longer held. `null` when there are none, or the lead saved since.
 */
function replacedLeadDraftOf(context: Context, fresh: boolean): CustomerMessageView['replacedLeadDraft'] {
  const { row, kept } = context;
  // Earlier words go back only to the lead who wrote them (Astra's third review, 3.3).
  if (fresh && row !== undefined && row.draft_source === 'lead') {
    return row.draft_by === context.viewer && context.draftOutOfDate ? { text: row.draft_text, savedAt: row.draft_at, why: 'plan-changed' } : null;
  }
  if (kept === undefined || kept.source !== 'lead' || kept.saved_by !== context.viewer) return null;
  if (fresh || row === undefined) return { text: kept.draft_text, savedAt: kept.saved_at, why: 'plan-changed' };
  // Kept after the draft was saved: words a save refused. Kept as the draft was saved: Rovo's replaced them.
  if (kept.replaced_at > row.draft_at) return { text: kept.draft_text, savedAt: kept.saved_at, why: 'plan-changed' };
  if (row.draft_source === 'rovo') return { text: kept.draft_text, savedAt: kept.saved_at, why: 'rovo' };
  return null;
}

const stale = (context: Context, message: string) => err('STALE', message, { kind: 'message-stale' as const, view: viewOf(context) });

/** A new row for this request and decision, with `text` as its draft. */
function newRow(context: Context, text: string, source: DraftSource, by: string, at: string): Row<'customer_messages'> {
  return {
    decision_id: context.decisionId,
    issue_id: context.requestId,
    desk_id: context.state.deskId,
    draft_text: text,
    draft_source: source,
    draft_by: by,
    draft_at: at,
    send_state: 'not-sent',
    send_attempts: 0,
    // The key of the facts the draft was written for (see `contextOf`).
    send_marker: context.factsKey,
    sent_text: null,
    sent_by: null,
    sent_by_name: null,
    sent_at: null,
    comment_id: null,
    problem: null,
    updated_at: at,
  };
}

/** The row for this request and decision, made with `text` as its draft if there was none. */
async function ensureRow(deps: MessagesDeps, context: Context, text: string, source: DraftSource, by: string): Promise<Row<'customer_messages'>> {
  if (context.row) return context.row;
  const row = newRow(context, text, source, by, deps.now());
  const inserted = await deps.tables.customer_messages.insert(row);
  if (inserted.ok) return row;
  // Someone else made it a moment ago: use theirs.
  const found = (await deps.tables.customer_messages.find({ decision_id: context.decisionId, issue_id: context.requestId }, { limit: 1 }))[0];
  if (found === undefined) throw new Error('customer message row vanished');
  return found;
}

export interface SaveDraft {
  requestId: unknown;
  decisionId: unknown;
  text: unknown;
  source: Exclude<DraftSource, 'template'>;
  by: string;
  /**
   * The key of the facts the draft was written from (the view's `factsKey`). The panel always
   * sends it; the Rovo tool can't (its inputs are fixed), so its draft is checked by its words.
   */
  factsKey?: unknown;
}

/** Keeps a lead's earlier words in `customer_message_drafts`, so the panel can offer them back. */
async function keepLeadWords(deps: MessagesDeps, context: Context, text: string, by: string, savedAt: string, at: string): Promise<Row<'customer_message_drafts'>> {
  const kept: Row<'customer_message_drafts'> = {
    draft_id: createHash('sha256').update(`${context.decisionId}:${context.requestId}:${savedAt}:${at}`).digest('hex').slice(0, 40),
    decision_id: context.decisionId,
    issue_id: context.requestId,
    source: 'lead',
    draft_text: text,
    saved_by: by,
    saved_at: savedAt,
    replaced_at: at,
  };
  await deps.tables.customer_message_drafts.insert(kept);
  return kept;
}

/**
 * Words refused because the screen showed facts that no longer hold: kept aside, so nothing the lead
 * typed is lost. Not a plain draft (the old facts' or today's), which there is nothing to keep of.
 */
async function keepRefusedWords(deps: MessagesDeps, context: Context, text: unknown, by: string): Promise<Context> {
  if (typeof text !== 'string' || text.trim() === '' || text.length > CUSTOMER_MESSAGE_MAX) return context;
  if (text === draftTemplate(context.decided, context.sample) || text === draftTemplate(context.facts, context.sample)) return context;
  if (context.row !== undefined && context.row.draft_text === text && context.draftOutOfDate) return context;
  const at = deps.now();
  return { ...context, kept: await keepLeadWords(deps, context, text, by, at, at) };
}

/** Whether the key given is not today's: given and different, or missing while the plan has changed. */
const keyIsStale = (context: Context, factsKey: unknown) => {
  const given = typeof factsKey === 'string' ? factsKey : null;
  return given !== null ? given !== context.factsKey : context.changedSince !== null;
};

/** Keeps a draft, from the panel or from the Rovo tool. */
export async function saveDraft(deps: MessagesDeps, input: SaveDraft): Promise<Result<CustomerMessageView, ContextError['error'] | ReturnType<typeof stale>['error']>> {
  if (typeof input.text !== 'string') return err('INVALID_INPUT', 'Write the message first.');
  if (input.text.length > CUSTOMER_MESSAGE_MAX) return err('INVALID_INPUT', `The message is longer than ${CUSTOMER_MESSAGE_MAX.toLocaleString('en-US')} characters.`);
  const found = await contextOf(deps, input.requestId, input.decisionId, { viewer: input.by });
  if (!found.ok) return found.error;
  const context = found.context;
  if (!context.current) return stale(context, context.whyNotCurrent ?? OUT_OF_DATE);
  if (context.row?.send_state === 'sent') return stale(context, ALREADY_SENT);
  // Written from facts that are no longer today's: not kept as the draft, where it would come back
  // with today's key and could be sent (final review R-D). The lead's words are kept aside.
  if (input.source === 'lead' && keyIsStale(context, input.factsKey)) {
    return stale(await keepRefusedWords(deps, context, input.text, input.by), PLAN_CHANGED);
  }
  // A Rovo draft started from the panel's prompt carries the key of the facts it was given: when
  // they changed while Rovo wrote, it is refused, never stored with today's key (Astra's third
  // review, 5.3 #7). One Rovo started on its own carries none, and is checked by its words only.
  if (input.source === 'rovo' && typeof input.factsKey === 'string' && input.factsKey !== context.factsKey) {
    return stale(context, ROVO_LATE);
  }
  // On a sample desk every draft says so first, Rovo's too.
  const note = context.sample ? sampleNote(context.facts) : null;
  const text = note !== null && !input.text.includes(note) ? `${note}\n\n${input.text}` : input.text;
  if (text.length > CUSTOMER_MESSAGE_MAX) return err('INVALID_INPUT', `The message is longer than ${CUSTOMER_MESSAGE_MAX.toLocaleString('en-US')} characters with the sample notice.`);
  const at = deps.now();
  const row = context.row;
  // Rovo replacing a lead's own words (coord's review), or anything replacing a lead's draft that
  // was set aside because the plan changed: keep the lead's text, so it can be put back.
  if (row && row.draft_source === 'lead' && row.draft_text !== text && (input.source === 'rovo' || context.draftOutOfDate)) {
    await keepLeadWords(deps, context, row.draft_text, row.draft_by, row.draft_at, at);
  }
  const values = { draft_text: text, draft_source: input.source, draft_by: input.by, draft_at: at, send_marker: context.factsKey, updated_at: at };
  if (context.row) {
    await deps.tables.customer_messages.update({ decision_id: context.decisionId, issue_id: context.requestId }, values);
  } else {
    const inserted = await deps.tables.customer_messages.insert(newRow(context, text, input.source, input.by, at));
    if (!inserted.ok) await deps.tables.customer_messages.update({ decision_id: context.decisionId, issue_id: context.requestId }, values);
  }
  const after = await contextOf(deps, input.requestId, input.decisionId, { viewer: input.by });
  return after.ok ? ok(viewOf(after.context)) : after.error;
}

/** Sends the message once. See the file's comment for every check on the way. */
export async function sendMessage(deps: MessagesDeps, input: { requestId: unknown; decisionId: unknown; text: unknown; factsKey?: unknown }, caller: Caller) {
  const stored = await contextOf(deps, input.requestId, input.decisionId, { viewer: caller.accountId });
  if (!stored.ok) return stored.error;
  // Sent once: a repeat gets the first send back, whatever it says.
  if (stored.context.row?.send_state === 'sent') return ok(viewOf(stored.context));
  if (!stored.context.current) return stale(stored.context, stored.context.whyNotCurrent ?? OUT_OF_DATE);
  // Worked out again just now, on the requests as Jira has them (a due date changed or a request
  // resolved since the last sync counts), not only as the desk last saved them (final review R-D).
  const found = await contextOf(deps, input.requestId, input.decisionId, { readJira: true, viewer: caller.accountId });
  if (!found.ok) return found.error;
  const context = found.context;
  if (context.row?.send_state === 'sent') return ok(viewOf(context));
  if (!context.current) return stale(context, context.whyNotCurrent ?? OUT_OF_DATE);
  // The text goes only when the lead has read today's facts (the key the view gave them); without a
  // key, only while nothing has changed since the decision. The old text is never posted (final review #6).
  if (keyIsStale(context, input.factsKey)) return stale(await keepRefusedWords(deps, context, input.text, caller.accountId), PLAN_CHANGED);
  if (typeof input.text !== 'string') return err('INVALID_INPUT', 'Write the message first.');
  // On a sample desk the notice goes first, even when it was edited out of the box: it is put back
  // here, before the check and the post (Astra's second review, 5.3).
  const note = context.sample ? sampleNote(context.facts) : null;
  // The notice alone is not an update to the customer: the lead's own words must be there too
  // (Astra's third review, 8.3).
  if ((note === null ? input.text : input.text.split(note).join('')).trim() === '') {
    return err('INVALID_INPUT', PROBLEM_WORDS.empty, { kind: 'message-problems' as const, problems: [PROBLEM_WORDS.empty] });
  }
  const text = note !== null && !input.text.includes(note) ? `${note}\n\n${input.text}` : input.text;
  if (text.length > CUSTOMER_MESSAGE_MAX) return err('INVALID_INPUT', `The message is longer than ${CUSTOMER_MESSAGE_MAX.toLocaleString('en-US')} characters with the sample notice.`);
  const problems = draftProblems(text, context.facts, context.guard);
  if (problems.length > 0) return err('INVALID_INPUT', problems[0], { kind: 'message-problems' as const, problems });

  // Jira must still show the request to this lead.
  const seen = await canSeeRequest(deps.jira, context.facts.requestKey);
  if (!seen.ok) return err('FAILED', "Couldn't check the request in Jira. Try again in a moment.");
  // Jira must name this very issue for that key (a moved or renamed key could point elsewhere), and
  // everything from here on goes by that issue ID, never by the key (coord's review).
  if (!seen.data.visible || seen.data.issueId !== context.requestId) return err('NOT_VISIBLE', HIDDEN);
  const issue = context.requestId;

  const row = await ensureRow(deps, context, text, 'lead', caller.accountId);
  if (row.send_state === 'sent') return reread(deps, context);
  if (row.send_state === 'sending' && Date.parse(deps.now()) - Date.parse(row.updated_at) < SENDING_HOLD_MS) return reread(deps, context);

  const reference = referenceFor(context.decisionId, context.requestId);
  const body = withReference(text, reference);
  const key = { decision_id: context.decisionId, issue_id: context.requestId };
  // Claim it at the attempt count read: of two sends at once, only one gets on.
  const claimed = await deps.tables.customer_messages.update(
    { ...key, send_attempts: row.send_attempts },
    // The text claimed was checked against today's facts: it is kept with their key.
    { send_state: 'sending', send_attempts: row.send_attempts + 1, send_marker: context.factsKey, draft_text: text, sent_by: caller.accountId, problem: null, updated_at: deps.now() },
  );
  if (claimed === 0) return reread(deps, context);
  // The final writes land only while this send still holds the row: a send that took over since
  // (after the hold) is never overwritten (coord's review).
  const held = { ...key, send_attempts: row.send_attempts + 1 };

  const authors = new Set([...context.state.leads, caller.accountId, ...(row.sent_by ? [row.sent_by] : [])]);
  /**
   * Records the send. A comment found already in Jira (a lost reply, a run cut off) is recorded with
   * the words and author Jira holds, not this attempt's, which may differ (Astra's third review, 8.3).
   */
  const markSent = async (commentId: string, found?: FoundComment) => {
    const me = await myself(deps.jira, 'user');
    const byCaller = found === undefined || found.authorId === caller.accountId;
    await deps.tables.customer_messages.update(held, {
      send_state: 'sent',
      comment_id: commentId,
      sent_text: found?.body ?? body,
      sent_by: found?.authorId ?? caller.accountId,
      sent_by_name: byCaller && me.ok ? me.data.displayName : null,
      sent_at: deps.now(),
      problem: null,
      updated_at: deps.now(),
    });
    return reread(deps, context);
  };
  const markFailed = async (problem: string) => {
    const marked = await deps.tables.customer_messages.update(held, { send_state: 'failed', problem: problem.slice(0, 500), updated_at: deps.now() });
    // Taken over meanwhile: the newer send owns the row now; say what it shows.
    if (marked === 0) return reread(deps, context);
    return err('FAILED', problem);
  };

  // Posted already by a run that stopped before it could record it?
  const before = await findSentComment(deps.jira, issue, reference, authors);
  if (!before.ok) return markFailed(SEND_PROBLEM[before.error.kind]);
  // An earlier try may have posted it, and the app couldn't read every comment to rule that out: it
  // never posts again on a guess (Astra's third review, 8.3). Before any try nothing can be there.
  if (before.data === 'incomplete' && row.send_attempts > 0) return markFailed(UNCHECKED);
  if (before.data !== null && before.data !== 'incomplete') return markSent(before.data.commentId, before.data);

  const posted = await postPublicComment(deps.jira, issue, body);
  if (posted.ok) return markSent(posted.data.commentId);
  // Failed, or the reply was lost: Jira may have kept it. Look before anyone tries again.
  const after = await findSentComment(deps.jira, issue, reference, authors);
  if (after.ok && after.data !== null && after.data !== 'incomplete') return markSent(after.data.commentId, after.data);
  return markFailed(SEND_PROBLEM[posted.error.kind]);
}

async function reread(deps: MessagesDeps, context: Context) {
  const again = await contextOf(deps, context.requestId, context.decisionId, { viewer: context.viewer });
  return again.ok ? ok(viewOf(again.context)) : again.error;
}

/**
 * Whether the caller can open this request in Jira (second final review, 5.1 #2). Being a lead of
 * the desk is not enough: Jira can keep one request from some agents (work item security), and its
 * customer's messages, facts and drafts belong to it. Fails closed: on any doubt, no.
 */
async function canOpen(deps: MessagesDeps, caller: Caller, requestId: string): Promise<boolean> {
  try {
    return (await (deps.visibility ?? jiraVisibility(deps.jira))(caller, [requestId])).has(requestId);
  } catch {
    return false;
  }
}

/**
 * Every message resolver checks first that the caller can open the request, before anything about
 * its message is read out or changed: the draft, the earlier words, the text sent, the facts, and
 * the out-of-date and already-sent answers too.
 */
async function gated<T>(deps: MessagesDeps, caller: Caller, requestId: unknown, then: () => Promise<T>): Promise<T | ReturnType<typeof err<'INVALID_INPUT' | 'NOT_VISIBLE'>>> {
  if (!isText(requestId)) return err('INVALID_INPUT');
  if (!(await canOpen(deps, caller, requestId))) return err('NOT_VISIBLE', NOT_OPENABLE);
  return then();
}

export function messagesService(deps: MessagesDeps): ServiceTable {
  return {
    async getCustomerMessage({ requestId, decisionId }, caller) {
      return gated(deps, caller, requestId, async () => {
        const found = await contextOf(deps, requestId, decisionId, { viewer: caller.accountId });
        return found.ok ? ok(viewOf(found.context)) : found.error;
      });
    },
    async saveCustomerMessage({ requestId, decisionId, text, factsKey }, caller) {
      return gated(deps, caller, requestId, () => saveDraft(deps, { requestId, decisionId, text, factsKey, source: 'lead', by: caller.accountId }));
    },
    async sendCustomerMessage({ requestId, decisionId, text, factsKey }, caller) {
      return gated(deps, caller, requestId, () => sendMessage(deps, { requestId, decisionId, text, factsKey }, caller));
    },
  };
}

/** The resolver names this service answers. */
export const MESSAGES_RESOLVERS: readonly ResolverName[] = ['getCustomerMessage', 'saveCustomerMessage', 'sendCustomerMessage'];

/** The message resolvers on the real store and Jira, for the resolver table (wired by L1). */
export function liveMessagesServices(): ServiceTable {
  const build = async (): Promise<ServiceTable> => {
    const [{ forgeTransport, jiraClient: makeClient }, { forgeRunner }, { sqlTables }] = await Promise.all([
      import('../../jira/client'),
      import('../../store/sql'),
      import('../../store/tables'),
    ]);
    return messagesService({ tables: sqlTables(await forgeRunner()), jira: makeClient(await forgeTransport()), now: () => new Date().toISOString() });
  };
  return storeGated(MESSAGES_RESOLVERS, build);
}
