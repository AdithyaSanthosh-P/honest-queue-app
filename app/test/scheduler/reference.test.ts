import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { toDesk, type TidyDesk } from '../../eval/lib/tidy';
import type { Policy } from '../../shared/scheduler';
import { schedule } from '../../src/scheduler';

/**
 * Random desks answered by the two Python schedulers the test sets were keyed with
 * (written by `app/eval/reference/make_cases.py`). The port must agree on every request.
 */
interface ReferenceCase {
  desk: TidyDesk;
  /** Finish dates from `validation/honest-queue/kernel/schedule.py` (sets A and C's rules). */
  anyReviewer: Record<string, string>;
  /** Finish dates from `validation/honest-queue/set-b-sealed/simulate.py` (set B's rules). */
  ownerKeeps: Record<string, string>;
  /** The same set B code with reviewers renamed into listed order: the rules the product ships (review L2-8). */
  ownerKeepsListed: Record<string, string>;
}

const { cases } = JSON.parse(
  readFileSync(fileURLToPath(new URL('../../eval/fixtures/reference-cases.json', import.meta.url)), 'utf8'),
) as { cases: ReferenceCase[] };

const RULES: [keyof Omit<ReferenceCase, 'desk'>, Partial<Policy>][] = [
  ['anyReviewer', { stickyOwner: false, reviewerOrder: 'listed' }],
  ['ownerKeeps', { stickyOwner: true, reviewerOrder: 'alphabetical' }],
  ['ownerKeepsListed', { stickyOwner: true, reviewerOrder: 'listed' }],
];

describe('random desks against the reference schedulers', () => {
  it.each(RULES)('%s: every finish date matches', (rules, policy) => {
    let requests = 0;
    const wrong: { desk: number; expected: Record<string, string>; got: Record<string, string | null> }[] = [];
    cases.forEach((referenceCase, index) => {
      const got = Object.fromEntries(
        schedule(toDesk({ ...referenceCase.desk, policy })).results.map((result) => [result.id, result.finish]),
      );
      requests += Object.keys(referenceCase[rules]).length;
      if (JSON.stringify(got) !== JSON.stringify(referenceCase[rules])) {
        wrong.push({ desk: index, expected: referenceCase[rules], got });
      }
    });
    console.log(`${rules}: ${cases.length - wrong.length}/${cases.length} desks match (${requests} requests)`);
    expect(wrong).toEqual([]);
    expect(cases.length).toBeGreaterThanOrEqual(100);
  });

  it('the cases are hard enough that the two sets of rules often disagree', () => {
    const differ = cases.filter((c) => JSON.stringify(c.anyReviewer) !== JSON.stringify(c.ownerKeeps));
    expect(differ.length).toBeGreaterThan(cases.length / 4);
  });
});
