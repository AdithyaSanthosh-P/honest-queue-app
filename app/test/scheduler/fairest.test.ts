import { describe, expect, it } from 'vitest';
import { randomDesk, widenDesk } from '../../eval/lib/random-desk';
import { parseSteps } from '../../eval/lib/notation';
import { toDesk, toRequest, type TidyRequest } from '../../eval/lib/tidy';
import { fromDayNumber, toDayNumber, weekdayOf } from '../../shared/dates';
import type { DeskInput, Offer, PlaceScore, Policy, QueuedRequest } from '../../shared/scheduler';
import { compareOffers, insertRequest, schedule, SchedulerError } from '../../src/scheduler';
import { prepare, simulate } from '../../src/scheduler/engine';

/**
 * "Find the fairest place" (wave 2, F): every place in the queue is tried for the rush request
 * and ranked by (1) promises missed, the rush's own included, (2) working days overdue, added
 * up, (3) the higher place.
 */

const MONDAY = '2027-01-04';
const TUESDAY = '2027-01-05';
const WEDNESDAY = '2027-01-06';
const FRIDAY = '2027-01-08';

const FAIREST: Offer = { id: 'fairest', placement: { kind: 'fairest' } };

function request(id: string, steps: string, deadline?: string): TidyRequest {
  return deadline === undefined ? { id, steps: parseSteps(steps) } : { id, deadline, steps: parseSteps(steps) };
}

/** One Legal reviewer, Ana, from Monday; nobody away. */
function oneReviewerDesk(requests: TidyRequest[], extra: Partial<DeskInput> = {}): DeskInput {
  return { ...toDesk({ today: MONDAY, reviewers: [{ id: 'Ana', team: 'Legal' }], absences: [], holidays: [], requests }), ...extra };
}

/** Each place as [place, sure misses, days late], or [place, at least N sure misses, 'stopped'] where the scan stopped playing it early. */
const scoresOf = (scores: readonly PlaceScore[]) =>
  scores.map((score) => (score.partial === true ? [score.position, score.missedPromises, 'stopped'] : [score.position, score.missedPromises, score.overdueDays]));

/** Working days after `from` up to and including `to`, Monday to Friday, given holidays. */
function workingDaysAfter(from: string, to: string, holidays: ReadonlySet<string>): number {
  let count = 0;
  for (let day = toDayNumber(from) + 1; day <= toDayNumber(to); day += 1) {
    const date = fromDayNumber(day);
    if (weekdayOf(date) <= 5 && !holidays.has(date)) count += 1;
  }
  return count;
}

/**
 * The score of one place worked out the long way, from the full plan `schedule` gives: an
 * independent check on the scan, which plans day by day only.
 */
function scoreFromFullPlan(desk: DeskInput, rush: QueuedRequest, position: number): PlaceScore {
  const plan = schedule({ ...desk, requests: insertRequest(desk.requests, rush, { index: position }) });
  const baseline = new Map(schedule(desk).results.map((result) => [result.id, result.late]));
  const holidays = new Set(desk.holidays);
  let missedPromises = 0;
  let newlyLate = 0;
  let possibleMisses = 0;
  let overdueDays = 0;
  for (const result of plan.results) {
    // An existing request late now that kept its promise without the rush (the rush itself is not one).
    if (result.id !== rush.id && result.late === true && baseline.get(result.id) !== true) newlyLate += 1;
    if (result.late !== true || result.promisedDate === null) continue;
    if (result.status === 'uncertain') {
      possibleMisses += 1;
      continue;
    }
    missedPromises += 1;
    const end = result.status === 'past-horizon' ? plan.lastDay : (result.finish as string);
    overdueDays += workingDaysAfter(result.promisedDate, end, holidays);
  }
  return { position, missedPromises, newlyLate, possibleMisses, overdueDays };
}

/**
 * Lower is fairer: fewer sure misses, then fewer existing requests newly late (the rush's own miss
 * counts less than breaking a promise already made), then fewer possible misses, then fewer days
 * late, then the higher place.
 */
function fairer(a: PlaceScore, b: PlaceScore): number {
  return (
    a.missedPromises - b.missedPromises ||
    a.newlyLate - b.newlyLate ||
    a.possibleMisses - b.possibleMisses ||
    a.overdueDays - b.overdueDays ||
    a.position - b.position
  );
}

