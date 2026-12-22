/**
 * The customer message's pure parts (wave 2, feature B): no Jira, no storage, no `@forge/*`.
 *
 *  - `factsFor`: the facts one customer may see about one decision that moved their request.
 *  - `referenceFor` / `withReference`: the short reference line that marks the sent comment, so a
 *    retry finds it instead of posting twice.
 *  - Re-exported from `shared/messages.ts`, where the stand-in can use them too: `templateDraft`,
 *    `rovoPromptFor` and `draftProblems` (the check every draft passes before it can be sent).
 */
import { createHash } from 'node:crypto';
import { formatDay, isIsoDate, type IsoDate } from '../../../shared/dates';
import { customerFactsOf, templateDraft, type CustomerFacts } from '../../../shared/messages';
import type { DecisionRecord } from '../../../shared/offers';
import type { DateStatus, RequestId } from '../../../shared/scheduler';
import { todayIn } from '../desk/model';

// ---------------------------------------------------------------- the facts

/**
 * The facts for the customer of `requestId`, or `null` when this decision didn't move it. The day it
 * moved is in the desk's zone; on a desk whose clock is pinned (the sample), it is the plan's own day,
 * so the story matches the dates around it. The real moment stays in `approvedAt`, for the audit.
 */
export function factsFor(record: DecisionRecord, requestId: RequestId, timeZone: string | undefined): CustomerFacts | null {
  return customerFactsOf(record, requestId, movedOnOf(record, timeZone));
}

/** The day a decision changed the plan, as a customer is told it. */
export function movedOnOf(record: Pick<DecisionRecord, 'approvedAt' | 'effectiveDate' | 'clock'>, timeZone: string | undefined): IsoDate {
  return record.clock?.mode === 'frozen' && isIsoDate(record.effectiveDate) ? record.effectiveDate : todayIn(timeZone, record.approvedAt);
}

/** The first line of a draft on a sample desk, so nobody reads its pinned dates as real ones. */
export function sampleNote(facts: CustomerFacts): string {
  return `This is a sample message from the Honest Queue practice desk. Its plan is pinned to ${formatDay(facts.movedOn)}, so the dates below are from that day.`;
}

/** The plain draft, with the sample note first on a sample desk. */
export function draftTemplate(facts: CustomerFacts, sample: boolean): string {
  const plain = templateDraft(facts);
  return sample ? `${sampleNote(facts)}\n\n${plain}` : plain;
}

/**
 * The facts as they stand on today's plan: the promise, the expected finish and whether it is late
 * now. A date the plan can't vouch for (not firm) is no date. `changed`: anything the decision's
 * facts say is no longer true.
 */
export function liveFactsOf(
  facts: CustomerFacts,
  now: { promisedDate: IsoDate | null; status: DateStatus | null; finish: IsoDate | null },
): { facts: CustomerFacts; changed: boolean } {
  const finishAfter = now.status === 'firm' ? now.finish : null;
  const lateAfter = now.promisedDate === null || finishAfter === null ? null : finishAfter > now.promisedDate;
  const changed = finishAfter !== facts.finishAfter || now.promisedDate !== facts.promisedDate || lateAfter !== facts.lateAfter;
  if (!changed) return { facts, changed };
  // How much later than before is not known any more once the plan has moved on its own.
  return { facts: { ...facts, promisedDate: now.promisedDate, finishAfter, lateAfter, workingDaysLater: 0 }, changed };
}

/** A short key for a set of facts: the send carries it back, so it goes only with what the lead read. */
export function factsKeyOf(facts: CustomerFacts, sample: boolean): string {
  return createHash('sha256').update(JSON.stringify({ facts, sample })).digest('hex').slice(0, 16);
}

export { draftProblems, PROBLEM_WORDS, rovoPromptFor, templateDraft, type DraftGuard } from '../../../shared/messages';

// ---------------------------------------------------------------- the reference

/** "HQ-1A2B3C4D": the same for one decision and one request, and on its own line in the sent comment. */
export function referenceFor(decisionId: string, requestId: RequestId): string {
  return `HQ-${createHash('sha256').update(`${decisionId}:${requestId}`).digest('hex').slice(0, 8).toUpperCase()}`;
}

/** The reference line as the comment carries it. */
export const referenceLine = (reference: string) => `Reference: ${reference}`;

/** The text with the reference line at the end, once. */
export function withReference(text: string, reference: string): string {
  const trimmed = text.trimEnd();
  const line = referenceLine(reference);
  return trimmed.endsWith(line) ? trimmed : `${trimmed}\n\n${line}`;
}
