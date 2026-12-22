/**
 * The promise dashboard's figures (wave 2, D), worked out from plain inputs. Pure: no Forge, no
 * clock; `today` is the desk's day, given by the caller.
 */
import {
  LOAD_WEEKS,
  MIN_RESOLVED_FOR_RECORD,
  RECORD_WEEKS,
  type AtRiskRequest,
  type LoadCell,
  type LoadRow,
  type LoadWeek,
  type PromiseEntry,
  type PromiseRecord,
  type RiskReason,
  type TrendWeek,
} from './dashboard';
import { addDays, formatDay, weekdayOf, type IsoDate } from './dates';
import type { Clock, DayGrid, DeskId, DeskRequestRow, NameDirectory } from './desk';
import type { PromiseDashboard } from './dashboard';

/** What the at-risk list reads of a request. */
export type RiskRow = Pick<DeskRequestRow, 'requestId' | 'key' | 'title' | 'state' | 'promisedDate' | 'earliestFinish' | 'status' | 'late'>;

/** The Monday of the week `date` falls in. */
export function mondayOf(date: IsoDate): IsoDate {
  return addDays(date, 1 - weekdayOf(date));
}

/** "4 Jan": the day without its weekday. */
const dayAndMonth = (date: IsoDate): string => formatDay(date).replace(/^\w+ /, '');

/** First day of the record's window: the Monday `RECORD_WEEKS - 1` weeks before this week's. */
const windowStart = (today: IsoDate): IsoDate => addDays(mondayOf(today), -7 * (RECORD_WEEKS - 1));

/** Resolved requests with a first promise, resolved inside the window. */
function judged(entries: readonly PromiseEntry[], today: IsoDate): Array<PromiseEntry & { firstPromised: IsoDate; resolvedOn: IsoDate }> {
  const since = windowStart(today);
  return entries.filter(
    (entry): entry is PromiseEntry & { firstPromised: IsoDate; resolvedOn: IsoDate } =>
      entry.firstPromised !== null && entry.resolvedOn !== null && entry.resolvedOn >= since && entry.resolvedOn <= today,
  );
}

const isKept = (entry: { firstPromised: IsoDate; resolvedOn: IsoDate }): boolean => entry.resolvedOn <= entry.firstPromised;

/** Whole percent, rounded down so a share never looks better than it is. */
const percentOf = (part: number, whole: number): number => Math.floor((part * 100) / whole);

/** The share of promises kept in the window, or "not enough history yet". */
export function promiseRecord(entries: readonly PromiseEntry[], today: IsoDate): PromiseRecord {
  const resolved = judged(entries, today);
  if (resolved.length < MIN_RESOLVED_FOR_RECORD) return { state: 'not-enough-history', resolved: resolved.length, needed: MIN_RESOLVED_FOR_RECORD };
  const kept = resolved.filter(isKept).length;
  return { state: 'ready', kept, missed: resolved.length - kept, percent: percentOf(kept, resolved.length), since: windowStart(today) };
}

/** One point a week for the window, oldest first, this week last. */
export function promiseTrend(entries: readonly PromiseEntry[], today: IsoDate): TrendWeek[] {
  const resolved = judged(entries, today);
  const since = windowStart(today);
  return Array.from({ length: RECORD_WEEKS }, (_, index) => {
    const weekOf = addDays(since, 7 * index);
    const inWeek = resolved.filter((entry) => mondayOf(entry.resolvedOn) === weekOf);
    const kept = inWeek.filter(isKept).length;
    return { weekOf, label: dayAndMonth(weekOf), resolved: inWeek.length, kept, percent: inWeek.length === 0 ? null : percentOf(kept, inWeek.length) };
  });
}

/** Three of five working days booked or more is busy; every day booked is full. */
const BUSY_SHARE = 0.6;

function cellOf(booked: number, available: number, away: number): LoadCell {
  if (available === 0) return { booked, available, level: 'out', label: away > 0 ? 'Out all week' : 'No working days' };
  const share = booked / available;
  const level = share >= 1 ? 'full' : share >= BUSY_SHARE ? 'busy' : 'light';
  return { booked, available, level, label: `${booked} of ${available} ${available === 1 ? 'day' : 'days'}` };
}

/**
 * Each reviewer's planned work over the next `LOAD_WEEKS` weeks, from the day grid: this week from
 * today to Sunday, then Monday-to-Sunday weeks. Days the reviewer is out, and days the desk doesn't
 * work, are not available.
 */
export function reviewerLoad(grid: DayGrid, today: IsoDate): { weeks: LoadWeek[]; rows: LoadRow[] } {
  const thisSunday = addDays(today, 7 - weekdayOf(today));
  const ranges = Array.from({ length: LOAD_WEEKS }, (_, index) => {
    const from = index === 0 ? today : addDays(thisSunday, 1 + 7 * (index - 1));
    return { from, to: index === 0 ? thisSunday : addDays(from, 6), label: index === 0 ? 'This week' : `From ${dayAndMonth(from)}` };
  });
  const rows = grid.rows.map((row) => ({
    reviewer: row.reviewer,
    team: row.team,
    cells: ranges.map((range) => {
      let booked = 0;
      let available = 0;
      let away = 0;
      grid.days.forEach((day, index) => {
        if (day.date < range.from || day.date > range.to) return;
        const cell = row.cells[index];
        if (cell.kind === 'work') {
          booked += 1;
          available += 1;
        } else if (cell.kind === 'free') available += 1;
        else if (cell.kind === 'away') away += 1;
      });
      return cellOf(booked, available, away);
    }),
  }));
  return { weeks: ranges.map(({ from, label }) => ({ from, label })), rows };
}

