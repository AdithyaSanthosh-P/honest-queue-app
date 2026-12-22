import { describe, expect, it } from 'vitest';
import { loadDemoDesk, moveAbsence } from '../../eval/lib/demo-desk';
import { toDayNumber } from '../../shared/dates';
import type { DeskInput, Plan } from '../../shared/scheduler';
import { insertRequest, schedule, type QueuePosition } from '../../src/scheduler';

/**
 * The second sample desk (wave 2): an IT change desk, so a judge sees at once that Honest Queue is
 * not only for legal teams. Its story has the same four dated beats as the legal desk's, pinned here
 * so the fixture, the seed and the testing notes can't drift apart.
 *
 *  1. The orders database migration (a day of Security review, then a day of Ops that only Mei can
 *     do: she wrote the runbook) is promised for its Wednesday window, and finishes Tuesday.
 *  2. The urgent VPN gateway patch goes in at the top: it finishes Tuesday, but the migration's
 *     review slips to Tuesday and Mei is out Wednesday, so the migration misses its window
 *     (Thursday). Nobody else is made late.
 *  3. Mei's day off moves from Wednesday to Friday: the migration is back on Wednesday.
 *  4. The patch goes in after the migration instead: nobody is late; the patch lands Wednesday.
 */
const { file, baseline, rush } = loadDemoDesk('it-desk');
const MIGRATION = file.story.request;
const FIREWALL = 'fw-rule-payments-api';

const MONDAY = '2027-01-04';
const TUESDAY = '2027-01-05';
const WEDNESDAY = '2027-01-06';
const THURSDAY = '2027-01-07';
const FRIDAY = '2027-01-08';

function outcome(plan: Plan, id: string) {
  const result = plan.results.find((candidate) => candidate.id === id);
  return result === undefined ? undefined : { finish: result.finish, late: result.late };
}

function withRush(desk: DeskInput, position: QueuePosition): DeskInput {
  return { ...desk, requests: insertRequest(desk.requests, rush, position) };
}

const before = schedule(baseline);

function newlyLate(plan: Plan): string[] {
  return baseline.requests
    .filter((request) => outcome(plan, request.id)?.late === true && outcome(before, request.id)?.late !== true)
    .map((request) => request.id);
}

const migrationIndex = baseline.requests.findIndex((request) => request.id === MIGRATION);
const rushAtTop = schedule(withRush(baseline, { at: 'first' }));
const rushAfterMigration = schedule(withRush(baseline, { index: migrationIndex + 1 }));
const dayOffMoved = moveAbsence(baseline, file.story.edit);
const rushAtTopDayOffMoved = schedule(withRush(dayOffMoved, { at: 'first' }));

describe('IT change desk: the setting', () => {
  it('runs on the same frozen Monday under the product rules, with IT teams', () => {
    expect(file.today).toBe(MONDAY);
    expect(file.policy).toEqual({ stickyOwner: true, reviewerOrder: 'listed' });
    expect([...new Set(file.reviewers.map((reviewer) => reviewer.team))]).toEqual(['Security', 'Ops', 'Network', 'Change Advisory']);
  });

  it('has 18 requests (firewall changes, access requests, a production deploy window), and an urgent security patch due Tuesday', () => {
    expect(baseline.requests).toHaveLength(18);
    const titles = file.requests.map((request) => request.summary).join('\n');
    expect(titles).toMatch(/Firewall rule/);
    expect(titles).toMatch(/Access request/);
    expect(titles).toMatch(/Production deploy window/);
    expect(file.rush.summary).toMatch(/Urgent patch/);
    expect(rush.promisedDate).toBe(TUESDAY);
    expect(file.rush.steps).toEqual([
      { team: 'Security', days: 1, reviewer: 'Elena' },
      { team: 'Ops', days: 1 },
    ]);
  });

  it("the migration's Ops step can only be done by Mei, and Mei is out on Wednesday", () => {
    const migration = file.requests.find((request) => request.id === MIGRATION);
    expect(migration?.summary).toMatch(/database migration/);
    expect(migration?.steps).toEqual([
      { team: 'Security', days: 1 },
      { team: 'Ops', days: 1, reviewer: 'Mei' },
    ]);
    expect(migration?.deadline).toBe(WEDNESDAY);
    expect(baseline.absences).toContainEqual({ reviewer: 'Mei', date: WEDNESDAY });
  });

  it('before the patch, every promise is kept and every date is firm', () => {
    expect(before.results.filter((result) => result.late).map((result) => result.id)).toEqual([]);
    expect(before.results.every((result) => result.status === 'firm')).toBe(true);
  });

  it('no name, title or note is carried over from the legal desk', () => {
    const legal = loadDemoDesk().file;
    const text = JSON.stringify(file);
    for (const reviewer of legal.reviewers) expect(text).not.toContain(`"${reviewer.id}"`);
    for (const request of legal.requests) expect(text).not.toContain(request.summary);
    expect(text).not.toMatch(/Legal|Privacy|Finance/);
  });
});

