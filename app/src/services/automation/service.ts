/**
 * The Jira Automation action "Honest Queue: check promise impact" (wave 2, J).
 *
 * A rule step such as "when the due date changes, check promise impact, then if
 * {{impact.newlyLate}} > 0 tell the desk lead". It weighs the request as if it were taken now, the
 * same way the rush alert does (`weighTakenNow`), and changes nothing.
 *
 * - Who runs it comes from the platform's context, never from the inputs (Forge: "never rely on
 *   values passed as inputs to perform critical checks like authorization").
 * - That account must be an agent of the request's space and able to open the request (issue
 *   security), asked of Jira as the app (`permissions/check`), as the Rovo tools do. Jira not
 *   answering reads as no access. No access and no desk get the same words.
 * - The output can travel anywhere a rule sends it (email, chat), so it gives counts and dates and
 *   never another request's key or title.
 * - An answer is reused for 10 minutes per input (the desk's revision, Jira's due date and the day),
 *   so a rule firing on every update doesn't redo the work. The access check runs every time first.
 * - Bad input or no access answer `{ errors }`: Automation stops the rule, marks the action failed
 *   and shows the message in the rule's audit log (Forge manifest reference, "Communicating errors").
 */
import { createHash } from 'node:crypto';
import { formatDay, type IsoDate, type IsoDateTime } from '../../../shared/dates';
import { fairestHeadline } from '../../../shared/wording';
import type { CheckImpactOutputs, CheckImpactReply } from '../../../shared/automation';
import { checkPermissions } from '../../jira/adapters';
import type { JiraClient } from '../../jira/client';
import { canView } from '../access';
import { freshFields, weighTakenNow } from '../alert/service';
import { todayIn } from '../desk/model';
import { loadDesk, type DeskTables } from '../desk/store';
import type { Tables } from '../../store/tables';
import { memberRow } from '../desk/membership';

export interface AutomationDeps {
  tables: DeskTables & Pick<Tables, 'automation_results'>;
  jira: JiraClient;
  now(): string;
}

/** What Automation hands the function: the inputs, and the rule's Jira context where there is one. */
export interface CheckImpactPayload {
  requestKey?: unknown;
  context?: { jira?: { issueKey?: unknown } } | null;
  [key: string]: unknown;
}

export interface AutomationContext {
  principal?: { accountId?: unknown } | null;
  accountId?: unknown;
  [key: string]: unknown;
}

/** How long an answer is reused for the same inputs. */
export const REUSE_MINUTES = 10;

const KEY = /^[A-Z][A-Z0-9_]{0,254}-[1-9]\d{0,17}$/;

const errors = (message: string): CheckImpactReply => ({ errors: [{ message }] });
const notVisible = (key: string) => errors(`${key} is not on an Honest Queue desk that the rule's account can see.`);

const keyFrom = (value: unknown): string | null => {
  const key = typeof value === 'string' ? value.trim().toUpperCase() : '';
  return KEY.test(key) ? key : null;
};

