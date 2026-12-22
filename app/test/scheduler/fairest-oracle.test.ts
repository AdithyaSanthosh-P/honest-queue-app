import { describe, expect, it } from 'vitest';
import { randomDesk, seeded, widenDesk } from '../../eval/lib/random-desk';
import { toDesk, toRequest } from '../../eval/lib/tidy';
import { fromDayNumber, toDayNumber } from '../../shared/dates';
import type { DeskInput, Policy, QueuedRequest } from '../../shared/scheduler';
import { compareOffers, insertRequest, schedule } from '../../src/scheduler';

/**
 * An oracle for the fairest place that does not trust the scheduler's own idea of which dates are
 * "uncertain" (Codex's review of F, MUST 1). A desk with unsized steps is completed: every unsized
 * step is given a real size, several times over, and each completed desk is planned in full, where
 * no date is uncertain. Whatever the ranking called SURE must hold in every completion:
 *  - at every place, at least as many requests are late as the ranking counted as sure misses;
 *  - at the fairest place, each sure miss is late, and each request it called sure to be on time is on time.
 */

const RULES: [string, Partial<Policy>][] = [
  ['any reviewer may carry on', { stickyOwner: false, reviewerOrder: 'listed' }],
  ['the owner keeps the step', { stickyOwner: true, reviewerOrder: 'listed' }],
];
const SEEDS = Array.from({ length: 150 }, (_, index) => 9000 + index);
const COMPLETIONS = 4;
const SIZES = [1, 2, 3, 5];

/** The same desk with every unsized step given a size drawn from `SIZES`. */
function completed(desk: DeskInput, rush: QueuedRequest, random: () => number): { desk: DeskInput; rush: QueuedRequest } {
  const size = <T extends { days: number | null }>(step: T): T => (step.days === null ? { ...step, days: SIZES[Math.floor(random() * SIZES.length)] } : step);
  return {
    desk: { ...desk, requests: desk.requests.map((request) => ({ ...request, steps: request.steps.map(size) })) },
    rush: { ...rush, steps: rush.steps.map(size) },
  };
}

function lateIds(desk: DeskInput, rush: QueuedRequest, position: number): Set<string> {
  const plan = schedule({ ...desk, requests: insertRequest(desk.requests, rush, { index: position }) });
  return new Set(plan.results.filter((result) => result.late === true).map((result) => result.id));
}

function onTimeIds(desk: DeskInput, rush: QueuedRequest, position: number): Set<string> {
  const plan = schedule({ ...desk, requests: insertRequest(desk.requests, rush, { index: position }) });
  return new Set(plan.results.filter((result) => result.late === false).map((result) => result.id));
}

function cases(policy: Partial<Policy>) {
  return SEEDS.map((seed) => {
    const desk = widenDesk(toDesk(randomDesk(seed, { policy })), seed, { unsized: 0.2 });
    const team = desk.reviewers[0].team;
    const rush = toRequest({ id: 'RUSH', deadline: fromDayNumber(toDayNumber(desk.today) + 4), steps: [{ team, days: 2 }] });
    return { seed, desk, rush };
  });
}

describe('oracle: what the fairest-place ranking calls sure holds whatever size the unsized steps turn out to be', () => {
  it.each(RULES)('%s: at every place, every completion has at least the sure misses counted', (_label, policy) => {
    let withUnsized = 0;
    for (const { seed, desk, rush } of cases(policy)) {
      if (desk.requests.some((request) => request.steps.some((step) => step.days === null))) withUnsized += 1;
      const ranking = compareOffers(desk, rush, [{ id: 'fairest', placement: { kind: 'fairest' } }]).offers[0].fairest;
      if (ranking === undefined) throw new Error(`seed ${seed}: no ranking`);
      const random = seeded(seed);
      for (let completion = 0; completion < COMPLETIONS; completion += 1) {
        const full = completed(desk, rush, random);
        for (const score of ranking.scores) {
          const late = lateIds(full.desk, full.rush, score.position).size;
          expect(late, `seed ${seed}, completion ${completion}, place ${score.position}: ${score.missedPromises} sure misses counted`).toBeGreaterThanOrEqual(score.missedPromises);
        }
      }
    }
    expect(withUnsized).toBeGreaterThan(100);
  }, 120_000);

  it.each(RULES)('%s: at the fairest place, sure misses are late and sure keeps are on time in every completion', (_label, policy) => {
    let sureKeeps = 0;
    let sureMisses = 0;
    for (const { seed, desk, rush } of cases(policy)) {
      const ranking = compareOffers(desk, rush, [{ id: 'fairest', placement: { kind: 'fairest' } }]).offers[0].fairest;
      if (ranking === undefined) throw new Error(`seed ${seed}: no ranking`);
      // Promised requests at the winner that are neither a sure miss, nor uncertain, nor without a date: sure keeps.
      const all = [...desk.requests, rush].filter((request) => request.promisedDate !== null).map((request) => request.id);
      const notSure = new Set([...ranking.missed, ...ranking.uncertain, ...ranking.unknown]);
      const keeps = all.filter((id) => !notSure.has(id));
      const random = seeded(seed + 1);
      for (let completion = 0; completion < COMPLETIONS; completion += 1) {
        const full = completed(desk, rush, random);
        const late = lateIds(full.desk, full.rush, ranking.position);
        const onTime = onTimeIds(full.desk, full.rush, ranking.position);
        for (const id of ranking.missed) expect(late.has(id), `seed ${seed}, completion ${completion}: ${id} was a sure miss`).toBe(true);
        for (const id of keeps) expect(onTime.has(id), `seed ${seed}, completion ${completion}: ${id} was sure to be on time`).toBe(true);
      }
      sureKeeps += keeps.length;
      sureMisses += ranking.missed.length;
    }
    expect(sureKeeps).toBeGreaterThan(100);
    expect(sureMisses).toBeGreaterThan(10);
  }, 120_000);
});