describe('the fairest place on small desks worked out by hand', () => {
  it('nobody misses a promise in the middle: the top makes A late, the bottom makes the rush late', () => {
    // Ana does one day of work a day. A must be done Monday, the rush Tuesday, B Wednesday.
    const desk = oneReviewerDesk([request('A', 'Legal:1', MONDAY), request('B', 'Legal:1', WEDNESDAY)]);
    const rush = toRequest(request('RUSH', 'Legal:1', TUESDAY));
    const [fairest] = compareOffers(desk, rush, [FAIREST]).offers;
    expect(fairest).toMatchObject({ outcome: 'placed', position: 1, newlyLate: [] });
    expect(fairest.rush).toMatchObject({ finish: TUESDAY, late: false });
    expect(fairest.fairest).toMatchObject({ position: 1, missedPromises: 0, overdueDays: 0, unknown: [], checked: 3, total: 3 });
    // At the bottom the rush is past its Tuesday promise by Wednesday morning: already worse than
    // the middle (no misses), so that place is not played to the end (Codex's review of F, MUST 2).
    expect(scoresOf(fairest.fairest?.scores ?? [])).toEqual([
      [0, 1, 1],
      [1, 0, 0],
      [2, 1, 'stopped'],
    ]);
  });

  it('fewer missed promises beat fewer overdue days', () => {
    // At the bottom only the rush is late, but by four days; higher up, three requests or two miss theirs.
    const desk = oneReviewerDesk([request('A', 'Legal:1', MONDAY), request('B', 'Legal:2', WEDNESDAY)]);
    const rush = toRequest(request('RUSH', 'Legal:2', MONDAY));
    const [fairest] = compareOffers(desk, rush, [FAIREST]).offers;
    expect(scoresOf(fairest.fairest?.scores ?? [])).toEqual([
      [0, 3, 5],
      [1, 2, 4],
      [2, 1, 4],
    ]);
    expect(fairest.position).toBe(2);
  });

  it('with the same number of missed promises, fewer overdue days win, even lower in the queue', () => {
    // At the top A finishes Thursday, three days late; below A the rush finishes Thursday, one day late.
    const desk = oneReviewerDesk([request('A', 'Legal:1', MONDAY)]);
    const rush = toRequest(request('RUSH', 'Legal:3', WEDNESDAY));
    const [fairest] = compareOffers(desk, rush, [FAIREST]).offers;
    expect(scoresOf(fairest.fairest?.scores ?? [])).toEqual([
      [0, 1, 3],
      [1, 1, 1],
    ]);
    expect(fairest).toMatchObject({ position: 1, newlyLate: [] });
    expect(fairest.rush).toMatchObject({ late: true });
  });

  it('a full tie goes to the highest place', () => {
    // Everyone is due Monday and Ana can only do one a day: every order misses two promises by three days
    // in all. B is late already; at the top A becomes late too, so the top breaks a promise already kept,
    // and the second and third places tie: the higher wins.
    const desk = oneReviewerDesk([request('A', 'Legal:1', MONDAY), request('B', 'Legal:1', MONDAY)]);
    const rush = toRequest(request('RUSH', 'Legal:1', MONDAY));
    const [fairest] = compareOffers(desk, rush, [FAIREST]).offers;
    expect(scoresOf(fairest.fairest?.scores ?? [])).toEqual([
      [0, 2, 3],
      [1, 2, 3],
      [2, 2, 3],
    ]);
    expect(fairest.fairest?.scores.map((score) => score.newlyLate)).toEqual([1, 0, 0]);
    expect(fairest.position).toBe(1);
  });

  it("coord's tie-break: with the same sure misses, a place that breaks nobody else's promise beats one that does, even lower down", () => {
    // A is due Monday, the rush Monday too. At the top A misses its promise; below A only the rush is
    // late, by a day. One sure miss and one day late either way: the rush's own miss counts less.
    const desk = oneReviewerDesk([request('A', 'Legal:1', MONDAY)]);
    const rush = toRequest(request('RUSH', 'Legal:1', MONDAY));
    const [fairest] = compareOffers(desk, rush, [FAIREST]).offers;
    expect(scoresOf(fairest.fairest?.scores ?? [])).toEqual([
      [0, 1, 1],
      [1, 1, 1],
    ]);
    expect(fairest.fairest?.scores.map((score) => score.newlyLate)).toEqual([1, 0]);
    expect(fairest).toMatchObject({ position: 1, newlyLate: [] });
    // The rush itself would finish a working day after it was wanted, and the ranking says so.
    expect(fairest.fairest).toMatchObject({ missed: ['RUSH'], rushDaysLate: 1 });
  });

  it('an empty queue has one place: the top', () => {
    const rush = toRequest(request('RUSH', 'Legal:2', MONDAY));
    const [fairest] = compareOffers(oneReviewerDesk([]), rush, [FAIREST]).offers;
    expect(fairest).toMatchObject({ outcome: 'placed', position: 0 });
    expect(scoresOf(fairest.fairest?.scores ?? [])).toEqual([[0, 1, 1]]);
  });

  it('a request with a promise but no date is listed as unknown, and never counted as late', () => {
    const unsized: QueuedRequest = {
      id: 'UNSIZED',
      promisedDate: MONDAY,
      steps: [{ team: 'Legal', days: null, reviewer: null, owner: null }],
    };
    const desk = oneReviewerDesk([request('A', 'Legal:1', TUESDAY)]);
    desk.requests.push(unsized);
    const rush = toRequest(request('RUSH', 'Legal:1', MONDAY));
    const [fairest] = compareOffers(desk, rush, [FAIREST]).offers;
    expect(fairest.fairest).toMatchObject({ position: 0, missedPromises: 0, overdueDays: 0, unknown: ['UNSIZED'] });
  });

  it('a request still unfinished on the last day is a sure miss, late by at least the days up to then', () => {
    // The plan looks no further than Wednesday; a five-day request can't finish by then.
    const desk = oneReviewerDesk([request('LONG', 'Legal:5', MONDAY)], { lastDay: WEDNESDAY });
    const rush = toRequest(request('RUSH', 'Legal:1', FRIDAY));
    const [fairest] = compareOffers(desk, rush, [FAIREST]).offers;
    // At the top the rush is done Monday, on time; LONG runs past Wednesday, late by two working days so far.
    // At the bottom the rush never gets Ana before Wednesday ends, so its promise can't be judged.
    expect(fairest.fairest).toMatchObject({ position: 0, missedPromises: 1, overdueDays: 2, missed: ['LONG'], overdueAtLeast: true, unknown: [] });
  });
});

