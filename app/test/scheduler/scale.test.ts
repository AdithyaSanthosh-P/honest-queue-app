import { describe, expect, it } from 'vitest';
import { seeded } from '../../eval/lib/random-desk';
import { toDesk, toRequest, type TidyRequest } from '../../eval/lib/tidy';
import { addDays } from '../../shared/dates';
import type { Comparison, DeskInput, Offer, Policy } from '../../shared/scheduler';
import { compareOffers, schedule } from '../../src/scheduler';
import { FAIREST_SCAN_BUDGET_MS } from '../../src/scheduler/offers';
import { headroom, slowdown } from '../support/machine-speed';

/**
 * The biggest desk the app accepts (architecture §10 caps a desk at 200 requests).
 * A comparison has to stay well inside a function's 25-second limit; the plan's target is
 * 5 seconds (T-802), and on a laptop it takes under one. The threshold is loose on purpose
 * so a slow CI machine doesn't fail it; it is there to catch a step change, not a few percent.
 */

const TEAMS = ['Legal', 'Privacy', 'Security', 'Finance', 'Procurement'];

/**
 * Seconds of CPU this process spent since `since` (from `process.cpuUsage()`). The bounds below are
 * on CPU time, not the clock, so other programs busy on the same machine can't make them fail.
 */
function cpuSecondsSince(since: NodeJS.CpuUsage): number {
  const used = process.cpuUsage(since);
  return (used.user + used.system) / 1e6;
}

/** The same desk with a share of its steps not yet sized (review L2-1: that made uncertainty marking blow up). */
function withUnsized(desk: DeskInput, share: number): DeskInput {
  const random = seeded(11);
  return {
    ...desk,
    requests: desk.requests.map((request) => ({
      ...request,
      steps: request.steps.map((step) => (random() < share ? { ...step, days: null } : step)),
    })),
  };
}

function bigDesk(policy: Partial<Policy>): DeskInput {
  const random = seeded(7);
  const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
  const reviewers = TEAMS.flatMap((team) => [0, 1, 2, 3].map((index) => ({ id: `${team}-${index}`, team })));
  const absences = new Map<string, { reviewer: string; date: string }>();
  for (const reviewer of reviewers) {
    for (let count = 0; count < 6; count += 1) {
      const date = addDays('2027-01-04', between(0, 80));
      absences.set(`${date}|${reviewer.id}`, { reviewer: reviewer.id, date });
    }
  }
  const requests: TidyRequest[] = Array.from({ length: 200 }, (_, index) => ({
    id: `R${index}`,
    deadline: addDays('2027-01-04', between(5, 90)),
    steps: Array.from({ length: between(1, 4) }, () => {
      const team = TEAMS[between(0, TEAMS.length - 1)];
      return random() < 0.2 ? { team, days: between(1, 3), reviewer: `${team}-${between(0, 3)}` } : { team, days: between(1, 3) };
    }),
  }));
  return toDesk({ today: '2027-01-04', reviewers, absences: [...absences.values()], holidays: ['2027-01-18', '2027-02-15'], requests, policy });
}

const rush = toRequest({
  id: 'RUSH',
  deadline: '2027-01-06',
  steps: [
    { team: 'Legal', days: 1, reviewer: 'Legal-0' },
    { team: 'Privacy', days: 1 },
  ],
});

const OFFERS: Offer[] = [
  { id: 'top', placement: { kind: 'top' } },
  { id: 'middle', placement: { kind: 'position', index: 100 } },
  { id: 'bottom', placement: { kind: 'bottom' } },
  { id: 'harmless', placement: { kind: 'no-new-missed-promises' } },
  { id: 'later', placement: { kind: 'defer' } },
];

/** What a screen needs from a comparison: every date and every impact, without the day-by-day plans. */
function forTheScreen(comparison: Comparison) {
  return {
    baseline: comparison.baseline.results.map(({ id, status, finish, promisedDate, late }) => ({ id, status, finish, promisedDate, late })),
    offers: comparison.offers.map((offer) => {
      const copy: Partial<typeof offer> = { ...offer };
      delete copy.plan;
      return copy;
    }),
    firstPlaceWithNoNewMissedPromises: comparison.firstPlaceWithNoNewMissedPromises,
  };
}

