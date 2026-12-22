import { describe, expect, it } from 'vitest';
import { loadSet, SET_NAMES, type SetName } from '../../eval/lib/load';
import { scoreSet } from '../../eval/lib/run';

/** Rows in each answer key. The scheduler must match every one. */
const EXPECTED_ROWS: Record<SetName, number> = { 'set-a': 75, 'set-b': 99, 'set-c': 75 };

describe('keyed test sets', () => {
  it.each(SET_NAMES)('%s: every finish date and late flag matches the key', (name) => {
    const set = loadSet(name);
    const score = scoreSet(set);
    console.log(`${name}: ${score.exact}/${score.rows} exact`);

    expect(score.mismatches).toEqual([]);
    expect(score.rows).toBe(EXPECTED_ROWS[name]);
    expect(score.exact).toBe(EXPECTED_ROWS[name]);
    for (const [option, lists] of Object.entries(score.newlyLate)) {
      expect(lists.answer, `newly late under option ${option}`).toEqual(lists.key);
    }
  });

  it('the rules matter: each set scored under the other rules gets rows wrong', () => {
    const setA = loadSet('set-a');
    const setB = loadSet('set-b');
    const underOtherRules = [
      scoreSet({ ...setA, baseline: { ...setA.baseline, policy: setB.baseline.policy } }),
      scoreSet({ ...setB, baseline: { ...setB.baseline, policy: setA.baseline.policy } }),
    ];
    for (const score of underOtherRules) {
      expect(score.exact).toBeLessThan(score.rows);
    }
  });

  it('249 rows across the three sets', () => {
    const scores = SET_NAMES.map((name) => scoreSet(loadSet(name)));
    const rows = scores.reduce((sum, score) => sum + score.rows, 0);
    const exact = scores.reduce((sum, score) => sum + score.exact, 0);
    console.log(`all sets: ${exact}/${rows} exact`);
    expect(rows).toBe(249);
    expect(exact).toBe(249);
  });
});
