import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadDemoDesk, moveAbsence } from '../../eval/lib/demo-desk';
import { loadSet, SET_NAMES, type EvalOption, type EvalSet } from '../../eval/lib/load';
import { parseSteps } from '../../eval/lib/notation';
import { deskForOption } from '../../eval/lib/run';
import { toDesk, toRequest, type TidyDesk, type TidyRequest } from '../../eval/lib/tidy';
import { toDayNumber, weekdayOf } from '../../shared/dates';
import type { DeskInput, Offer, OfferResult, Placement, Policy } from '../../shared/scheduler';
import { compareOffers, firstPlaceWithNoNewMissedPromises, schedule, SchedulerError } from '../../src/scheduler';

const MONDAY = '2027-01-04';
const TUESDAY = '2027-01-05';
const WEDNESDAY = '2027-01-06';
const THURSDAY = '2027-01-07';

const offer = (id: string, placement: Placement): Offer => ({ id, placement });
const placementOf = (option: EvalOption): Placement =>
  option.before === 'FIRST' ? { kind: 'top' } : { kind: 'before', request: option.before };

function request(id: string, steps: string, deadline?: string): TidyRequest {
  return deadline === undefined ? { id, steps: parseSteps(steps) } : { id, deadline, steps: parseSteps(steps) };
}

function errorCode(run: () => unknown): string | undefined {
  try {
    run();
  } catch (error) {
    if (error instanceof SchedulerError) return error.code;
    throw error;
  }
  return undefined;
}

describe('the three keyed sets: who becomes late under each option', () => {
  /** From the key: late under the option, not late in the baseline, and not the rush itself. */
  function newlyLateInKey(set: EvalSet, option: string): string[] {
    const lateBefore = new Set(set.key.filter((row) => row.option === 'baseline' && row.late).map((row) => row.requestId));
    return set.key
      .filter((row) => row.option === option && row.late && row.requestId !== set.rush.id && !lateBefore.has(row.requestId))
      .map((row) => row.requestId);
  }

  it.each(SET_NAMES)('%s: newly late lists and every date match the key', (name) => {
    const set = loadSet(name);
    // Options that only place the rush are compared in one call, as the app does.
    const plain = Object.entries(set.options).filter(([, option]) => option.removeAbsences === undefined);
    const comparison = compareOffers(
      set.baseline,
      set.rush,
      plain.map(([label, option]) => offer(label, placementOf(option))),
    );
    const listedBaseline = comparison.baseline;
    const results = new Map<string, OfferResult>(comparison.offers.map((result) => [result.offerId, result]));

    // An option that also changes the calendar (set B's "cover") is its own comparison.
    for (const [label, option] of Object.entries(set.options)) {
      if (option.removeAbsences === undefined) continue;
      const desk = { ...deskForOption(set, option), requests: set.baseline.requests };
      results.set(label, compareOffers(desk, set.rush, [offer(label, placementOf(option))]).offers[0]);
    }

    let rows = 0;
    for (const label of Object.keys(set.options)) {
      const result = results.get(label) as OfferResult;
      expect(result.outcome).toBe('placed');
      // Every date under this option matches the key.
      for (const row of set.key.filter((keyRow) => keyRow.option === label)) {
        const planned = result.plan.results.find((candidate) => candidate.id === row.requestId);
        expect([row.requestId, planned?.finish, planned?.late]).toEqual([row.requestId, row.finish, row.late]);
        rows += 1;
      }
      // Newly late, measured against the baseline on the listed calendar, as the key does.
      const lateBefore = new Set(listedBaseline.results.filter((r) => r.late).map((r) => r.id));
      const newlyLate = result.plan.results
        .filter((r) => r.late && r.id !== set.rush.id && !lateBefore.has(r.id))
        .map((r) => r.id);
      expect(newlyLate, `option ${label}`).toEqual(newlyLateInKey(set, label));
      if (set.options[label].removeAbsences === undefined) {
        expect(result.newlyLate, `option ${label}`).toEqual(newlyLateInKey(set, label));
      }
    }
    for (const row of set.key.filter((keyRow) => keyRow.option === 'baseline')) {
      const planned = listedBaseline.results.find((candidate) => candidate.id === row.requestId);
      expect([row.requestId, planned?.finish, planned?.late]).toEqual([row.requestId, row.finish, row.late]);
      rows += 1;
    }
    expect(rows).toBe(set.key.length);
    console.log(`${name}: newly late lists match the key for ${Object.keys(set.options).join(', ')}`);
  });
});

