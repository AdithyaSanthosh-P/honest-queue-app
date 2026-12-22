/**
 * How Get started paces its seed calls (found on the demo site, 14 Dec): when Jira's search lags,
 * a seed call comes back with nothing new, and after 20 quick calls the screen stopped and asked
 * "Carry on". Now a call that shows progress goes straight on; a call with nothing new waits a
 * little longer each time (1, 2, 4, then 5 seconds) and the screen only asks once nothing has
 * changed for a minute and a half. Verify: `npm test -- seed-pace`.
 */
import { describe, expect, it } from 'vitest';
import type { SampleDeskState } from '../../../../shared';
import { SEED_STALL_LIMIT_MS, seedPacer } from '../seedPace';

const state = (over: Partial<SampleDeskState> = {}): SampleDeskState => ({
  runId: 'run-1',
  preset: 'legal',
  steps: [
    { name: 'space', status: 'done', created: 1, problem: null },
    { name: 'team', status: 'done', created: 6, problem: null },
    { name: 'calendar', status: 'done', created: 3, problem: null },
    { name: 'requests', status: 'done', created: 18, problem: null },
    { name: 'steps', status: 'todo', created: 0, problem: null },
    { name: 'rush', status: 'todo', created: 0, problem: null },
    { name: 'desk', status: 'todo', created: 0, problem: null },
  ],
  nextStep: 'steps',
  done: false,
  createdCount: 28,
  projectId: '10001',
  projectKey: 'HQSA',
  deskId: 'desk-1' as SampleDeskState['deskId'],
  ...over,
});

/** A clock the test moves by hand. */
function clock(start = 0) {
  let now = start;
  return { now: () => now, pass: (ms: number) => (now += ms) };
}

describe('pacing the seed calls', () => {
  it('a call that shows progress goes straight on', () => {
    const time = clock();
    const pace = seedPacer(time.now);
    expect(pace.after(state())).toEqual({ kind: 'go' });
    time.pass(2_000);
    expect(pace.after(state({ createdCount: 29 }))).toEqual({ kind: 'go' });
    const stepDone = state().steps.map((step) => (step.name === 'steps' ? { ...step, status: 'done' as const } : step));
    expect(pace.after(state({ steps: stepDone, nextStep: 'rush', createdCount: 29 }))).toEqual({ kind: 'go' });
  });

  it('a call with nothing new waits 1, 2, 4, then at most 5 seconds before the next', () => {
    const time = clock();
    const pace = seedPacer(time.now);
    pace.after(state());
    const waits: number[] = [];
    for (let call = 0; call < 6; call += 1) {
      time.pass(3_500); // the server itself waits 3 s for the search on such a call
      const next = pace.after(state());
      expect(next.kind).toBe('wait');
      if (next.kind === 'wait') {
        waits.push(next.ms);
        time.pass(next.ms);
      }
    }
    expect(waits).toEqual([1_000, 2_000, 4_000, 5_000, 5_000, 5_000]);
  });

  it('asks to carry on only after a minute and a half with nothing new (the old 20 calls gave about 35 s)', () => {
    expect(SEED_STALL_LIMIT_MS).toBeGreaterThanOrEqual(90_000);
    const time = clock();
    const pace = seedPacer(time.now);
    pace.after(state());
    let calls = 1;
    let next = pace.after(state());
    while (next.kind !== 'ask') {
      time.pass(3_500 + (next.kind === 'wait' ? next.ms : 0));
      calls += 1;
      next = pace.after(state());
      expect(calls).toBeLessThan(100);
    }
    expect(time.now()).toBeGreaterThanOrEqual(SEED_STALL_LIMIT_MS);
    expect(time.now()).toBeLessThan(SEED_STALL_LIMIT_MS + 15_000);
  });

  it('progress after a pause starts the minute and the waits over again', () => {
    const time = clock();
    const pace = seedPacer(time.now);
    pace.after(state());
    time.pass(80_000);
    expect(pace.after(state()).kind).toBe('wait');
    time.pass(5_000);
    expect(pace.after(state({ createdCount: 29 }))).toEqual({ kind: 'go' });
    time.pass(80_000);
    expect(pace.after(state({ createdCount: 29 }))).toEqual({ kind: 'wait', ms: 1_000 });
  });

  it('the server moving on to the next step counts as progress, even with nothing new created', () => {
    const time = clock();
    const pace = seedPacer(time.now);
    pace.after(state());
    time.pass(15_000);
    expect(pace.after(state({ nextStep: 'rush' }))).toEqual({ kind: 'go' });
  });
});