export async function checkImpact(deps: AutomationDeps, payload: CheckImpactPayload, context: AutomationContext): Promise<CheckImpactReply> {
  const raw = context?.principal?.accountId ?? context?.accountId;
  const accountId = typeof raw === 'string' && raw !== '' ? raw : null;
  if (accountId === null) return errors('Honest Queue could not tell which account runs this rule.');
  const key = keyFrom(payload?.requestKey) ?? keyFrom(payload?.context?.jira?.issueKey);
  if (key === null) return errors('Give the Jira key of the request, for example {{issue.key}} or DESK-42.');

  // Only live desks count (Remove sample data keeps old rows), and exactly one must hold the request.
  // A done row left on an old desk after a move doesn't count against the open one (Astra's third review, 3.5).
  const member = await memberRow(deps.tables, { issueKey: key });
  if (member === null) return notVisible(key);
  const { issueId, deskId, projectId } = { issueId: member.row.issue_id, deskId: member.row.desk_id, projectId: member.desk.project_id };

  const held = await checkPermissions(deps.jira, { accountId, projectId, projectPermissions: ['BROWSE_PROJECTS', 'SERVICEDESK_AGENT', 'ADMINISTER_PROJECTS'], issueIds: [issueId] });
  if (!held.ok) return notVisible(key);
  const rights = { browse: held.data.project.BROWSE_PROJECTS === true, agent: held.data.project.SERVICEDESK_AGENT === true, spaceAdmin: held.data.project.ADMINISTER_PROJECTS === true };
  if (!canView(rights) || !(held.data.issues.BROWSE_PROJECTS ?? []).includes(issueId)) return notVisible(key);

  const loaded = await loadDesk(deps.tables, { deskId });
  if (loaded.kind === 'none') return notVisible(key);
  const request = loaded.state.requests.find((candidate) => candidate.id === issueId);
  if (request === undefined) return notVisible(key);
  if (request.state === 'done') return { newlyLate: 0, safePlace: null, fairestPlace: null, rushFinish: null, summary: `${key} is done, so nobody's dates depend on it.` };

  // Jira's due date now; if Jira can't say, the desk's recorded one.
  let due: string | null | undefined;
  try {
    const fresh = await freshFields(deps.jira, issueId);
    due = typeof fresh === 'string' ? undefined : fresh.duedate;
  } catch {
    due = undefined;
  }

  const now = deps.now();
  const fingerprint = createHash('sha256')
    .update(JSON.stringify({ answer: 2, revision: loaded.state.revision, due: due === undefined ? 'recorded' : due, day: todayIn(loaded.state.clock.timeZone, now) }))
    .digest('hex');
  const stored = (await deps.tables.automation_results.find({ issue_id: issueId, fingerprint }, { limit: 1 }))[0];
  if (stored !== undefined && stored.expires_at > now) return stored.result_json;

  const outputs = answer(key, loaded.state, issueId, due, now);
  if (outputs === null) return notVisible(key);
  // One row per request: older answers go first. A race between two runs just keeps the first row.
  await deps.tables.automation_results.removeBefore({ issue_id: issueId }, { column: 'expires_at', value: '9999-12-31T23:59:59.999Z' });
  await deps.tables.automation_results.insert({
    issue_id: issueId,
    fingerprint,
    result_json: outputs,
    created_at: now as IsoDateTime,
    expires_at: new Date(Date.parse(now) + REUSE_MINUTES * 60_000).toISOString() as IsoDateTime,
  });
  return outputs;
}

function answer(key: string, state: Parameters<typeof weighTakenNow>[0], issueId: string, due: string | null | undefined, now: string): CheckImpactOutputs | null {
  const { built } = weighTakenNow(state, issueId, due, now);
  if (built.kind === 'incomplete') {
    return { newlyLate: 0, safePlace: null, fairestPlace: null, rushFinish: null, summary: `${key} has no review steps yet, so Honest Queue can't date it. A desk lead adds them in its Honest Queue panel.` };
  }
  if (built.kind !== 'built') return null;

  const byKind = (kind: string) => built.comparison.offers.find((offer) => offer.placement.kind === kind);
  const top = byKind('top')!;
  const safe = byKind('no-new-missed-promises');
  const fair = byKind('fairest');
  const newlyLate = top.impacts.filter((impact) => impact.newlyLate).length;
  const rushFinish = (top.rush?.finish ?? null) as IsoDate | null;
  const safePlace = safe !== undefined && safe.outcome === 'placed' && safe.position !== null ? safe.position + 1 : null;
  const fairestPlace = fair !== undefined && fair.outcome === 'placed' && fair.position !== null ? fair.position + 1 : null;
  // F's headline names nobody: safe in an email or a chat message.
  const fairWords =
    fair !== undefined && fair.position !== null ? ` ${fairestHeadline(fair.position, fair.newlyLate.length, fair.fairest?.dependsOn.length ?? 0, fair.searched)}` : '';
  const finishWords = rushFinish === null ? 'it could not be dated' : `it would finish ${formatDay(rushFinish)}`;
  const lateWords = newlyLate === 0 ? 'nobody would newly miss a promised date' : `${newlyLate} ${newlyLate === 1 ? 'request' : 'requests'} would newly miss a promised date`;
  const safeWords =
    newlyLate === 0 ? '' : safePlace === null ? ' There is no place where nobody newly misses one.' : ` At place ${safePlace} nobody newly misses one.`;
  return {
    newlyLate,
    safePlace,
    fairestPlace,
    rushFinish,
    summary: `If ${key} were taken now, ${finishWords} and ${lateWords}.${safeWords}${fairWords} Only a desk lead can decide, in Honest Queue.`,
  };
}
