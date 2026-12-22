/**
 * Plain words for the day grid and for one date opened up (plan T-304). Built on the shared
 * per-day wording (`shared/wording.ts`), so the panel, the note and the tools say the same thing
 * about the same day. No Forge imports.
 *
 * One step reads: "Privacy: Maya only. Maya is out Wed 6 Jan. Starts Thu."
 */
import {
  describeBlocker,
  formatDay,
  type DateStatus,
  type DayColumn,
  type DayState,
  type ExplainedStep,
  type GridCell,
  type IsoDate,
  type NameDirectory,
  type RequestId,
  type Wait,
} from '../../../shared';
import { addDays } from '../../../shared/dates';

function joinWords(parts: readonly string[], last = 'and'): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} ${last} ${parts[parts.length - 1]}`;
}

const reviewerName = (names: NameDirectory, id: string): string => names.reviewers[id] ?? 'Someone';

/** "Wed 6 Jan" or "Mon 11 Jan to Wed 13 Jan". */
export function dayRangeWords(from: IsoDate, to: IsoDate): string {
  return from === to ? formatDay(from) : `${formatDay(from)} to ${formatDay(to)}`;
}

/** "Wed": the weekday alone, for a day that follows one just named. */
const weekdayWords = (date: IsoDate): string => formatDay(date).split(' ')[0];

/** Who may do a step: "Maya only", "Ben or Ana", "Ana started this step and keeps it". */
export function eligibleWords(step: Pick<ExplainedStep, 'eligible' | 'limitedTo'>, names: NameDirectory): string {
  const people = step.eligible.map((id) => reviewerName(names, id));
  if (people.length === 0) return 'nobody on the desk can do it';
  if (step.limitedTo === 'owner') return `${people[0]} started this step and keeps it`;
  if (people.length === 1) return `${people[0]} only`;
  return joinWords(people, 'or');
}

/** "Maya is out" or "Ana is working on DESK-12": one word for away, "out", everywhere here (review). */
function blockerWords(blocker: Wait['detail']['blockers'][number], names: NameDirectory): string {
  return blocker.why === 'away' ? `${reviewerName(names, blocker.reviewer)} is out` : describeBlocker(blocker, names);
}

/** Why one wait happened, as a phrase; the same phrase on two days means the same reason. */
function waitPhrase(wait: Wait, names: NameDirectory): { phrase: string; allAway: boolean } {
  const blockers = wait.detail.blockers;
  if (blockers.length === 0) return { phrase: 'nobody can do it', allAway: false };
  if (blockers.every((blocker) => blocker.why === 'away')) {
    const who = blockers.map((blocker) => reviewerName(names, blocker.reviewer));
    return { phrase: `${joinWords(who)} ${who.length === 1 ? 'is' : 'are'} out`, allAway: true };
  }
  return { phrase: joinWords(blockers.map((blocker) => blockerWords(blocker, names))), allAway: false };
}

/** The waits of one step, run together where the reason stays the same on following days. */
export function waitRuns(step: ExplainedStep, names: NameDirectory): Array<{ from: IsoDate; to: IsoDate; words: string }> {
  return runsOf(step, names);
}

function runsOf(step: ExplainedStep, names: NameDirectory): Array<{ from: IsoDate; to: IsoDate; words: string }> {
  const runs: Array<{ from: IsoDate; to: IsoDate; phrase: string; allAway: boolean; last: number }> = [];
  step.timeline.forEach((day, index) => {
    if (day.state.kind !== 'wait') return;
    const { phrase, allAway } = waitPhrase(day.state.wait, names);
    const previous = runs[runs.length - 1];
    if (previous && previous.phrase === phrase && previous.last === index - 1) {
      previous.to = day.date;
      previous.last = index;
    } else runs.push({ from: day.date, to: day.date, phrase, allAway, last: index });
  });
  return runs.map((run) => ({
    from: run.from,
    to: run.to,
    words: run.allAway ? `${run.phrase} ${dayRangeWords(run.from, run.to)}.` : `${dayRangeWords(run.from, run.to)}: ${run.phrase}.`,
  }));
}

/**
 * One step in a sentence or three, in the order things happen: who may do it, each wait before
 * the work starts, the start, any wait after it, and the finish.
 * "Privacy: Maya only. Maya is out Wed 6 Jan. Starts Thu."
 * `status` is the request's: past the plan's last day, an unplanned step says so.
 */
export function stepSummary(step: ExplainedStep, names: NameDirectory, status?: DateStatus): string {
  const team = step.team === null ? null : (names.teams[step.team] ?? 'The team');
  if (team === null) return 'This step has no team yet.';
  const parts = [`${team}: ${eligibleWords(step, names)}.`];
  const runs = runsOf(step, names);
  if (step.start === null) {
    for (const run of runs) parts.push(run.words);
    if (step.days === 0) parts.push('Already done.');
    else parts.push(status === 'past-horizon' ? 'Not reached in the days this desk plans for.' : 'Not planned yet.');
    return parts.join(' ');
  }
  const startDay = step.start;
  const before = runs.filter((run) => run.to < startDay);
  const after = runs.filter((run) => run.from > startDay);
  for (const run of before) parts.push(run.words);
  // Just after a day already named, the weekday is enough: "out Wed 6 Jan. Starts Thu."
  const lastNamed = before.length === 0 ? null : before[before.length - 1].to;
  const start = lastNamed !== null && startDay <= addDays(lastNamed, 6) ? weekdayWords(startDay) : formatDay(startDay);
  const finishes = step.finish !== null && step.finish !== startDay ? formatDay(step.finish) : null;
  if (after.length === 0) {
    parts.push(finishes === null ? `Starts ${start}.` : `Starts ${start}, finishes ${finishes}.`);
  } else {
    parts.push(`Starts ${start}.`);
    for (const run of after) parts.push(run.words);
    if (finishes !== null) parts.push(`Finishes ${finishes}.`);
  }
  return parts.join(' ');
}

/** What a step was doing one day: "Maya works on it." / "Waits. Privacy: Maya only. Maya is out." */
function dayWords(step: ExplainedStep, state: DayState, names: NameDirectory): string {
  if (state.kind === 'work') return `${reviewerName(names, state.slot.reviewer)} works on it.`;
  if (state.kind === 'idle') return 'Nothing planned.';
  const detail = state.wait.detail;
  const team = names.teams[detail.team] ?? 'The team';
  const { phrase } = waitPhrase(state.wait, names);
  const sentence = phrase.charAt(0).toUpperCase() + phrase.slice(1);
  if (detail.blockers.length === 0) return `Waits. ${team}: nobody can do this step.`;
  if (detail.limitedTo === 'team') return `Waits. ${team}: ${phrase}.`;
  return `Waits. ${team}: ${eligibleWords({ eligible: step.eligible, limitedTo: detail.limitedTo }, names)}. ${sentence}.`;
}

/** Each working day of a step: "Wed 6 Jan: Waits. Privacy: Maya only. Maya is out." */
export function dayLines(step: ExplainedStep, names: NameDirectory): string[] {
  return step.timeline.map((day) => `${formatDay(day.date)}: ${dayWords(step, day.state, names)}`);
}

/** "This date could change: DESK-110 is missing inputs." Empty when nothing could change it. */
export function uncertainWords(uncertainBecause: readonly RequestId[], names: NameDirectory): string {
  if (uncertainBecause.length === 0) return '';
  const keys = uncertainBecause.map((id) => names.requests[id]?.key || 'another request');
  return `This date could change: ${joinWords(keys)} ${keys.length === 1 ? 'is' : 'are'} missing inputs.`;
}

// ---------------------------------------------------------------- the grid

/** The grid shows working days, and holidays so a closed day is never a surprise; weekends are left out. */
export function shownDays(days: readonly DayColumn[]): number[] {
  return days.flatMap((day, index) => (day.working || day.holidayName !== null ? [index] : []));
}

/** What one square of the grid says. */
export function cellWords(cell: GridCell, names: NameDirectory): string {
  switch (cell.kind) {
    case 'work':
      return names.requests[cell.request]?.key || 'Another request';
    case 'away':
      return 'Away';
    case 'free':
      return 'Free';
    case 'closed':
      return 'Closed';
  }
}