const URGENCY: Record<RiskReason, number> = { late: 0, 'due-day': 1, 'no-date': 2, 'no-place': 3 };

function riskOf(row: RiskRow): AtRiskRequest | null {
  const promised = row.promisedDate;
  if (promised === null) return null;
  const base = { requestId: row.requestId, key: row.key, title: row.title, promisedDate: promised, earliestFinish: row.earliestFinish };
  const couldChange = row.status === 'uncertain' ? ' This date could still change.' : '';
  if (row.state === 'unplaced') return { ...base, reason: 'no-place', words: `No place in the queue yet; promised ${formatDay(promised)}.` };
  if (row.state !== 'open') return null;
  if (row.late === true) {
    const words =
      row.earliestFinish === null
        ? `Can't finish within the plan; promised ${formatDay(promised)}.`
        : `Finishes ${formatDay(row.earliestFinish)}, after its promise ${formatDay(promised)}.${couldChange}`;
    return { ...base, reason: 'late', words };
  }
  if (row.status === 'none') return { ...base, reason: 'no-date', words: `No date yet (steps or sizes missing); promised ${formatDay(promised)}.` };
  if (row.earliestFinish === promised) {
    return { ...base, reason: 'due-day', words: `Finishes ${formatDay(promised)}, the day it was promised: no slack left.${couldChange}` };
  }
  return null;
}

/** Open and new requests with a promise that is late, due on its planned day, undated or unplaced; most urgent first. */
export function atRiskOf(view: { requests: readonly RiskRow[]; unplaced: readonly RiskRow[] }): AtRiskRequest[] {
  return [...view.requests, ...view.unplaced]
    .map(riskOf)
    .filter((risk): risk is AtRiskRequest => risk !== null)
    .sort((a, b) => URGENCY[a.reason] - URGENCY[b.reason] || (a.promisedDate < b.promisedDate ? -1 : a.promisedDate > b.promisedDate ? 1 : 0) || (a.key < b.key ? -1 : 1));
}

/** The whole dashboard from its inputs: the ledger, the desk's rows and day grid, and the desk's day. */
export function dashboardOf(input: {
  deskId: DeskId;
  deskRevision: number;
  clock: Clock;
  isSample: boolean;
  /** The desk's day: its frozen day, or today in its time zone. */
  today: IsoDate;
  entries: readonly PromiseEntry[];
  grid: DayGrid;
  rows: { requests: readonly RiskRow[]; unplaced: readonly RiskRow[] };
  names: NameDirectory;
}): PromiseDashboard {
  return {
    deskId: input.deskId,
    deskRevision: input.deskRevision,
    clock: input.clock,
    isSample: input.isSample,
    record: promiseRecord(input.entries, input.today),
    trend: promiseTrend(input.entries, input.today),
    load: reviewerLoad(input.grid, input.today),
    atRisk: atRiskOf(input.rows),
    names: input.names,
  };
}

/** Working days the dashboard asks of the day grid: enough to cover `LOAD_WEEKS` whole weeks from any day. */
export const DASHBOARD_GRID_DAYS = LOAD_WEEKS * 7;

/** Resolved and kept requests per week of the sample history, oldest first: a desk getting better at its promises. */
const SAMPLE_WEEKS: ReadonlyArray<[resolved: number, kept: number]> = [
  [4, 2], [4, 2], [3, 2], [5, 3], [4, 3], [5, 3], [4, 3], [5, 4], [4, 3], [5, 4], [4, 4], [2, 2],
];

/**
 * The sample desk's made-up promise history (wave 2, D): `RECORD_WEEKS` weeks of resolved requests
 * up to `today`, so the demo dashboard has a record and a trend. Only ever written for the sample
 * desk, and the dashboard marks it as sample history. The same every time.
 */
export function samplePromiseHistory(today: IsoDate): PromiseEntry[] {
  const since = windowStart(today);
  const entries: PromiseEntry[] = [];
  SAMPLE_WEEKS.forEach(([resolved, kept], week) => {
    for (let index = 0; index < resolved; index += 1) {
      const n = entries.length;
      const monday = addDays(since, 7 * week);
      // Spread over the working week, never after today.
      let resolvedOn = addDays(monday, n % 5);
      if (resolvedOn > today) resolvedOn = today < monday ? monday : today;
      const isKept = index < kept;
      const firstPromised = isKept ? addDays(resolvedOn, 1 + (n % 2)) : addDays(resolvedOn, -(1 + (n % 3)));
      entries.push({ requestId: `sample-history-${String(n + 1).padStart(2, '0')}`, firstPromised, resolvedOn });
    }
  });
  return entries;
}