describe('the sample desk: compare offers for the rush', () => {
  const { file, baseline, rush } = loadDemoDesk();
  const GLOBEX = file.story.request;
  const offers = [
    offer('top', { kind: 'top' }),
    offer('after-globex', { kind: 'after', request: GLOBEX }),
    offer('harmless', { kind: 'no-new-missed-promises' }),
    offer('later', { kind: 'defer' }),
  ];
  const comparison = compareOffers(baseline, rush, offers);
  const [top, afterGlobex, harmless, later] = comparison.offers;

  it('answers each offer in the order asked', () => {
    expect(comparison.offers.map((result) => [result.offerId, result.outcome, result.position])).toEqual([
      ['top', 'placed', 0],
      ['after-globex', 'placed', 2],
      ['harmless', 'placed', 2],
      ['later', 'deferred', null],
    ]);
    expect(comparison.baseline).toEqual(schedule(baseline));
  });

  it('at the top, the rush meets its date and Globex misses its own', () => {
    expect(top.rush).toMatchObject({ id: rush.id, position: 0, finish: TUESDAY, late: false });
    expect(top.newlyLate).toEqual([GLOBEX]);
  });

  it('lists every request that moves, in queue order, with before and after', () => {
    expect(
      top.impacts.map((impact) => [impact.request, impact.finishBefore, impact.finishAfter, impact.workingDaysLater, impact.newlyLate]),
    ).toEqual([
      [GLOBEX, TUESDAY, THURSDAY, 2, true],
      ['umbrella-dpa-renewal', THURSDAY, '2027-01-08', 1, false],
      ['stark-msa-redline', '2027-01-08', '2027-01-13', 3, false],
      ['pied-piper-code-escrow', '2027-01-20', '2027-01-21', 1, false],
    ]);
    expect(top.impacts[0]).toMatchObject({
      promisedDate: WEDNESDAY,
      lateBefore: false,
      lateAfter: true,
      statusBefore: 'firm',
      statusAfter: 'firm',
    });
  });

  it("shows the first day Globex's plan changes: Monday, when both Legal reviewers are taken", () => {
    expect(top.impacts[0].firstDivergence).toEqual({
      date: MONDAY,
      before: { kind: 'work', slot: { date: MONDAY, reviewer: 'Ana', request: GLOBEX, step: 0 } },
      after: {
        kind: 'wait',
        wait: {
          date: MONDAY,
          request: GLOBEX,
          step: 0,
          reason: 'busy',
          detail: {
            team: 'Legal',
            limitedTo: 'team',
            blockers: [
              { reviewer: 'Ben', why: 'busy', request: 'hr-contractor-policy', step: 0 },
              { reviewer: 'Ana', why: 'busy', request: rush.id, step: 0 },
            ],
          },
        },
      },
    });
  });

  it('after Globex, nobody becomes late and the rush finishes Wednesday, the day it is wanted', () => {
    expect(afterGlobex.newlyLate).toEqual([]);
    expect(afterGlobex.impacts.map((impact) => impact.request)).not.toContain(GLOBEX);
    expect(afterGlobex.rush).toMatchObject({ position: 2, finish: WEDNESDAY, late: false });
  });

  it('the highest harmless place is just after Globex', () => {
    expect(comparison.firstPlaceWithNoNewMissedPromises).toBe(2);
    expect(firstPlaceWithNoNewMissedPromises(baseline, rush)).toBe(2);
    expect(harmless.plan).toEqual(afterGlobex.plan);
    expect(harmless.newlyLate).toEqual([]);
  });

  it('deferring changes nothing', () => {
    expect(later).toMatchObject({ outcome: 'deferred', position: null, rush: null, impacts: [], newlyLate: [] });
    expect(later.plan).toEqual(comparison.baseline);
  });

  it('a comparison cannot be changed by whoever reads it, though deferred offers share the baseline plan (review note L2-11)', () => {
    const fresh = compareOffers(baseline, rush, offers);
    expect(Object.isFrozen(fresh)).toBe(true);
    expect(Object.isFrozen(fresh.baseline.results[0])).toBe(true);
    expect(Object.isFrozen(fresh.offers[0].impacts[0])).toBe(true);
    expect(() => {
      (fresh.offers[3].plan.results as unknown[]).push({});
    }).toThrow();
    expect(() => {
      (fresh.baseline.results[0] as { finish: string | null }).finish = null;
    }).toThrow();
    expect(fresh.baseline).toEqual(comparison.baseline);
  });

  it("the decisive edit: move Maya's day off within the same week and the top offer harms nobody", () => {
    const edited = compareOffers(moveAbsence(baseline, file.story.edit), rush, [offer('top', { kind: 'top' })]);
    expect(edited.offers[0].newlyLate).toEqual([]);
    expect(edited.offers[0].impacts.find((impact) => impact.request === GLOBEX)).toMatchObject({
      finishBefore: TUESDAY,
      finishAfter: WEDNESDAY,
      lateAfter: false,
      workingDaysLater: 1,
    });
    expect(edited.firstPlaceWithNoNewMissedPromises).toBe(0);
  });

  it('the same comparison twice gives the same answer, and the desk is left untouched', () => {
    const snapshot = JSON.stringify([baseline, rush, offers]);
    expect(compareOffers(baseline, rush, offers)).toEqual(comparison);
    expect(JSON.stringify([baseline, rush, offers])).toBe(snapshot);
  });
});