describe('IT change desk: the story', () => {
  it('1. the migration is promised Wednesday and finishes Tuesday', () => {
    expect(outcome(before, MIGRATION)).toEqual({ finish: TUESDAY, late: false });
    expect(before.slots.filter((slot) => slot.request === MIGRATION)).toEqual([
      { date: MONDAY, reviewer: 'Elena', request: MIGRATION, step: 0 },
      { date: TUESDAY, reviewer: 'Mei', request: MIGRATION, step: 1 },
    ]);
  });

  it('2. the patch at the top moves the migration to Thursday, past its window, and nobody else is made late', () => {
    expect(outcome(rushAtTop, rush.id)).toEqual({ finish: TUESDAY, late: false });
    expect(outcome(rushAtTop, MIGRATION)).toEqual({ finish: THURSDAY, late: true });
    expect(newlyLate(rushAtTop)).toEqual([MIGRATION]);
  });

  it('2a. day by day: Security waits Monday (Ravi on the firewall rule, Elena on the patch), then Ops waits for Mei, out Wednesday', () => {
    expect(rushAtTop.slots.filter((slot) => slot.request === MIGRATION)).toEqual([
      { date: TUESDAY, reviewer: 'Elena', request: MIGRATION, step: 0 },
      { date: THURSDAY, reviewer: 'Mei', request: MIGRATION, step: 1 },
    ]);
    expect(rushAtTop.waits.filter((wait) => wait.request === MIGRATION)).toEqual([
      {
        date: MONDAY,
        request: MIGRATION,
        step: 0,
        reason: 'busy',
        detail: {
          team: 'Security',
          limitedTo: 'team',
          blockers: [
            { reviewer: 'Ravi', why: 'busy', request: FIREWALL, step: 0 },
            { reviewer: 'Elena', why: 'busy', request: rush.id, step: 0 },
          ],
        },
      },
      { date: WEDNESDAY, request: MIGRATION, step: 1, reason: 'away', detail: { team: 'Ops', limitedTo: 'named', blockers: [{ reviewer: 'Mei', why: 'away' }] } },
    ]);
  });

  it("3. moving Mei's day off to Friday brings the migration back to Wednesday, on time", () => {
    expect(file.story.edit).toEqual({ reviewer: 'Mei', from: WEDNESDAY, to: FRIDAY });
    expect(outcome(rushAtTopDayOffMoved, MIGRATION)).toEqual({ finish: WEDNESDAY, late: false });
    expect(outcome(rushAtTopDayOffMoved, rush.id)?.finish).toBe(TUESDAY);
    expect(newlyLate(rushAtTopDayOffMoved)).toEqual([]);
  });

  it('3b. that edit is the same week and the same number of days off, and moves no date without the patch', () => {
    expect(dayOffMoved.absences).toHaveLength(baseline.absences.length);
    expect(toDayNumber(file.story.edit.to) - toDayNumber(file.story.edit.from)).toBe(2);
    const dates = (plan: Plan) => plan.results.map(({ id, finish, late }) => ({ id, finish, late }));
    expect(dates(schedule(dayOffMoved))).toEqual(dates(before));
  });

  it('4. the patch after the migration makes nobody late; the patch lands Wednesday, a day later', () => {
    expect(newlyLate(rushAfterMigration)).toEqual([]);
    expect(outcome(rushAfterMigration, MIGRATION)).toEqual(outcome(before, MIGRATION));
    expect(outcome(rushAfterMigration, rush.id)).toEqual({ finish: WEDNESDAY, late: true });
  });

  it('4b. after the migration is the highest place that makes nobody late', () => {
    for (let index = 0; index <= migrationIndex; index += 1) {
      expect(newlyLate(schedule(withRush(baseline, { index }))), `patch at place ${index + 1}`).toEqual([MIGRATION]);
    }
  });

  it('other requests move at the top without missing their dates', () => {
    const moved = baseline.requests
      .filter((request) => outcome(rushAtTop, request.id)?.finish !== outcome(before, request.id)?.finish)
      .map((request) => request.id);
    expect(moved).toEqual([MIGRATION, 'analytics-db-read-access', 'hr-system-sso', 'billing-release-window']);
  });
});