describe('the fairest offer next to the other offers', () => {
  const desk = oneReviewerDesk([request('A', 'Legal:1', MONDAY), request('B', 'Legal:1', WEDNESDAY)]);
  const rush = toRequest(request('RUSH', 'Legal:1', TUESDAY));

  it('is measured exactly as an offer at the same place, and only it carries the ranking', () => {
    const comparison = compareOffers(desk, rush, [
      FAIREST,
      { id: 'second', placement: { kind: 'position', index: 1 } },
      { id: 'top', placement: { kind: 'top' } },
    ]);
    const [fairest, second, top] = comparison.offers;
    // Everything but the offer's name, its placement and the ranking itself.
    const measured = (offer: typeof fairest) => ({ ...offer, offerId: null, placement: null, fairest: null });
    expect(fairest.fairest).toBeDefined();
    expect(measured(fairest)).toEqual(measured(second));
    expect(second.fairest).toBeUndefined();
    expect(top.fairest).toBeUndefined();
  });

  it('is ranked on the desk being planned, what-if edits included; impacts are still measured against today', () => {
    // What if B were due Tuesday? Then no place keeps everyone on time.
    const whatIf: DeskInput = {
      ...desk,
      requests: desk.requests.map((queued) => (queued.id === 'B' ? { ...queued, promisedDate: TUESDAY } : queued)),
    };
    const [fairest] = compareOffers(whatIf, rush, [FAIREST], { against: desk }).offers;
    expect(scoresOf(fairest.fairest?.scores ?? [])).toEqual([
      [0, 2, 2],
      [1, 1, 1],
      [2, 1, 1],
    ]);
    // The middle and the bottom each miss one promise by a day, but in the middle that is B, an existing
    // request, and at the bottom only the rush: the bottom wins (coord's tie-break).
    expect(fairest.fairest?.scores.map((score) => score.newlyLate)).toEqual([2, 1, 0]);
    expect(fairest.position).toBe(2);
    // Measured against today's desk, nobody moves: A Monday and B Tuesday as before.
    expect(fairest.impacts).toEqual([]);
  });

  it('refuses a rush that is already in the queue', () => {
    let code: string | undefined;
    try {
      compareOffers(desk, desk.requests[0], [FAIREST]);
    } catch (error) {
      if (error instanceof SchedulerError) code = error.code;
    }
    expect(code).toBe('DUPLICATE_REQUEST');
  });
});