describe('a 200-request desk', () => {
  it.each<[string, Partial<Policy>]>([
    ['the owner keeps the step', { stickyOwner: true }],
    ['any reviewer may carry on', { stickyOwner: false }],
  ])('%s: five offers, including the harmless-place scan, in under 5 seconds', (label, policy) => {
    const desk = bigDesk(policy);
    expect(desk.requests).toHaveLength(200);
    // How much slower the machine is right now: the limits are for the quiet laptop.
    const factor = slowdown();
    const cpu = process.cpuUsage();
    const comparison = compareOffers(desk, rush, OFFERS);
    const seconds = cpuSecondsSince(cpu);
    const screenBytes = JSON.stringify(forTheScreen(comparison)).length;
    console.log(
      `${label}: compared in ${seconds.toFixed(2)} s of CPU; harmless place ${comparison.firstPlaceWithNoNewMissedPromises}; ` +
        `dates and impacts for the screen ${(screenBytes / 1024).toFixed(0)} KB`,
    );
    expect(comparison.offers.map((offer) => offer.outcome)).toEqual(['placed', 'placed', 'placed', 'placed', 'deferred']);
    expect(seconds).toBeLessThan(5 * headroom(factor));
    expect(screenBytes).toBeLessThan(1024 * 1024);
  }, 30_000);
});

describe('a 200-request desk with steps not yet sized (review L2-1)', () => {
  it.each<[string, number, Partial<Policy>]>([
    ['10% unsized, the owner keeps the step', 0.1, { stickyOwner: true }],
    ['30% unsized, the owner keeps the step', 0.3, { stickyOwner: true }],
    ['10% unsized, any reviewer may carry on', 0.1, { stickyOwner: false }],
    ['30% unsized, any reviewer may carry on', 0.3, { stickyOwner: false }],
  ])('%s: one plan in under half a second, five offers in under 5 seconds', (label, share, policy) => {
    const desk = withUnsized(bigDesk(policy), share);
    // How much slower the machine is right now: the limits are for the quiet laptop.
    const factor = slowdown();
    let cpu = process.cpuUsage();
    const plan = schedule(desk);
    const planSeconds = cpuSecondsSince(cpu);
    cpu = process.cpuUsage();
    const comparison = compareOffers(desk, rush, OFFERS);
    const compareSeconds = cpuSecondsSince(cpu);
    const uncertain = plan.results.filter((result) => result.status === 'uncertain').length;
    const none = plan.results.filter((result) => result.status === 'none').length;
    console.log(
      `${label}: ${none} requests without a date, ${uncertain} uncertain; one plan ${planSeconds.toFixed(2)} s of CPU, ` +
        `five offers ${compareSeconds.toFixed(2)} s`,
    );
    expect(none).toBeGreaterThan(0);
    expect(comparison.offers).toHaveLength(5);
    expect(planSeconds).toBeLessThan(0.5 * headroom(factor));
    expect(compareSeconds).toBeLessThan(5 * headroom(factor));
  }, 600_000);
});

/**
 * One team of 128 reviewers who may all do every step (Codex re-check, item 11): every step
 * shares every reviewer with every other one, so a step's competitors were walked once per
 * shared reviewer, 128 times over. Compare took 31 s, over the 25-second limit.
 */
function oneBigTeamDesk(policy: Partial<Policy>): DeskInput {
  const random = seeded(13);
  const between = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
  const reviewers = Array.from({ length: 128 }, (_, index) => ({ id: `Legal-${index}`, team: 'Legal' }));
  const requests: TidyRequest[] = Array.from({ length: 200 }, (_, index) => ({
    id: `R${index}`,
    deadline: addDays('2027-01-04', between(5, 90)),
    steps: [0, 1, 2, 3].map(() => ({ team: 'Legal', days: between(1, 3) })),
  }));
  return toDesk({ today: '2027-01-04', reviewers, absences: [], holidays: [], requests, policy });
}

