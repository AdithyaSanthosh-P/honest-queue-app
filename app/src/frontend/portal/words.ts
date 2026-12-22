/**
 * The words a requester reads in the portal (plan T-307). Every line is built only from the
 * fields of their own `PortalPromise`: their promised date, the date expected now, and, if an
 * approved decision moved their request, the day and the kind of reason. Nothing names another
 * request, another customer, a reviewer or the lead's own words. No Forge imports.
 */
import { formatDay, REASON_CATEGORY_LABELS, type IsoDate, type PortalPromise, type ReasonCategory } from '../../../shared';

/** The promise as the panel shows it. */
export type ShownPromise = Extract<PortalPromise, { state: 'promised' }>;

/** "Promised by Wed 6 Jan". */
export function promisedLine(promisedDate: IsoDate): string {
  return `Promised by ${formatDay(promisedDate)}`;
}

/** The date expected now, and how it compares with the promise. */
export function expectedLine(promise: Pick<ShownPromise, 'expected' | 'expectedFinish'>): string {
  // A date that rests on work not sized yet is no promise: say so plainly (final review #7).
  if (promise.expected === 'needs-info') return NEEDS_INFO_WORDS;
  // Anything but a date with a known "on time" or "late" reads as no date: never guess "on time".
  if (promise.expectedFinish === null || (promise.expected !== 'late' && promise.expected !== 'on-time')) {
    return "The team doesn't have an expected finish date for this yet.";
  }
  const day = formatDay(promise.expectedFinish);
  return promise.expected === 'late' ? `Now expected by ${day}, later than promised.` : `Now expected by ${day}, on time.`;
}

/** "a leadership priority": the reason's label, as it reads inside a sentence. `null` for a category this screen doesn't know. */
export function reasonWords(category: ReasonCategory): string | null {
  const label = Object.hasOwn(REASON_CATEGORY_LABELS, category) ? REASON_CATEGORY_LABELS[category] : undefined;
  return label === undefined ? null : label.charAt(0).toLowerCase() + label.slice(1);
}

/** "The team moved your request on Mon 4 Jan because of a leadership priority." */
export function movedLine(moved: NonNullable<ShownPromise['moved']>): string {
  const day = formatDay(moved.on);
  // A category this screen doesn't know is left out, as if there were none.
  const reason = moved.reasonCategory === null ? null : reasonWords(moved.reasonCategory);
  return reason === null ? `The team moved your request on ${day}.` : `The team moved your request on ${day} because of ${reason}.`;
}

/** Under the dates, so nobody reads the expected date as a guarantee. */
export const EXPECTED_NOTE = "The expected date comes from the team's plan today, and can change if the plan changes.";

/** When the plan has a date but can't be sure of it yet. */
export const NEEDS_INFO_WORDS = 'The team needs more information before it can give you a firm date.';

/** On the sample desk: its dates are pinned to one day, so a visitor never reads them as real. */
export const SAMPLE_WORDS = 'This is a sample request on a practice desk. Its plan is pinned to one day, so the dates here are from that day, not today.';