describe('where an offer puts the rush', () => {
  const desk = toDesk({
    today: MONDAY,
    reviewers: [{ id: 'Ana', team: 'Legal' }],
    absences: [],
    holidays: [],
    requests: [request('R1', 'Legal:1'), request('R2', 'Legal:1'), request('R3', 'Legal:1')],
    policy: { stickyOwner: true },
  });
  const rush = toRequest(request('RUSH', 'Legal:1'));
  const order = (placement: Placement) =>
    compareOffers(desk, rush, [offer('x', placement)]).offers[0].plan.results.map((result) => result.id);

  it.each<[string, Placement, string[]]>([
    ['top', { kind: 'top' }, ['RUSH', 'R1', 'R2', 'R3']],
    ['before R2', { kind: 'before', request: 'R2' }, ['R1', 'RUSH', 'R2', 'R3']],
    ['after R2', { kind: 'after', request: 'R2' }, ['R1', 'R2', 'RUSH', 'R3']],
    ['after the last', { kind: 'after', request: 'R3' }, ['R1', 'R2', 'R3', 'RUSH']],
    ['place 1 (0 first)', { kind: 'position', index: 1 }, ['R1', 'RUSH', 'R2', 'R3']],
    ['a place past the end', { kind: 'position', index: 50 }, ['R1', 'R2', 'R3', 'RUSH']],
    ['a place before the start', { kind: 'position', index: -3 }, ['RUSH', 'R1', 'R2', 'R3']],
    ['bottom', { kind: 'bottom' }, ['R1', 'R2', 'R3', 'RUSH']],
  ])('%s', (_label, placement, expected) => {
    expect(order(placement)).toEqual(expected);
  });

  it('with one reviewer, each place moves exactly the requests below it by one day', () => {
    const { offers } = compareOffers(desk, rush, [offer('top', { kind: 'top' }), offer('mid', { kind: 'after', request: 'R1' })]);
    expect(offers[0].impacts.map((impact) => [impact.request, impact.workingDaysLater])).toEqual([
      ['R1', 1],
      ['R2', 1],
      ['R3', 1],
    ]);
    expect(offers[1].impacts.map((impact) => impact.request)).toEqual(['R2', 'R3']);
    expect(offers[1].rush).toMatchObject({ position: 1, finish: TUESDAY });
  });

  it('refuses a place next to a request that is not in the queue, and a rush that is already queued', () => {
    expect(errorCode(() => compareOffers(desk, rush, [offer('x', { kind: 'before', request: 'R9' })]))).toBe('UNKNOWN_REQUEST');
    expect(errorCode(() => compareOffers(desk, rush, [offer('x', { kind: 'after', request: 'R9' })]))).toBe('UNKNOWN_REQUEST');
    expect(errorCode(() => compareOffers(desk, desk.requests[0], []))).toBe('DUPLICATE_REQUEST');
    expect(errorCode(() => firstPlaceWithNoNewMissedPromises(desk, desk.requests[0]))).toBe('DUPLICATE_REQUEST');
  });

  it('no offers still gives the baseline and the harmless place', () => {
    const comparison = compareOffers(desk, rush, []);
    expect(comparison.offers).toEqual([]);
    expect(comparison.firstPlaceWithNoNewMissedPromises).toBe(0);
  });
});

