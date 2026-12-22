import { describe, expect, it } from 'vitest';
import { LOAD_WEEKS, MIN_RESOLVED_FOR_RECORD, RECORD_WEEKS, type PromiseEntry } from '../../shared/dashboard';
import { addDays } from '../../shared/dates';
import type { DayGrid, DeskRequestRow, GridCell } from '../../shared/desk';
import { atRiskOf, mondayOf, promiseRecord, promiseTrend, reviewerLoad, samplePromiseHistory } from '../../shared/dashboard-figures';

/**
 * The promise dashboard's figures (wave 2, D), worked out from plain inputs: the promise record,
 * its weekly trend, each reviewer's load over the next four weeks, and the requests at risk.
 */

const TODAY = '2027-01-06'; // a Wednesday
const MONDAY = '2027-01-04';

const entry = (requestId: string, firstPromised: string | null, resolvedOn: string | null): PromiseEntry => ({ requestId, firstPromised, resolvedOn });

describe('the week a day falls in', () => {
  it('starts on the Monday', () => {
    expect(['2027-01-04', '2027-01-06', '2027-01-10', '2027-01-11'].map(mondayOf)).toEqual(['2027-01-04', '2027-01-04', '2027-01-04', '2027-01-11']);
  });
});

describe('the promise record: kept against the first promise', () => {
  it(`says "not enough history yet" until ${MIN_RESOLVED_FOR_RECORD} promised requests are resolved in the window`, () => {
    const four = [1, 2, 3, 4].map((n) => entry(`R${n}`, '2026-12-20', '2026-12-18'));
    expect(promiseRecord(four, TODAY)).toEqual({ state: 'not-enough-history', resolved: 4, needed: MIN_RESOLVED_FOR_RECORD });
    // Open requests, requests without a promise and ones resolved before the window don't count.
    const noise = [entry('OPEN', '2027-01-08', null), entry('NONE', null, '2026-12-30'), entry('OLD', '2026-01-10', '2026-01-09')];
    expect(promiseRecord([...four, ...noise], TODAY)).toMatchObject({ state: 'not-enough-history', resolved: 4 });
  });

  it('counts kept as resolved on or before the first promise, and rounds the share down', () => {
    const entries = [
      entry('ON-THE-DAY', '2026-12-18', '2026-12-18'),
      entry('EARLY', '2026-12-20', '2026-12-15'),
      entry('LATE', '2026-12-10', '2026-12-11'),
      entry('KEPT-4', '2026-12-31', '2026-12-30'),
      entry('KEPT-5', '2027-01-05', '2027-01-04'),
      entry('LATE-2', '2026-11-30', '2026-12-02'),
    ];
    const since = addDays(MONDAY, -7 * (RECORD_WEEKS - 1));
    // 4 of 6 is 66.7%: shown as 66, never rounded up.
    expect(promiseRecord(entries, TODAY)).toEqual({ state: 'ready', kept: 4, missed: 2, percent: 66, since });
  });

  it('a request resolved in the future (a clock that moved back) is left out', () => {
    const entries = [1, 2, 3, 4, 5].map((n) => entry(`R${n}`, '2026-12-20', '2026-12-18'));
    entries.push(entry('TOMORROW', '2027-01-08', '2027-01-07'));
    expect(promiseRecord(entries, TODAY)).toMatchObject({ state: 'ready', kept: 5, missed: 0, percent: 100 });
  });
});

describe('the trend: one point a week', () => {
  it(`gives ${RECORD_WEEKS} weeks, oldest first and this week last, with no share for a week with nothing resolved`, () => {
    const entries = [
      entry('A', '2027-01-05', '2027-01-04'),
      entry('B', '2027-01-04', '2027-01-05'),
      entry('C', '2026-12-28', '2026-12-28'),
      entry('D', null, '2027-01-05'),
    ];
    const trend = promiseTrend(entries, TODAY);
    expect(trend).toHaveLength(RECORD_WEEKS);
    expect(trend[RECORD_WEEKS - 1]).toEqual({ weekOf: MONDAY, label: '4 Jan', resolved: 2, kept: 1, percent: 50 });
    expect(trend[RECORD_WEEKS - 2]).toEqual({ weekOf: '2026-12-28', label: '28 Dec', resolved: 1, kept: 1, percent: 100 });
    expect(trend[0]).toMatchObject({ weekOf: addDays(MONDAY, -7 * (RECORD_WEEKS - 1)), resolved: 0, kept: 0, percent: null });
  });
});

