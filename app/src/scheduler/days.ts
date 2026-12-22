import { isIsoDate, toDayNumber, type IsoDate, type Weekday } from '../../shared/dates';
import { SchedulerError } from './errors';

/**
 * Inside the scheduler a day is a whole number (days since 1 Jan 1970), so no
 * time zone or daylight-saving change can move a date.
 */

/** Reads a `YYYY-MM-DD` date, refusing anything that isn't a real calendar day. */
export function parseDay(value: IsoDate, what: string): number {
  if (!isIsoDate(value)) {
    throw new SchedulerError('BAD_DATE', `${what}: "${String(value)}" is not a date written as YYYY-MM-DD.`, {
      value,
      what,
    });
  }
  return toDayNumber(value);
}

/** ISO weekday of a day number: 1 is Monday, 7 is Sunday. (Day 0 was a Thursday.) */
export function weekdayOfDay(day: number): Weekday {
  return ((((day + 3) % 7) + 7) % 7 + 1) as Weekday;
}

/** Answers "does the desk work on this day?" for one desk's week and holidays. */
export function workingDayCheck(workingWeekdays: readonly Weekday[], holidays: ReadonlySet<number>) {
  const works = new Set<Weekday>(workingWeekdays);
  return (day: number): boolean => works.has(weekdayOfDay(day)) && !holidays.has(day);
}