const legalRush = toRequest({
  id: 'RUSH',
  deadline: '2027-01-06',
  steps: [
    { team: 'Legal', days: 1 },
    { team: 'Legal', days: 1 },
  ],
});

describe('a 200-request desk, 4 steps each, 30% unsized, one team of 128 reviewers (Codex re-check, item 11)', () => {
  it.each<[string, Partial<Policy>]>([
    ['the owner keeps the step', { stickyOwner: true }],
    ['any reviewer may carry on', { stickyOwner: false }],
  ])('%s: one plan in under half a second, five offers in under 5 seconds', (label, policy) => {
    const desk = withUnsized(oneBigTeamDesk(policy), 0.3);
    // How much slower the machine is right now: the limits are for the quiet laptop.
    const factor = slowdown();
    let cpu = process.cpuUsage();
    const plan = schedule(desk);
    const planSeconds = cpuSecondsSince(cpu);
    cpu = process.cpuUsage();
    const comparison = compareOffers(desk, legalRush, OFFERS);
    const compareSeconds = cpuSecondsSince(cpu);
    const uncertain = plan.results.filter((result) => result.status === 'uncertain').length;
    console.log(`${label}: ${uncertain} uncertain; one plan ${planSeconds.toFixed(2)} s of CPU, five offers ${compareSeconds.toFixed(2)} s`);
    expect(uncertain).toBeGreaterThan(0);
    expect(comparison.offers).toHaveLength(5);
    expect(planSeconds).toBeLessThan(0.5 * headroom(factor));
    expect(compareSeconds).toBeLessThan(5 * headroom(factor));
  }, 600_000);
});

describe('the deepest harmless-place scan on a 200-request desk with 10% of steps unsized', () => {
  it('a long rush that harms someone at most places: the scan still finishes in under 5 seconds', () => {
    const desk = withUnsized(bigDesk({ stickyOwner: true }), 0.1);
    const longRush = toRequest({
      id: 'LONG-RUSH',
      deadline: '2027-01-05',
      steps: [
        { team: 'Legal', days: 20 },
        { team: 'Privacy', days: 5 },
      ],
    });
    // How much slower the machine is right now: the limits are for the quiet laptop.
    const factor = slowdown();
    const cpu = process.cpuUsage();
    const comparison = compareOffers(desk, longRush, [{ id: 'harmless', placement: { kind: 'no-new-missed-promises' } }]);
    const seconds = cpuSecondsSince(cpu);
    console.log(`deep scan: harmless place ${comparison.firstPlaceWithNoNewMissedPromises} of 201 tried in ${seconds.toFixed(2)} s of CPU`);
    expect(comparison.firstPlaceWithNoNewMissedPromises ?? 201).toBeGreaterThan(100);
    expect(seconds).toBeLessThan(5 * headroom(factor));
  }, 120_000);
});