describe('property: the fairest place is never worse than any other place under the ranking', () => {
  const RULES: [string, Partial<Policy>][] = [
    ['any reviewer may carry on', { stickyOwner: false, reviewerOrder: 'listed' }],
    ['the owner keeps the step', { stickyOwner: true, reviewerOrder: 'listed' }],
  ];
  const SEEDS = Array.from({ length: 120 }, (_, index) => 5000 + index);

  it.each(RULES)(
    '%s: on 120 seeded random desks, every place scored the long way agrees with the scan, and none beats the winner',
    (_label, policy) => {
      let places = 0;
      let notTop = 0;
      let tiedWinners = 0;
      let stopped = 0;
      for (const seed of SEEDS) {
        const desk = toDesk(randomDesk(seed, { policy }));
        const team = desk.reviewers[0].team;
        const other = desk.reviewers[desk.reviewers.length - 1].team;
        // A rush that competes: the first reviewer's team for two days, then another team, due in three days.
        const competing = toRequest({
          id: 'RUSH',
          deadline: fromDayNumber(toDayNumber(desk.today) + 3),
          steps: [
            { team, days: 2 },
            { team: other, days: 1 },
          ],
        });
        // A rush with no promise of its own: many places tie, so the tie-break is tested too.
        const unpromised = toRequest({ id: 'RUSH', steps: [{ team: other, days: 1 }] });
        for (const rush of [competing, unpromised]) {
          const [fairest] = compareOffers(desk, rush, [FAIREST]).offers;
          const ranking = fairest.fairest;
          expect(ranking, `seed ${seed}`).toBeDefined();
          if (ranking === undefined) continue;
          expect(ranking.scores, `seed ${seed}`).toHaveLength(desk.requests.length + 1);
          const longWay = ranking.scores.map((score) => scoreFromFullPlan(desk, rush, score.position));
          ranking.scores.forEach((score, index) => {
            if (score.partial === true) {
              // Stopped early: a lower bound on its sure misses, already more than the winner's.
              expect(longWay[index].missedPromises, `seed ${seed} place ${score.position}`).toBeGreaterThanOrEqual(score.missedPromises);
              expect(score.missedPromises, `seed ${seed} place ${score.position}`).toBeGreaterThan(ranking.missedPromises);
              stopped += 1;
            } else expect(score, `seed ${seed} place ${score.position}`).toEqual(longWay[index]);
          });
          for (const place of longWay) {
            expect(fairer(ranking, place) <= 0, `seed ${seed}: place ${place.position} beats ${ranking.position}`).toBe(true);
          }
          expect(fairest.position, `seed ${seed}`).toBe(ranking.position);
          places += longWay.length;
          if (ranking.position > 0) notTop += 1;
          const tied = longWay.filter((place) => place.missedPromises === ranking.missedPromises && place.overdueDays === ranking.overdueDays);
          if (tied.length > 1) tiedWinners += 1;
        }
      }
      // The desks must actually test something: many places, winners that aren't just the top,
      // and winners that tie with another place.
      expect(places).toBeGreaterThan(1200);
      expect(notTop).toBeGreaterThan(10);
      expect(tiedWinners).toBeGreaterThan(10);
      // And places the scan stopped early, each checked against its full plan.
      expect(stopped).toBeGreaterThan(50);
    },
    120_000,
  );
});

describe('the quiet day-by-day play the scan uses', () => {
  it('ends every request exactly where the recorded play does, on 200 seeded random desks', () => {
    for (const seed of Array.from({ length: 200 }, (_, index) => 7000 + index)) {
      const desk = toDesk(randomDesk(seed, { policy: { stickyOwner: seed % 2 === 0 } }));
      const recorded = prepare(desk);
      const quiet = prepare(desk);
      simulate(recorded);
      expect(simulate(quiet, undefined, true), `seed ${seed}`).toEqual({ slots: [], waits: [] });
      expect(quiet.states, `seed ${seed}`).toEqual(recorded.states);
    }
  });
});

