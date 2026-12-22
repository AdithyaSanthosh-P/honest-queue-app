/**
 * Calendar days as plain text. No `@forge` imports anywhere under `shared/`.
 *
 * A date never carries a time or a time zone: "Wed 6 Jan" means the same day
 * for everyone on the desk.
 */

/** A calendar day written as `YYYY-MM-DD`. Sorts correctly as text. */
export type IsoDate = string;

/** An instant written as ISO 8601 in UTC, for example `2027-01-04T09:30:00.000Z`. */
export type IsoDateTime = string;

/** ISO weekday: 1 is Monday, 7 is Sunday. */
export type Weekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

const DAY_MS = 86_400_000;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Days since 1 Jan 1970. */
export function toDayNumber(date: IsoDate): number {
  const [year, month, day] = date.split('-').map(Number);
  return Math.floor(Date.UTC(year, month - 1, day) / DAY_MS);
}

export function fromDayNumber(dayNumber: number): IsoDate {
  return new Date(dayNumber * DAY_MS).toISOString().slice(0, 10);
}

/** True for a real calendar day in `YYYY-MM-DD` form (so `2027-02-30` is false). */
export function isIsoDate(value: unknown): value is IsoDate {
  return typeof value === 'string' && ISO_DATE.test(value) && fromDayNumber(toDayNumber(value)) === value;
}

export function addDays(date: IsoDate, days: number): IsoDate {
  return fromDayNumber(toDayNumber(date) + days);
}

export function weekdayOf(date: IsoDate): Weekday {
  const jsDay = new Date(toDayNumber(date) * DAY_MS).getUTCDay();
  return (jsDay === 0 ? 7 : jsDay) as Weekday;
}

const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const MONTH_NAMES = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2027-01-06` becomes `Wed 6 Jan`. The one date format used in the UI, notes and tool replies. */
export function formatDay(date: IsoDate): string {
  const [, month, day] = date.split('-').map(Number);
  return `${WEEKDAY_NAMES[weekdayOf(date) - 1]} ${day} ${MONTH_NAMES[month - 1]}`;
}