describe('late, newly late and how many working days', () => {
  it('counts working days, skipping the weekend and holidays', () => {
    // One Legal reviewer. R1 would finish Friday 8 Jan; the rush pushes it past the weekend and a Monday holiday.
    const desk = toDesk({
      today: '2027-01-08',
      reviewers: [{ id: 'Ana', team: 'Legal' }],
      absences: [],
      holidays: ['2027-01-11'],
      requests: [request('R1', 'Legal:1', '2027-01-08')],
    });
    const [top] = compareOffers(desk, toRequest(request('RUSH', 'Legal:1')), [offer('top', { kind: 'top' })]).offers;
    expect(top.impacts).toHaveLength(1);
    expect(top.impacts[0]).toMatchObject({
      finishBefore: '2027-01-08',
      finishAfter: '2027-01-12',
      workingDaysLater: 1,
      newlyLate: true,
    });
  });

  it('a request that was already late is not newly late', () => {
    const desk = toDesk({
      today: MONDAY,
      reviewers: [{ id: 'Ana', team: 'Legal' }],
      absences: [],
      holidays: [],
      requests: [request('R1', 'Legal:2', MONDAY), request('R2', 'Legal:1', WEDNESDAY)],
    });
    const comparison = compareOffers(desk, toRequest(request('RUSH', 'Legal:1')), [offer('top', { kind: 'top' })]);
    expect(comparison.offers[0].impacts.map((i) => [i.request, i.lateBefore, i.lateAfter, i.newlyLate])).toEqual([
      ['R1', true, true, false],
      ['R2', false, true, true],
    ]);
    expect(comparison.offers[0].newlyLate).toEqual(['R2']);
  });

  it('a request with no promised date moves but is never late', () => {
    const desk = toDesk({
      today: MONDAY,
      reviewers: [{ id: 'Ana', team: 'Legal' }],
      absences: [],
      holidays: [],
      requests: [request('R1', 'Legal:1')],
    });
    const [top] = compareOffers(desk, toRequest(request('RUSH', 'Legal:1')), [offer('top', { kind: 'top' })]).offers;
    expect(top.impacts[0]).toMatchObject({ lateBefore: null, lateAfter: null, newlyLate: false, workingDaysLater: 1 });
    expect(top.newlyLate).toEqual([]);
  });
});

describe('no place is assumed harmless', () => {
  // Ana is the only Legal reviewer and keeps a step once she starts it.
  // X needs Privacy on Monday and Legal on Tuesday, and is promised Tuesday.
  const desk = toDesk({
    today: MONDAY,
    reviewers: [
      { id: 'Ana', team: 'Legal' },
      { id: 'Maya', team: 'Privacy' },
    ],
    absences: [],
    holidays: [],
    requests: [request('X', 'Privacy:1>Legal:1', TUESDAY)],
    policy: { stickyOwner: true },
  });
  const rush = toRequest(request('RUSH', 'Legal:2'));

  it('a rush at the bottom can make a request above it late', () => {
    const [bottom] = compareOffers(desk, rush, [offer('bottom', { kind: 'bottom' })]).offers;
    expect(bottom.newlyLate).toEqual(['X']);
    expect(bottom.impacts[0]).toMatchObject({ finishBefore: TUESDAY, finishAfter: WEDNESDAY });
    expect(bottom.impacts[0].firstDivergence).toMatchObject({
      date: TUESDAY,
      after: { kind: 'wait', wait: { detail: { blockers: [{ reviewer: 'Ana', why: 'busy', request: 'RUSH', step: 0 }] } } },
    });
  });

  it('when every place makes somebody late, there is no harmless place and the offer says so', () => {
    const comparison = compareOffers(desk, rush, [offer('harmless', { kind: 'no-new-missed-promises' })]);
    expect(comparison.firstPlaceWithNoNewMissedPromises).toBeNull();
    expect(firstPlaceWithNoNewMissedPromises(desk, rush)).toBeNull();
    expect(comparison.offers[0]).toMatchObject({ outcome: 'not-possible', position: null, rush: null, impacts: [] });
    expect(comparison.offers[0].plan).toEqual(comparison.baseline);
  });

  it('under the any-reviewer rule the same rush at the bottom harms nobody', () => {
    const anyReviewer = { ...desk, policy: { stickyOwner: false } };
    expect(firstPlaceWithNoNewMissedPromises(anyReviewer, rush)).toBe(1);
  });
});

