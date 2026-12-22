/**
 * Plain words for the scheduler's data. The request panel, the internal note
 * and the tools all use these, so they say the same thing about the same day.
 */
import { formatDay } from './dates';
import type { NameDirectory } from './desk';
import type { Blocker, DayState, Divergence, FairestPlace, MissingInput, Placement, Wait } from './scheduler';

function reviewerName(names: NameDirectory, id: string): string {
  return names.reviewers[id] ?? 'Someone';
}

function requestLabel(names: NameDirectory, id: string): string {
  return names.requests[id]?.key || 'another request';
}

function joinWords(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** "Maya is away" or "Ana is working on DESK-12". */
export function describeBlocker(blocker: Blocker, names: NameDirectory): string {
  const who = reviewerName(names, blocker.reviewer);
  return blocker.why === 'away' ? `${who} is away` : `${who} is working on ${requestLabel(names, blocker.request)}`;
}

/**
 * Why a request got no work on one day.
 * "Privacy: Maya only. Maya is away." / "Legal: Ana is working on DESK-12 and Ben is away."
 */
export function describeWait(wait: Wait, names: NameDirectory): string {
  const team = names.teams[wait.detail.team] ?? 'The team';
  const blockers = wait.detail.blockers.map((blocker) => describeBlocker(blocker, names));
  if (blockers.length === 0) return `${team}: nobody can do this step.`;
  if (wait.detail.limitedTo === 'team') return `${team}: ${joinWords(blockers)}.`;
  const who = reviewerName(names, wait.detail.blockers[0].reviewer);
  const limit = wait.detail.limitedTo === 'named' ? `${who} only` : `${who} started this step and keeps it`;
  return `${team}: ${limit}. ${joinWords(blockers)}.`;
}

/** What a request was doing on one day: "Ana works on it." / "Waits. Privacy: Maya only. Maya is away." */
export function describeDay(state: DayState, names: NameDirectory): string {
  if (state.kind === 'work') return `${reviewerName(names, state.slot.reviewer)} works on it.`;
  if (state.kind === 'wait') return `Waits. ${describeWait(state.wait, names)}`;
  return 'Nothing planned.';
}

/** "From Tue 5 Jan: waits. Legal: Ana is working on DESK-42 and Ben is away. Before, Ana worked on it that day." */
export function describeDivergence(divergence: Divergence, names: NameDirectory): string {
  const after = describeDay(divergence.after, names);
  const before =
    divergence.before.kind === 'work'
      ? ` Before, ${reviewerName(names, divergence.before.slot.reviewer)} worked on it that day.`
      : '';
  return `${formatDay(divergence.date)}: ${after}${before}`;
}

/** "At the top of the queue", "Just after DESK-12", "Not now". */
export function describePlacement(placement: Placement, names: NameDirectory): string {
  switch (placement.kind) {
    case 'top':
      return 'At the top of the queue';
    case 'bottom':
      return 'At the bottom of the queue';
    case 'before':
      return `Just ahead of ${requestLabel(names, placement.request)}`;
    case 'after':
      return `Just after ${requestLabel(names, placement.request)}`;
    case 'position':
      return `At place ${placement.index + 1} in the queue`;
    case 'no-new-missed-promises':
      return 'At the highest place with no new missed promises';
    case 'fairest':
      return 'At the fairest place';
    case 'defer':
      return 'Not now';
  }
}

/** 1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st. */
export function ordinal(n: number): string {
  const lastTwo = n % 100;
  if (lastTwo >= 11 && lastTwo <= 13) return `${n}th`;
  if (n % 10 === 1) return `${n}st`;
  if (n % 10 === 2) return `${n}nd`;
  if (n % 10 === 3) return `${n}rd`;
  return `${n}th`;
}

/**
 * "Fairest place: 3rd. Nobody newly late." `position` is 0 first; `newlyLate` counts requests that
 * newly miss a promise; `dependsOn` counts the requests with no size yet the answer rests on.
 */
export function fairestHeadline(position: number, newlyLate: number, dependsOn = 0, searched?: { checked: number; total: number }): string {
  const late = newlyLate === 0 ? 'Nobody newly late.' : newlyLate === 1 ? '1 request newly late.' : `${newlyLate} requests newly late.`;
  const rests = dependsOn === 0 ? '.' : `, but it depends on ${dependsOn === 1 ? 'a request' : `${dependsOn} requests`} with no size yet.`;
  // A scan cut off by its time limit never claims to have tried every place (review of F, last round, 2).
  const lead = searched !== undefined && searched.checked < searched.total ? `Fairest of the ${searched.checked} places checked` : 'Fairest place';
  return `${lead}: ${ordinal(position + 1)}${rests} ${late}`;
}

/**
 * How the fairest place was found: how many places were tried, what it is sure to cost, and what
 * can't be told yet. A promise is only called kept or missed when no missing input can change it
 * (Codex's review of F, SHOULD 3).
 */
export function fairestDetail(fairest: FairestPlace, names: NameDirectory): string {
  const label = (ids: readonly string[]) => joinWords(ids.map((id) => requestLabel(names, id)));
  const parts: string[] = [];
  if (fairest.total === 1) parts.push('The queue is empty, so the top is the only place.');
  else if (fairest.checked < fairest.total) {
    parts.push(`Checked ${fairest.checked} of ${fairest.total} places before the time ran out; this is the fairest of those.`);
  } else parts.push(fairest.missedPromises === 0 ? `All ${fairest.total} places tried.` : `All ${fairest.total} places tried; none has fewer sure misses.`);
  const open = fairest.uncertain.length + fairest.unknown.length;
  // Only a rush request with a promise of its own is among the promises counted (review of F, last round, 4).
  const included = fairest.rushPromised ? ", the rush request's own included" : '';
  if (fairest.missedPromises === 0) {
    parts.push(open === 0 ? `Here every promise is kept${included}.` : `Here no promise is sure to be missed${included}.`);
  } else {
    const missed = fairest.missedPromises === 1 ? '1 promise is' : `${fairest.missedPromises} promises are`;
    const days = fairest.overdueDays === 1 ? '1 working day' : `${fairest.overdueDays} working days`;
    parts.push(`Here ${missed} sure to be missed${included}, ${fairest.overdueAtLeast ? 'at least ' : ''}${days} late in all.`);
  }
  const cantTell: string[] = [];
  if (fairest.uncertain.length > 0) cantTell.push(`${label(fairest.uncertain)} could change`);
  if (fairest.unknown.length > 0) cantTell.push(`${label(fairest.unknown)} ${fairest.unknown.length === 1 ? 'has' : 'have'} no date yet`);
  if (cantTell.length > 0) parts.push(`Can't tell yet: ${cantTell.join('; ')}.`);
  // Coord's tie-break puts the rush's own miss after anyone else's: say what it costs the rush.
  if (fairest.rushDaysLate !== null && fairest.rushDaysLate > 0) {
    parts.push(`The rush request itself would finish ${fairest.rushDaysLate === 1 ? 'a working day' : `${fairest.rushDaysLate} working days`} after it was wanted.`);
  }
  // The requests the open questions rest on, unless they were just named as having no date.
  const waitingOn = fairest.dependsOn.filter((id) => !fairest.unknown.includes(id));
  if (waitingOn.length > 0) parts.push(`That depends on ${label(waitingOn)} getting ${waitingOn.length === 1 ? 'its' : 'their'} steps and sizes.`);
  return parts.join(' ');
}

/** "No steps yet", "Step 2 has no size". */
export function describeMissing(missing: MissingInput): string {
  if (missing.what === 'steps' || missing.step === null) return 'No review steps yet';
  const step = `Step ${missing.step + 1}`;
  if (missing.what === 'size') return `${step} has no size`;
  if (missing.what === 'team') return `${step} has no team`;
  return `Nobody on the desk can do ${step.toLowerCase()}`;
}

/** The wording for a date, everywhere one is shown. */
export const EARLIEST_FINISH_LABEL = 'Earliest finish';
export const EARLIEST_FINISH_HELP = 'Earliest finish in this queue order, based on recorded inputs.';
