/**
 * The pure parts of the team, calendar and settings screen (plan T-305), tested without a screen.
 */
import { formatDay, type DeskRequestRow, type DeskView, type IsoDate, type RequestId } from '../../../shared';
import { finishWords, requestText, rowDateFacts } from '../shared';

/** The list with the item at `index` moved one place up (-1) or down (+1); `null` at either end. */
export function moveItem<T>(list: readonly T[], index: number, delta: -1 | 1): T[] | null {
  const to = index + delta;
  if (!Number.isInteger(index) || index < 0 || index >= list.length || to < 0 || to >= list.length) return null;
  const next = [...list];
  [next[index], next[to]] = [next[to], next[index]];
  return next;
}

/** "Wed 6 Jan" for one day away, "Mon 4 Jan to Fri 8 Jan" for several. */
export function absenceWords(from: IsoDate, to: IsoDate): string {
  return from === to ? formatDay(from) : `${formatDay(from)} to ${formatDay(to)}`;
}

/** Why a day-off range can't be saved yet, or `null` when it can. */
export function rangeProblem(from: string, to: string): string | null {
  if (from === '' || to === '') return 'Pick the first and the last day out.';
  if (to < from) return 'The last day out is before the first.';
  return null;
}

/** One request whose earliest finish reads differently after a change. */
export interface DateChange {
  request: RequestId;
  /** "DESK-102 Globex vendor contract". */
  name: string;
  before: string;
  after: string;
}

function rowsById(view: DeskView): Map<RequestId, DeskRequestRow> {
  return new Map([...(view.requests || []), ...(view.unplaced || [])].map((row) => [row.requestId, row]));
}

/** Whether a row's earliest finish is a different day (or, with no day, a different kind of none). */
function finishMoved(before: DeskRequestRow, after: DeskRequestRow): boolean {
  if (before.earliestFinish !== null || after.earliestFinish !== null) return before.earliestFinish !== after.earliestFinish;
  return before.status !== after.status;
}

/**
 * The requests whose earliest finish moved between two reads of the desk, in the new queue
 * order. Compared by date, not by wording: a date that only became "could change" did not move.
 * A request that appeared or left is not a date change and is not listed.
 */
export function dateChanges(before: DeskView, after: DeskView): DateChange[] {
  const old = rowsById(before);
  const changes: DateChange[] = [];
  for (const row of [...(after.requests || []), ...(after.unplaced || [])]) {
    const previous = old.get(row.requestId);
    if (previous === undefined) continue;
    if (!finishMoved(previous, row)) continue;
    changes.push({
      request: row.requestId,
      name: requestText(row),
      before: finishWords(rowDateFacts(previous)),
      after: finishWords(rowDateFacts(row)),
    });
  }
  return changes;
}

/** "DESK-102 Globex vendor contract: was Thu 7 Jan, now Wed 6 Jan." */
export function changeWords(change: DateChange): string {
  return `${change.name}: was ${change.before}, now ${change.after}.`;
}

/** The text in an input's change event (UI Kit sends a serialised event). */
export function inputValue(event: { target: { value?: unknown } }): string {
  return typeof event.target.value === 'string' ? event.target.value : '';
}
