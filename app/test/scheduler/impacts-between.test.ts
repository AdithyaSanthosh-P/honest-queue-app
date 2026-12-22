/**
 * `impactsBetween` (review L1-2): what a queue change without a rush request moves, measured
 * as offers are. Checked against the stand-in's toy scheduler on the sample desk.
 */
import { describe, expect, it } from 'vitest';
import { loadDemoDesk } from '../../eval/lib/demo-desk';
import { impactsBetween as toyImpactsBetween } from '../../shared/fakes/toy-scheduler';
import type { DeskInput } from '../../shared/scheduler';
import { impactsBetween } from '../../src/scheduler';

const { baseline, rush } = loadDemoDesk();

const withOrder = (desk: DeskInput, ids: string[]): DeskInput => ({
  ...desk,
  requests: ids.map((id) => desk.requests.find((request) => request.id === id) ?? rush),
});

describe('impactsBetween', () => {
  it('nothing moves when nothing changes', () => {
    expect(impactsBetween(baseline, baseline)).toEqual({ impacts: [], newlyLate: [] });
  });

  it('matches the stand-in for every move of one request to the end of the queue', () => {
    const ids = baseline.requests.map((request) => request.id);
    for (const id of ids) {
      const after = withOrder(baseline, [...ids.filter((other) => other !== id), id]);
      const real = impactsBetween(baseline, after);
      const toy = toyImpactsBetween(baseline, after);
      expect(real.newlyLate, id).toEqual(toy.newlyLate);
      // Same moves and dates; the real one lists them in the new queue's order.
      const rows = (list: typeof real.impacts) => list.map((impact) => [impact.request, impact.finishBefore, impact.finishAfter].join(' ')).sort();
      expect(rows(real.impacts), id).toEqual(rows(toy.impacts));
    }
  });

  it('placing a request at the bottom: the placed request is not an impact of itself', () => {
    const after: DeskInput = { ...baseline, requests: [...baseline.requests, rush] };
    const result = impactsBetween(baseline, after);
    expect(result.impacts.map((impact) => impact.request)).not.toContain(rush.id);
    expect(result).toEqual({ impacts: toyImpactsBetween(baseline, after).impacts.map((impact) => expect.objectContaining({ request: impact.request })), newlyLate: toyImpactsBetween(baseline, after).newlyLate });
  });

  it('refuses desks that differ by more than one added request', () => {
    expect(() => impactsBetween(baseline, { ...baseline, requests: baseline.requests.slice(1) })).toThrow();
    expect(() =>
      impactsBetween(baseline, { ...baseline, requests: [...baseline.requests, rush, { ...rush, id: 'another' }] }),
    ).toThrow();
  });
});