describe('every impact is consistent, on 150 random desks', () => {
  const { cases } = JSON.parse(
    readFileSync(fileURLToPath(new URL('../../eval/fixtures/reference-cases.json', import.meta.url)), 'utf8'),
  ) as { cases: { desk: TidyDesk }[] };
  const rules: Partial<Policy>[] = [{ stickyOwner: false }, { stickyOwner: true }];

  it('dates, late flags, working-day counts and the first changed day all agree with the two plans', () => {
    let impacts = 0;
    let earlier = 0;
    for (const { desk: tidy } of cases) {
      for (const policy of rules) {
        const desk: DeskInput = toDesk({ ...tidy, policy });
        const team = desk.reviewers[0].team;
        const rush = toRequest({ id: 'RUSH', deadline: desk.today, steps: [{ team, days: 2 }] });
        const places = [0, Math.floor(desk.requests.length / 2), desk.requests.length];
        const comparison = compareOffers(
          desk,
          rush,
          places.map((index) => offer(`place-${index}`, { kind: 'position', index })),
        );
        const holidays = new Set(desk.holidays);
        const workingDays = (from: string, to: string) => {
          let count = 0;
          for (let day = toDayNumber(from) + 1; day <= toDayNumber(to); day += 1) {
            const date = new Date(day * 86_400_000).toISOString().slice(0, 10);
            if (weekdayOf(date) <= 5 && !holidays.has(date)) count += 1;
          }
          return count;
        };
        for (const result of comparison.offers) {
          const before = new Map(comparison.baseline.results.map((r) => [r.id, r]));
          const after = new Map(result.plan.results.map((r) => [r.id, r]));
          const moved = desk.requests.filter((r) => before.get(r.id)?.finish !== after.get(r.id)?.finish).map((r) => r.id);
          expect(result.impacts.map((impact) => impact.request)).toEqual(moved);
          expect(result.newlyLate).toEqual(result.impacts.filter((i) => i.newlyLate).map((i) => i.request));
          for (const impact of result.impacts) {
            impacts += 1;
            const was = before.get(impact.request);
            const is = after.get(impact.request);
            expect([impact.finishBefore, impact.lateBefore]).toEqual([was?.finish, was?.late]);
            expect([impact.finishAfter, impact.lateAfter]).toEqual([is?.finish, is?.late]);
            expect(impact.newlyLate).toBe(is?.late === true && was?.late !== true);
            const [from, to] = [impact.finishBefore as string, impact.finishAfter as string];
            expect(impact.workingDaysLater).toBe(to > from ? workingDays(from, to) : -workingDays(to, from));
            if (to < from) earlier += 1;
            // The plans must already differ by the earlier of the two finish dates.
            expect(impact.firstDivergence).not.toBeNull();
            expect((impact.firstDivergence?.date as string) <= (from < to ? from : to)).toBe(true);
          }
          // The harmless place really is the highest one.
          const harmless = comparison.firstPlaceWithNoNewMissedPromises;
          if (result.position !== null && harmless !== null && result.position < harmless) {
            expect(result.newlyLate.length).toBeGreaterThan(0);
          }
        }
      }
    }
    console.log(`${impacts} impacts checked; in ${earlier} of them a request finishes earlier with the rush`);
    expect(impacts).toBeGreaterThan(500);
    expect(earlier).toBeGreaterThan(0);
    // 150 desks x 2 rule sets x 3 places: about a second, more on a busy machine.
  }, 60_000);
});

describe('an offer at a position that is not a finite number (review L2-4)', () => {
  const { baseline, rush } = loadDemoDesk();

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('is refused with BAD_INPUT, not put at the top: %s', (index) => {
    expect(errorCode(() => compareOffers(baseline, rush, [offer('x', { kind: 'position', index })]))).toBe('BAD_INPUT');
  });
});

describe('review L2-6: a place where a request runs past the horizon', () => {
  // One Legal reviewer and a plan that ends on Wednesday. R1 is promised Wednesday.
  const desk: DeskInput = toDesk({
    today: MONDAY,
    lastDay: WEDNESDAY,
    reviewers: [{ id: 'Ana', team: 'Legal' }],
    absences: [],
    holidays: [],
    requests: [request('R1', 'Legal:2', WEDNESDAY)],
  });
  const rush = toRequest(request('RUSH', 'Legal:3'));

  it('counts as a new missed promise, and the search goes on to a lower place instead of stopping', () => {
    const comparison = compareOffers(desk, rush, [
      offer('top', { kind: 'top' }),
      offer('first', { kind: 'no-new-missed-promises' }),
    ]);
    const [top, first] = comparison.offers;
    expect(top.impacts).toEqual([expect.objectContaining({ request: 'R1', statusAfter: 'past-horizon', lateAfter: true, newlyLate: true })]);
    expect(top.newlyLate).toEqual(['R1']);
    // The rush finishes Wednesday, on the last day itself; only R1 has no date.
    expect(top.caveats.noDate).toEqual(['R1']);
    expect(comparison.firstPlaceWithNoNewMissedPromises).toBe(1);
    expect(first).toMatchObject({ outcome: 'placed', position: 1, newlyLate: [] });
    expect(first.rush?.status).toBe('past-horizon');
  });
});

