/**
 * Which Jira events are a rush signal (wave 2, A). Pure: no Jira, no storage.
 *
 * A request is worth an alert when it is new, or when its due date or priority changed. Jira's
 * `avi:jira:updated:issue` event lists what changed in `changelog.items[].field` (Forge events
 * reference, "Issue updated"); the app's own writes never arrive, because the trigger has
 * `ignoreSelf: true`.
 */

export type RushChange = 'created' | 'due date' | 'priority';

export interface RushSignal {
  issueId: string;
  changed: RushChange[];
}

interface ChangeItem {
  field?: unknown;
  fieldId?: unknown;
}

export interface IssueEventLike {
  eventType?: unknown;
  issue?: { id?: unknown } | null;
  changelog?: { items?: unknown } | null;
}

const WATCHED: ReadonlyArray<[RushChange, readonly string[]]> = [
  ['due date', ['duedate']],
  ['priority', ['priority']],
];

/** The signal in an issue event, or `null` when it isn't one. */
export function rushSignal(event: IssueEventLike | null | undefined): RushSignal | null {
  const issueId = typeof event?.issue?.id === 'string' && event.issue.id !== '' ? event.issue.id : null;
  if (issueId === null) return null;
  if (event?.eventType === 'avi:jira:created:issue') return { issueId, changed: ['created'] };
  if (event?.eventType !== 'avi:jira:updated:issue') return null;
  const items = Array.isArray(event.changelog?.items) ? (event.changelog.items as ChangeItem[]) : [];
  const names = new Set(
    items.flatMap((item) => [item?.field, item?.fieldId]).filter((name): name is string => typeof name === 'string').map((name) => name.toLowerCase()),
  );
  const changed = WATCHED.filter(([, fields]) => fields.some((field) => names.has(field))).map(([change]) => change);
  return changed.length === 0 ? null : { issueId, changed };
}

/** "due date", "priority", or "due date and priority". */
export function changedWords(changed: readonly RushChange[]): string {
  return changed.filter((change) => change !== 'created').join(' and ');
}