describe("Codex's review of F, MUST 1: a date that depends on an unsized step is never a sure miss", () => {
  // The owner keeps the step; one reviewer per team. U (one step for B, no size yet) is first;
  // X needs a day of A, then a day of B, by Tuesday; Y has three days of B. The rush needs a day of A.
  const TWO_TEAMS = [
    { id: 'a', team: 'A' },
    { id: 'b', team: 'B' },
  ];
  const unsizedU: QueuedRequest = { id: 'U', promisedDate: null, steps: [{ team: 'B', days: null, reviewer: null, owner: null }] };
  const x = toRequest(request('X', 'A:1>B:1', TUESDAY));
  const y = toRequest(request('Y', 'B:3'));
  const rush = toRequest(request('RUSH', 'A:1', TUESDAY));
  const deskWith = (u: QueuedRequest): DeskInput => ({
    ...toDesk({ today: MONDAY, reviewers: TWO_TEAMS, absences: [], holidays: [], requests: [], policy: { stickyOwner: true } }),
    requests: [u, x, y],
  });

  it('with U unsized, X being late depends on U: no place has a sure miss, and the winner says what it depends on', () => {
    const [fairest] = compareOffers(deskWith(unsizedU), rush, [FAIREST]).offers;
    const ranking = fairest.fairest;
    expect(ranking?.scores.map((score) => score.missedPromises)).toEqual([0, 0, 0, 0]);
    expect(ranking).toMatchObject({ missed: [], uncertain: ['X'], dependsOn: ['U'] });
  });

  it('with U sized at one day, the third place keeps every promise and wins, with nothing left uncertain', () => {
    const sizedU = toRequest(request('U', 'B:1'));
    const [fairest] = compareOffers(deskWith(sizedU), rush, [FAIREST]).offers;
    expect(fairest.position).toBe(2);
    expect(fairest.fairest).toMatchObject({ missedPromises: 0, possibleMisses: 0, missed: [], uncertain: [], dependsOn: [] });
  });
});

describe("the scan's time budget (Codex's review of F, MUST 2)", () => {
  it('when the budget is spent, the best place found so far is kept and the ranking says how many places it checked', () => {
    const desk = oneReviewerDesk([request('A', 'Legal:1', MONDAY), request('B', 'Legal:1', WEDNESDAY)]);
    const rush = toRequest(request('RUSH', 'Legal:1', TUESDAY));
    // A clock that moves a second per look and a budget of a second and a half: two places are scored.
    let now = 0;
    const [fairest] = compareOffers(desk, rush, [FAIREST], { scanBudgetMs: 1500, clock: () => (now += 1000) }).offers;
    // The top makes A late; the second place keeps every promise and leads when time runs out.
    expect(fairest).toMatchObject({ outcome: 'placed', position: 1 });
    expect(fairest.fairest).toMatchObject({ checked: 2, total: 3 });
    expect(fairest.fairest?.scores).toHaveLength(2);
  });

  it('without a clock every place is scored: the scheduler never reads the time itself', () => {
    const desk = oneReviewerDesk([request('A', 'Legal:1', MONDAY), request('B', 'Legal:1', WEDNESDAY)]);
    const rush = toRequest(request('RUSH', 'Legal:1', TUESDAY));
    const [fairest] = compareOffers(desk, rush, [FAIREST], { scanBudgetMs: -1 }).offers;
    expect(fairest.fairest).toMatchObject({ checked: 3, total: 3 });
  });
});

