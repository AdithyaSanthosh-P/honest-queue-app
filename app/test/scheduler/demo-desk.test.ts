import { describe, expect, it } from 'vitest';
import { loadDemoDesk, moveAbsence } from '../../eval/lib/demo-desk';
import { toDayNumber } from '../../shared/dates';
import type { DeskInput, Plan } from '../../shared/scheduler';
import { compareOffers, insertRequest, schedule, type QueuePosition } from '../../src/scheduler';

/**
 * The sample desk a judge gets with one click, and the story the video tells with it.
 * These tests pin every date in that story, so the data, the video and the testing
 * instructions cannot drift apart (plan T-208).
 */
const { file, baseline, rush } = loadDemoDesk();
const GLOBEX = file.story.request;
const HR = 'hr-contractor-policy';

const MONDAY = '2027-01-04';
const TUESDAY = '2027-01-05';
const WEDNESDAY = '2027-01-06';
const THURSDAY = '2027-01-07';
const FRIDAY = '2027-01-08';

/** Finish date and late flag of one request in a plan. */
function outcome(plan: Plan, id: string) {
  const result = plan.results.find((candidate) => candidate.id === id);
  return result === undefined ? undefined : { finish: result.finish, late: result.late };
}

function withRush(desk: DeskInput, position: QueuePosition): DeskInput {
  return { ...desk, requests: insertRequest(desk.requests, rush, position) };
}

const before = schedule(baseline);

/** Requests that were on time before the rush and are late with it. */
function newlyLate(plan: Plan): string[] {
  return baseline.requests
    .filter((request) => outcome(plan, request.id)?.late === true && outcome(before, request.id)?.late !== true)
    .map((request) => request.id);
}

const globexIndex = baseline.requests.findIndex((request) => request.id === GLOBEX);
const rushAtTop = schedule(withRush(baseline, { at: 'first' }));
const rushAfterGlobex = schedule(withRush(baseline, { index: globexIndex + 1 }));
const dayOffMoved = moveAbsence(baseline, file.story.edit);
const rushAtTopDayOffMoved = schedule(withRush(dayOffMoved, { at: 'first' }));

describe('demo desk: the setting', () => {
  it('runs on a frozen Monday under the product rules', () => {
    expect(file.today).toBe(MONDAY);
    expect(new Date(`${file.today}T00:00:00Z`).getUTCDay()).toBe(1);
    expect(file.policy).toEqual({ stickyOwner: true, reviewerOrder: 'listed' });
  });

  it('has 18 requests, a rush request wanted Wednesday, and one holiday', () => {
    expect(baseline.requests).toHaveLength(18);
    // Wanted Wednesday, the same day as Globex (coord, 14 Dec): so "after Globex" keeps every promise.
    expect(rush.promisedDate).toBe(WEDNESDAY);
    expect(file.holidays).toHaveLength(1);
  });

  it("Globex's Privacy step can only be done by Maya, and Maya is out on Wednesday", () => {
    const globex = file.requests.find((request) => request.id === GLOBEX);
    expect(globex?.steps).toEqual([
      { team: 'Legal', days: 1 },
      { team: 'Privacy', days: 1, reviewer: 'Maya' },
    ]);
    expect(globex?.deadline).toBe(WEDNESDAY);
    expect(baseline.absences).toContainEqual({ reviewer: 'Maya', date: WEDNESDAY });
  });

  it('before the rush, every promise is kept and every date is firm', () => {
    expect(before.results.filter((result) => result.late).map((result) => result.id)).toEqual([]);
    expect(before.results.every((result) => result.status === 'firm')).toBe(true);
  });
});