describe('the fairest place on a 200-request desk (wave 2, F)', () => {
  const WITH_FAIREST: Offer[] = [
    { id: 'top', placement: { kind: 'top' } },
    { id: 'harmless', placement: { kind: 'no-new-missed-promises' } },
    { id: 'fairest', placement: { kind: 'fairest' } },
    { id: 'later', placement: { kind: 'defer' } },
  ];
  it.each<[string, Partial<Policy>, number]>([
    ['the owner keeps the step', { stickyOwner: true }, 0],
    ['any reviewer may carry on', { stickyOwner: false }, 0],
    ['the owner keeps the step, 10% unsized', { stickyOwner: true }, 0.1],
  ])('%s: all 201 places tried and ranked, next to the usual offers, in under 5 seconds', (label, policy, unsized) => {
    const desk = unsized > 0 ? withUnsized(bigDesk(policy), unsized) : bigDesk(policy);
    // How much slower the machine is right now: the limits are for the quiet laptop.
    const factor = slowdown();
    const cpu = process.cpuUsage();
    const comparison = compareOffers(desk, rush, WITH_FAIREST);
    const seconds = cpuSecondsSince(cpu);
    const fairest = comparison.offers[2];
    console.log(
      `${label}: fairest place ${(fairest.position ?? -1) + 1} (${fairest.fairest?.missedPromises} promises missed, ` +
        `${fairest.fairest?.overdueDays} days overdue) of ${fairest.fairest?.scores.length} in ${seconds.toFixed(2)} s of CPU`,
    );
    expect(fairest.outcome).toBe('placed');
    expect(fairest.fairest?.scores).toHaveLength(201);
    expect(seconds).toBeLessThan(5 * headroom(factor));
  }, 120_000);

  it('a long rush on a desk with 10% unsized: every place still ranked in under 5 seconds', () => {
    const desk = withUnsized(bigDesk({ stickyOwner: true }), 0.1);
    const longRush = toRequest({
      id: 'LONG-RUSH',
      deadline: '2027-01-05',
      steps: [
        { team: 'Legal', days: 20 },
        { team: 'Privacy', days: 5 },
      ],
    });
    // How much slower the machine is right now: the limits are for the quiet laptop.
    const factor = slowdown();
    const cpu = process.cpuUsage();
    const [fairest] = compareOffers(desk, longRush, [{ id: 'fairest', placement: { kind: 'fairest' } }]).offers;
    const seconds = cpuSecondsSince(cpu);
    console.log(`long rush: fairest place ${(fairest.position ?? -1) + 1} of 201 in ${seconds.toFixed(2)} s of CPU`);
    expect(fairest.fairest?.scores).toHaveLength(201);
    expect(seconds).toBeLessThan(5 * headroom(factor));
  }, 120_000);
});

describe("the fairest place on Codex's worst desk (review of F, MUST 2)", () => {
  it('199 queued, one team of 128, 260-day steps, any reviewer may carry on: ranked within the time budget, saying how many places it checked', () => {
    const reviewers = Array.from({ length: 128 }, (_, index) => ({ id: `R${index}`, team: 'Legal' }));
    const requests: TidyRequest[] = Array.from({ length: 199 }, (_, index) => ({
      id: `W${index}`,
      deadline: addDays('2027-01-04', 200 + (index % 90)),
      steps: [{ team: 'Legal', days: 260 }],
    }));
    const desk = toDesk({ today: '2027-01-04', reviewers, absences: [], holidays: [], requests, policy: { stickyOwner: false } });
    const longRush = toRequest({ id: 'LONG', deadline: '2027-06-01', steps: [{ team: 'Legal', days: 260 }] });
    // How much slower the machine is right now: the part after the scan's budget slows down with it.
    const factor = slowdown();
    const cpu = process.cpuUsage();
    const started = Date.now();
    const [fairest] = compareOffers(desk, longRush, [{ id: 'fairest', placement: { kind: 'fairest' } }], { clock: () => Date.now() }).offers;
    const elapsed = Date.now() - started;
    console.log(
      `worst desk: fairest place ${(fairest.position ?? -1) + 1}, checked ${fairest.fairest?.checked} of ${fairest.fairest?.total} ` +
        `in ${(elapsed / 1000).toFixed(2)} s (${cpuSecondsSince(cpu).toFixed(2)} s of CPU)`,
    );
    expect(fairest.outcome).toBe('placed');
    expect(fairest.fairest?.total).toBe(200);
    expect(fairest.fairest?.checked).toBeGreaterThan(0);
    // The scan stops at its budget whatever the machine; the winner's full plan, one last place and
    // freezing the answer come on top, and they slow down with the machine too (a busy laptop took
    // 10 s in all, 6 of them the scan; a busier one 13.4 s). So the budget, plus as long again scaled by
    // the machine's slowdown with room for noise: 15 s on the quiet laptop. Unbounded, it took about 25 s there.
    expect(elapsed).toBeLessThan(FAIREST_SCAN_BUDGET_MS * (1 + headroom(factor)));
  }, 120_000);
});