describe('the last round of the review of F: the ranking agrees with the full plan of its place', () => {
  /** Every promised request the full plan calls uncertain is uncertain in the ranking; every firm one is judged sure. */
  function expectAgreement(desk: DeskInput, rush: QueuedRequest, label: string): void {
    const [offer] = compareOffers(desk, rush, [FAIREST]).offers;
    const ranking = offer.fairest;
    if (ranking === undefined) throw new Error(`${label}: no ranking`);
    for (const result of offer.plan.results) {
      if (result.promisedDate === null) continue;
      if (result.status === 'uncertain') {
        expect(ranking.uncertain, `${label}: ${result.id} is uncertain in the plan`).toContain(result.id);
        expect(ranking.missed, `${label}: ${result.id}`).not.toContain(result.id);
        for (const cause of result.uncertainBecause) expect(ranking.dependsOn, `${label}: ${result.id} depends on ${cause}`).toContain(cause);
      } else if (result.status === 'firm') {
        expect(ranking.uncertain, `${label}: ${result.id} is firm in the plan`).not.toContain(result.id);
        expect(ranking.missed.includes(result.id), `${label}: ${result.id} late ${result.late}`).toBe(result.late === true);
      }
    }
  }

  it('a sized step on a team with nobody on it makes the dates it can change uncertain, as the full plan says (1)', () => {
    // Privacy has nobody. U: a day of Legal, then Privacy, then two days of Legal; X needs two days of Legal by Tuesday.
    const desk: DeskInput = {
      ...oneReviewerDesk([request('U', 'Legal:1>Privacy:1>Legal:2'), request('X', 'Legal:2', TUESDAY)]),
    };
    desk.teams = [...desk.teams, { id: 'Privacy', name: 'Privacy' }];
    const rush = toRequest(request('RUSH', 'Legal:1'));
    expectAgreement(desk, rush, 'unstaffed');
    const [offer] = compareOffers(desk, rush, [FAIREST]).offers;
    expect(offer.fairest?.uncertain).toContain('X');
    expect(offer.fairest?.dependsOn).toEqual(['U']);
  });

  it('a request past the plan\'s last day whose date a missing size could change keeps its cause (1)', () => {
    const unsized: QueuedRequest = { id: 'U', promisedDate: null, steps: [{ team: 'Legal', days: null, reviewer: null, owner: null }] };
    const desk = oneReviewerDesk([request('J', 'Legal:5', MONDAY)], { lastDay: WEDNESDAY });
    desk.requests.unshift(unsized);
    const [offer] = compareOffers(desk, toRequest(request('RUSH', 'Legal:1')), [FAIREST]).offers;
    expect(offer.fairest).toMatchObject({ missed: [], uncertain: ['J'], dependsOn: ['U'] });
  });

  it('on 150 seeded desks with unsized steps, steps with no team and a team with nobody on it, the ranking agrees with the full plan', () => {
    for (const seed of Array.from({ length: 150 }, (_, index) => 11_000 + index)) {
      const desk = widenDesk(toDesk(randomDesk(seed, { policy: { stickyOwner: seed % 2 === 0 } })), seed, { unsized: 0.15, noTeam: 0.05 });
      desk.teams = [...desk.teams, { id: 'Nobody', name: 'Nobody' }];
      if (seed % 3 === 0) desk.requests[desk.requests.length - 1].steps.push({ team: 'Nobody', days: 1, reviewer: null, owner: null });
      const rush = toRequest({ id: 'RUSH', deadline: fromDayNumber(toDayNumber(desk.today) + 3), steps: [{ team: desk.reviewers[0].team, days: 2 }] });
      expectAgreement(desk, rush, `seed ${seed}`);
    }
  });
});

describe('the last round of the review of F: one time budget for both scans (2)', () => {
  it('the harmless-place scan stops at the same budget and says how many places it checked, instead of claiming there is none', () => {
    // Every place but the bottom makes A or B late: the harmless place is the bottom, the third place.
    const desk = oneReviewerDesk([request('A', 'Legal:1', MONDAY), request('B', 'Legal:1', TUESDAY)]);
    const rush = toRequest(request('RUSH', 'Legal:1', FRIDAY));
    let now = 0;
    const comparison = compareOffers(desk, rush, [{ id: 'harmless', placement: { kind: 'no-new-missed-promises' } }], {
      scanBudgetMs: 1500,
      clock: () => (now += 1000),
    });
    const [harmless] = comparison.offers;
    expect(harmless.outcome).toBe('not-possible');
    expect(harmless.searched).toEqual({ checked: 2, total: 3 });
    // Without a clock the same desk finds the bottom.
    expect(compareOffers(desk, rush, [{ id: 'harmless', placement: { kind: 'no-new-missed-promises' } }]).offers[0]).toMatchObject({ outcome: 'placed', position: 2 });
  });

  it('a kept place is used as it is: no scan runs (3)', () => {
    const desk = oneReviewerDesk([request('A', 'Legal:1', MONDAY), request('B', 'Legal:1', WEDNESDAY)]);
    const rush = toRequest(request('RUSH', 'Legal:1', TUESDAY));
    const [fairest, harmless] = compareOffers(desk, rush, [
      { id: 'fairest', placement: { kind: 'fairest', at: 2 } },
      { id: 'harmless', placement: { kind: 'no-new-missed-promises', at: 0 } },
    ]).offers;
    expect([fairest.position, harmless.position]).toEqual([2, 0]);
    expect(fairest.fairest).toBeUndefined();
  });
});