describe('reviewer load for the next four weeks', () => {
  /** A grid from Wednesday for 30 calendar days, Monday to Friday working. */
  function grid(cellFor: (reviewer: string, date: string) => GridCell): DayGrid {
    const days = Array.from({ length: 30 }, (_, index) => {
      const date = addDays(TODAY, index);
      const weekday = ((index + 2) % 7) + 1; // Wednesday is 3
      return { date, weekday: weekday as 1 | 2 | 3 | 4 | 5 | 6 | 7, working: weekday <= 5, holidayName: null };
    });
    const rows = ['ana', 'ben'].map((reviewer) => ({
      reviewer,
      team: 'legal',
      cells: days.map((day) => (day.working ? cellFor(reviewer, day.date) : { kind: 'closed' as const })),
    }));
    return { deskRevision: 3, clock: { mode: 'frozen', today: TODAY }, days, rows, names: { teams: {}, reviewers: {}, requests: {} } };
  }

  it(`labels ${LOAD_WEEKS} weeks, the first from today, and counts booked and available days in each`, () => {
    // Ana works every day; Ben is out the whole first week and free after.
    const load = reviewerLoad(
      grid((reviewer, date) => (reviewer === 'ana' ? { kind: 'work', request: 'r1', step: 0 } : date <= '2027-01-08' ? { kind: 'away', note: null } : { kind: 'free' })),
      TODAY,
    );
    expect(load.weeks).toEqual([
      { from: TODAY, label: 'This week' },
      { from: '2027-01-11', label: 'From 11 Jan' },
      { from: '2027-01-18', label: 'From 18 Jan' },
      { from: '2027-01-25', label: 'From 25 Jan' },
    ]);
    const [ana, ben] = load.rows;
    expect(ana.cells.map((cell) => [cell.booked, cell.available, cell.level, cell.label])).toEqual([
      [3, 3, 'full', '3 of 3 days'],
      [5, 5, 'full', '5 of 5 days'],
      [5, 5, 'full', '5 of 5 days'],
      [5, 5, 'full', '5 of 5 days'],
    ]);
    expect(ben.cells[0]).toEqual({ booked: 0, available: 0, level: 'out', label: 'Out all week' });
    expect(ben.cells[1]).toEqual({ booked: 0, available: 5, level: 'light', label: '0 of 5 days' });
  });

  it('calls three of five days busy and two of five light', () => {
    const load = reviewerLoad(
      grid((reviewer, date) => {
        const weekday = new Date(`${date}T00:00:00Z`).getUTCDay();
        const working = reviewer === 'ana' ? weekday <= 3 : weekday <= 2;
        return working ? { kind: 'work', request: 'r1', step: 0 } : { kind: 'free' };
      }),
      TODAY,
    );
    expect(load.rows[0].cells[1]).toMatchObject({ booked: 3, available: 5, level: 'busy' });
    expect(load.rows[1].cells[1]).toMatchObject({ booked: 2, available: 5, level: 'light' });
  });
});

describe('the requests at risk', () => {
  const row = (requestId: string, more: Partial<DeskRequestRow>): DeskRequestRow => ({
    requestId,
    key: `DESK-${requestId}`,
    title: `Request ${requestId}`,
    state: 'open',
    position: 0,
    promisedDate: '2027-01-08',
    promiseSource: 'jira-due-date',
    earliestFinish: '2027-01-07',
    status: 'firm',
    late: false,
    missing: [],
    uncertainBecause: [],
    inputsConfirmed: true,
    steps: [],
    hasPendingProposal: false,
    lastDecisionId: null,
    ...more,
  });

  it('lists late, due-on-the-day, undated and unplaced promised requests, most urgent first, each in one sentence', () => {
    const view = {
      requests: [
        row('1', {}),
        row('2', { earliestFinish: '2027-01-08', promisedDate: '2027-01-08' }),
        row('3', { earliestFinish: '2027-01-12', promisedDate: '2027-01-11', late: true }),
        row('4', { earliestFinish: null, status: 'none', late: null, promisedDate: '2027-01-09' }),
        row('5', { earliestFinish: '2027-01-08', promisedDate: '2027-01-07', late: true, status: 'uncertain' }),
        row('6', { promisedDate: null, late: null }),
        row('7', { earliestFinish: null, status: 'past-horizon', late: true, promisedDate: '2027-02-01' }),
      ],
      unplaced: [row('8', { state: 'unplaced', position: null, earliestFinish: null, status: 'none', late: null, promisedDate: '2027-01-10' })],
    };
    expect(atRiskOf(view).map((risk) => [risk.key, risk.reason, risk.words])).toEqual([
      ['DESK-5', 'late', 'Finishes Fri 8 Jan, after its promise Thu 7 Jan. This date could still change.'],
      ['DESK-3', 'late', 'Finishes Tue 12 Jan, after its promise Mon 11 Jan.'],
      ['DESK-7', 'late', "Can't finish within the plan; promised Mon 1 Feb."],
      ['DESK-2', 'due-day', 'Finishes Fri 8 Jan, the day it was promised: no slack left.'],
      ['DESK-4', 'no-date', 'No date yet (steps or sizes missing); promised Sat 9 Jan.'],
      ['DESK-8', 'no-place', 'No place in the queue yet; promised Sun 10 Jan.'],
    ]);
  });
});

describe("the sample desk's promise history", () => {
  it('twelve weeks of resolved requests up to the sample Monday, improving, every week with something resolved, the same every time', () => {
    const today = '2027-01-04';
    const history = samplePromiseHistory(today);
    expect(history).toEqual(samplePromiseHistory(today));
    expect(new Set(history.map((entry) => entry.requestId)).size).toBe(history.length);
    expect(history.every((entry) => entry.resolvedOn !== null && entry.resolvedOn <= today && entry.firstPromised !== null)).toBe(true);
    const record = promiseRecord(history, today);
    expect(record).toMatchObject({ state: 'ready' });
    const trend = promiseTrend(history, today);
    expect(trend.every((week) => week.resolved > 0)).toBe(true);
    // Better in the last four weeks than in the first four.
    const share = (weeks: typeof trend) => weeks.reduce((sum, week) => sum + week.kept, 0) / weeks.reduce((sum, week) => sum + week.resolved, 0);
    expect(share(trend.slice(-4))).toBeGreaterThan(share(trend.slice(0, 4)));
    if (record.state === 'ready') expect(record.percent).toBeGreaterThanOrEqual(60);
  });
});