describe('review L2-7: the dates that slip, and what the answer cannot vouch for', () => {
  const { file, baseline, rush } = loadDemoDesk();

  it('slipped lists the requests that finish later but still keep their promise', () => {
    const [top] = compareOffers(baseline, rush, [offer('top', { kind: 'top' })]).offers;
    expect(top.newlyLate).toEqual([file.story.request]);
    expect(top.slipped).toEqual(['umbrella-dpa-renewal', 'stark-msa-redline', 'pied-piper-code-escrow']);
    expect(top.caveats).toEqual({ uncertain: [], noDate: [] });
  });

  it('caveats name requests whose dates are uncertain or missing, in the baseline or under the offer', () => {
    const withGap: DeskInput = {
      ...baseline,
      requests: [
        ...baseline.requests,
        { id: 'GAP', promisedDate: null, steps: [{ team: 'Legal', days: null, reviewer: null, owner: null }] },
      ],
    };
    const [top] = compareOffers(withGap, rush, [offer('top', { kind: 'top' })]).offers;
    expect(top.caveats.noDate).toEqual(['GAP']);
    expect(top.caveats.uncertain.length).toBeGreaterThan(0);
    expect(top.caveats.uncertain).not.toContain('GAP');
  });
});

describe('CR-3: a what-if comparison is measured against today\'s plan', () => {
  const set = loadSet('set-b');
  const cover = set.options.cover;
  // Today's desk, and the what-if desk with Mina working on 6 October.
  const today = set.baseline;
  const whatIf: DeskInput = { ...deskForOption(set, cover), requests: set.baseline.requests };
  const standard = offer('standard', { kind: 'before', request: cover.before });

  it('against today\'s plan, who becomes late matches the key; against the what-if plan it does not', () => {
    const lateBefore = new Set(set.key.filter((row) => row.option === 'baseline' && row.late).map((row) => row.requestId));
    const fromKey = set.key
      .filter((row) => row.option === 'cover' && row.late && row.requestId !== set.rush.id && !lateBefore.has(row.requestId))
      .map((row) => row.requestId)
      .sort();
    const [measuredToday] = compareOffers(whatIf, set.rush, [standard], { against: today }).offers;
    expect([...measuredToday.newlyLate].sort()).toEqual(fromKey);
    const [measuredWhatIf] = compareOffers(whatIf, set.rush, [standard]).offers;
    expect([...measuredWhatIf.newlyLate].sort()).not.toEqual(fromKey);
  });

  it('the baseline is today\'s plan, and a deferred offer shows what the what-if alone changes', () => {
    const comparison = compareOffers(whatIf, set.rush, [offer('later', { kind: 'defer' })], { against: today });
    expect(comparison.baseline.results).toEqual(schedule(today).results);
    const [later] = comparison.offers;
    const whatIfAlone = schedule(whatIf);
    expect(later.plan.results).toEqual(whatIfAlone.results);
    const changed = whatIfAlone.results
      .filter((result, index) => result.finish !== comparison.baseline.results[index].finish)
      .map((result) => result.id);
    expect(changed.length).toBeGreaterThan(0);
    expect(later.impacts.map((impact) => impact.request)).toEqual(changed);
  });

  it('the first place with no new missed promise is measured the same way', () => {
    const viaCompare = compareOffers(whatIf, set.rush, [], { against: today }).firstPlaceWithNoNewMissedPromises;
    expect(firstPlaceWithNoNewMissedPromises(whatIf, set.rush, { against: today })).toBe(viaCompare);
  });

  it('refuses a desk to compare against that holds different requests', () => {
    const fewer: DeskInput = { ...today, requests: today.requests.slice(1) };
    expect(errorCode(() => compareOffers(whatIf, set.rush, [standard], { against: fewer }))).toBe('BAD_INPUT');
  });
});