describe('demo desk: the story', () => {
  it('1. Globex is promised Wednesday and finishes Tuesday', () => {
    expect(outcome(before, GLOBEX)).toEqual({ finish: TUESDAY, late: false });
    expect(before.slots.filter((slot) => slot.request === GLOBEX)).toEqual([
      { date: MONDAY, reviewer: 'Ana', request: GLOBEX, step: 0 },
      { date: TUESDAY, reviewer: 'Maya', request: GLOBEX, step: 1 },
    ]);
    expect(before.waits.filter((wait) => wait.request === GLOBEX)).toEqual([]);
  });

  it('2. the rush at the top moves Globex to Thursday, past its promise, and nobody else is made late', () => {
    expect(outcome(rushAtTop, rush.id)).toEqual({ finish: TUESDAY, late: false });
    expect(outcome(rushAtTop, GLOBEX)).toEqual({ finish: THURSDAY, late: true });
    expect(newlyLate(rushAtTop)).toEqual([GLOBEX]);
  });

  it('2a. day by day: Legal on Tuesday, then Privacy waits for Maya, who is out Wednesday', () => {
    expect(rushAtTop.slots.filter((slot) => slot.request === GLOBEX)).toEqual([
      { date: TUESDAY, reviewer: 'Ana', request: GLOBEX, step: 0 },
      { date: THURSDAY, reviewer: 'Maya', request: GLOBEX, step: 1 },
    ]);
    expect(rushAtTop.waits.filter((wait) => wait.request === GLOBEX)).toEqual([
      {
        date: MONDAY,
        request: GLOBEX,
        step: 0,
        reason: 'busy',
        detail: {
          team: 'Legal',
          limitedTo: 'team',
          blockers: [
            { reviewer: 'Ben', why: 'busy', request: HR, step: 0 },
            { reviewer: 'Ana', why: 'busy', request: rush.id, step: 0 },
          ],
        },
      },
      {
        date: WEDNESDAY,
        request: GLOBEX,
        step: 1,
        reason: 'away',
        detail: { team: 'Privacy', limitedTo: 'named', blockers: [{ reviewer: 'Maya', why: 'away' }] },
      },
    ]);
  });

  it("2b. take away Maya's Wednesday off and Globex finishes Wednesday", () => {
    const top = withRush(baseline, { at: 'first' });
    const mayaIn = {
      ...top,
      absences: top.absences.filter((a) => !(a.reviewer === 'Maya' && a.date === WEDNESDAY)),
    };
    expect(outcome(schedule(mayaIn), GLOBEX)?.finish).toBe(WEDNESDAY);
  });

  it("3. moving Maya's day off to Friday brings Globex back to Wednesday, on time", () => {
    expect(file.story.edit).toEqual({ reviewer: 'Maya', from: WEDNESDAY, to: FRIDAY });
    expect(outcome(rushAtTopDayOffMoved, GLOBEX)).toEqual({ finish: WEDNESDAY, late: false });
    expect(outcome(rushAtTopDayOffMoved, rush.id)?.finish).toBe(TUESDAY);
    expect(newlyLate(rushAtTopDayOffMoved)).toEqual([]);
  });

  it('3b. that edit is the same week and the same number of days off, and moves no date without the rush', () => {
    expect(dayOffMoved.absences).toHaveLength(baseline.absences.length);
    expect(toDayNumber(file.story.edit.to) - toDayNumber(file.story.edit.from)).toBe(2);
    const dates = (plan: Plan) => plan.results.map(({ id, finish, late }) => ({ id, finish, late }));
    expect(dates(schedule(dayOffMoved))).toEqual(dates(before));
  });

  it('4. the offer "after Globex" makes nobody late, the rush included: it finishes Wednesday, the day it is wanted', () => {
    expect(newlyLate(rushAfterGlobex)).toEqual([]);
    expect(outcome(rushAfterGlobex, GLOBEX)).toEqual(outcome(before, GLOBEX));
    expect(outcome(rushAfterGlobex, rush.id)).toEqual({ finish: WEDNESDAY, late: false });
  });

  it('5. the fairest place is 3rd, "after Globex", with no promise missed; the top misses one (Globex, Thursday)', () => {
    const { offers } = compareOffers(baseline, rush, [{ placement: { kind: 'fairest' } }, { placement: { kind: 'top' } }] as never) as unknown as {
      offers: Array<{ position: number | null; newlyLate: string[]; rush: { late: boolean | null } | null; fairest?: { position: number; missedPromises: number } }>;
    };
    const [fairest, top] = offers;
    expect(fairest.position).toBe(globexIndex + 1);
    expect(globexIndex + 1).toBe(2); // 3rd place, counting from 1
    expect(fairest.fairest).toMatchObject({ position: 2, missedPromises: 0 });
    expect(fairest.newlyLate).toEqual([]);
    expect(fairest.rush?.late).toBe(false);
    expect(top.newlyLate).toEqual([GLOBEX]);
    expect(outcome(rushAtTop, GLOBEX)).toEqual({ finish: THURSDAY, late: true });
  });

  it('4b. "after Globex" is the highest place in the queue that makes nobody late', () => {
    for (let index = 0; index <= globexIndex; index += 1) {
      const plan = schedule(withRush(baseline, { index }));
      expect(newlyLate(plan), `rush at place ${index + 1}`).toEqual([GLOBEX]);
    }
  });

  it('other requests move at the top without missing their dates', () => {
    const moved = baseline.requests
      .filter((request) => outcome(rushAtTop, request.id)?.finish !== outcome(before, request.id)?.finish)
      .map((request) => request.id);
    expect(moved).toEqual([GLOBEX, 'umbrella-dpa-renewal', 'stark-msa-redline', 'pied-piper-code-escrow']);
    expect(outcome(rushAtTop, 'stark-msa-redline')).toEqual({ finish: '2027-01-13', late: false });
  });
});
