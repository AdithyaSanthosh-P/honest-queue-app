import { describe, expect, it } from 'vitest';
import { randomDesk, seeded } from '../../eval/lib/random-desk';
import { toDesk } from '../../eval/lib/tidy';
import type { DeskInput, Policy } from '../../shared/scheduler';
import { prepare, simulate } from '../../src/scheduler/engine';
import { findUncertain } from '../../src/scheduler/uncertainty';
import { findUncertainReference } from './uncertainty-reference';

/**
 * Review L2-1 rewrote the uncertainty marking for speed. `uncertainty-reference.ts` is the
 * version it replaced, kept unchanged; on every desk here the two must give the same answer.
 */

/** A random desk with some steps unsized, some with no team, and some requests with no steps. */
function gappyDesk(seed: number, policy: Partial<Policy>, share: number): DeskInput {
  const desk = toDesk(randomDesk(seed, { policy, maxRequests: 25 }));
  const random = seeded(seed * 7 + 1);
  return {
    ...desk,
    requests: desk.requests.map((request) => {
      if (random() < share / 4) return { ...request, steps: [] };
      return {
        ...request,
        steps: request.steps.map((step) => {
          const roll = random();
          if (roll < share / 2) return { ...step, days: null };
          if (roll < share) return { ...step, team: null, reviewer: null };
          return step;
        }),
      };
    }),
  };
}

describe('the faster uncertainty marking gives the same answer as the one it replaced', () => {
  it.each<[string, Partial<Policy>]>([
    ['the owner keeps the step', { stickyOwner: true }],
    ['any reviewer may carry on', { stickyOwner: false }],
  ])('%s: 600 random desks with 5% to 60% of steps missing something', (_label, policy) => {
    let marked = 0;
    for (let seed = 1; seed <= 600; seed += 1) {
      const share = [0.05, 0.15, 0.3, 0.6][seed % 4];
      const desk = gappyDesk(seed, policy, share);
      const fast = prepare(desk);
      simulate(fast);
      const slow = prepare(desk);
      simulate(slow);
      const got = [...findUncertain(fast).entries()].sort((a, b) => a[0] - b[0]);
      const expected = [...findUncertainReference(slow).entries()].sort((a, b) => a[0] - b[0]);
      expect(got, `seed ${seed}`).toEqual(expected);
      marked += got.length;
    }
    expect(marked).toBeGreaterThan(1000);
  }, 60_000);

  it.each<[string, Partial<Policy>]>([
    ['the owner keeps the step', { stickyOwner: true }],
    ['any reviewer may carry on', { stickyOwner: false }],
  ])('%s: desks with more than 32 incomplete requests (more than one word of bits)', (_label, policy) => {
    for (let seed = 1; seed <= 20; seed += 1) {
      const base = toDesk(randomDesk(seed, { policy, maxRequests: 120 }));
      const random = seeded(seed + 99);
      const desk: DeskInput = {
        ...base,
        requests: base.requests.map((request) => ({
          ...request,
          steps: request.steps.map((step) => (random() < 0.45 ? { ...step, days: null } : step)),
        })),
      };
      const fast = prepare(desk);
      simulate(fast);
      const slow = prepare(desk);
      simulate(slow);
      const incomplete = fast.states.filter((state) => state.gap !== null).length;
      const got = [...findUncertain(fast).entries()].sort((a, b) => a[0] - b[0]);
      const expected = [...findUncertainReference(slow).entries()].sort((a, b) => a[0] - b[0]);
      expect(got, `seed ${seed}, ${incomplete} incomplete`).toEqual(expected);
      if (seed === 1) expect(incomplete).toBeGreaterThan(32);
    }
  }, 120_000);
});
