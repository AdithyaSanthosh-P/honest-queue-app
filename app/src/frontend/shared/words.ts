/**
 * Plain words for dates and statuses, one way everywhere on screen.
 * The shared wording for waits and places lives in `shared/wording.ts`; this file adds what only
 * the screens need. No Forge imports, so it is tested like any other function.
 */
import {
  describeMissing,
  formatDay,
  type DateStatus,
  type DeskRequestRow,
  type IsoDate,
  type MissingInput,
} from '../../../shared';

/**
 * A request the caller can't open in Jira comes with no key and a title that says so (final
 * review, section 4 #2). These keep the screens' sentences whole for it.
 */
/** "DESK-102 Globex vendor contract", or just the title when there is no key to show. */
export function requestText(name: { key: string; title: string }): string {
  return name.key === '' ? name.title : `${name.key} ${name.title}`;
}

/** The key to start a sentence with, or the title when there is no key ("A request you can't open"). */
export function requestShort(name: { key: string; title: string }): string {
  return name.key === '' ? name.title : name.key;
}

/** The key inside a sentence, or the title in lower case when there is no key ("a request you can't open"). */
export function requestInSentence(name: { key: string; title: string }): string {
  return name.key === '' ? name.title.charAt(0).toLowerCase() + name.title.slice(1) : name.key;
}

/** `2027-01-04` becomes `Mon 4 Jan 2027`: for the clock banner and anywhere the year matters. */
export function formatDayWithYear(date: IsoDate): string {
  return `${formatDay(date)} ${date.slice(0, 4)}`;
}

/** The fields a screen has for one request's date. */
export interface DateFacts {
  status: DateStatus;
  /** The earliest finish, when there is one. */
  finish: IsoDate | null;
  promisedDate: IsoDate | null;
  late: boolean | null;
  missing?: readonly MissingInput[];
  /** The plan's last day, for a request past the horizon. */
  lastDay?: IsoDate | null;
}

/** The date facts of one row of the desk, as every screen words them. */
export function rowDateFacts(row: DeskRequestRow): DateFacts {
  return { status: row.status, finish: row.earliestFinish, promisedDate: row.promisedDate, late: row.late, missing: row.missing };
}

/**
 * The earliest finish in words: "Wed 6 Jan", "No date yet", "Done".
 * A date that could change says so; one past the plan's last day says "Not before" that day.
 */
export function finishWords(facts: DateFacts): string {
  switch (facts.status) {
    case 'firm':
      return facts.finish === null ? 'No date yet' : formatDay(facts.finish);
    case 'uncertain':
      return facts.finish === null ? 'No date yet' : `${formatDay(facts.finish)}, could change`;
    case 'none':
      return 'No date yet';
    case 'past-horizon':
      return facts.lastDay ? `After ${formatDayWithYear(facts.lastDay)}` : 'After the last day planned';
    case 'done':
      return 'Done';
  }
}

/** Why there is no date, in a sentence: "Step 2 has no size." Empty when there is a date. */
export function noDateReason(facts: DateFacts): string {
  if (facts.status === 'none') {
    const reasons = (facts.missing ?? []).map(describeMissing);
    return reasons.length === 0 ? 'Some inputs are missing.' : `${reasons.join('. ')}.`;
  }
  if (facts.status === 'past-horizon') {
    const lastDay = facts.lastDay ? `${formatDayWithYear(facts.lastDay)}, the last day this desk plans for` : 'the last day this desk plans for';
    return `It still has work left on ${lastDay}, so it finishes after that.`;
  }
  return '';
}

/** "Promised Wed 6 Jan" or "No promised date". */
export function promisedWords(promisedDate: IsoDate | null): string {
  return promisedDate === null ? 'No promised date' : `Promised ${formatDay(promisedDate)}`;
}

/** The fields of one moved request that the words below need (a subset of the scheduler's `Impact`). */
export interface MoveFacts {
  finishBefore: IsoDate | null;
  finishAfter: IsoDate | null;
  promisedDate: IsoDate | null;
  newlyLate: boolean;
}

/**
 * What a change does to one request, in a sentence without its name:
 * "would finish Thu 7 Jan instead of Tue 5 Jan, after its promised Wed 6 Jan".
 */
export function moveWords(move: MoveFacts): string {
  const after = move.finishAfter === null ? 'would have no date' : `would finish ${formatDay(move.finishAfter)}`;
  const before = move.finishBefore === null ? '' : ` instead of ${formatDay(move.finishBefore)}`;
  const late = move.newlyLate && move.promisedDate !== null ? `, after its promised ${formatDay(move.promisedDate)}` : '';
  return `${after}${before}${late}`;
}

/** A short label and how loud to show it, for the badges next to a date. */
export interface Badge {
  text: string;
  appearance: 'removed' | 'moved' | 'default';
}

/**
 * The badges next to a date: "Late" when it misses its promise; "Could change" when another
 * request's missing inputs could move it; "No date" when it has none. A finished request's date
 * already reads "Done", so it gets no badge.
 */
export function dateBadges(facts: DateFacts): Badge[] {
  const badges: Badge[] = [];
  if (facts.late === true) badges.push({ text: 'Late', appearance: 'removed' });
  if (facts.status === 'uncertain') badges.push({ text: 'Could change', appearance: 'moved' });
  if (facts.status === 'none' || facts.status === 'past-horizon') badges.push({ text: 'No date', appearance: 'default' });
  return badges;
}
