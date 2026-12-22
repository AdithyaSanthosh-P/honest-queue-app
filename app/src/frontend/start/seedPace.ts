/**
 * How Get started paces its seed calls (found on the demo site, 14 Dec). When Jira's search lags, a
 * seed call can come back with nothing new; the screen used to stop after 20 quick calls and ask
 * "Carry on". Now a call that shows progress goes straight on, a call with nothing new waits a
 * little longer each time (1, 2, 4, then 5 seconds), and the screen only asks once nothing has
 * changed for `SEED_STALL_LIMIT_MS`. Pure: the clock is passed in.
 */
import type { SampleDeskState } from '../../../shared';

/**
 * How long nothing may change before the screen stops and asks to carry on. The old limit of 20
 * calls gave a lagging search about 35 seconds; this gives it a minute and a half.
 */
export const SEED_STALL_LIMIT_MS = 90_000;
/** The waits after calls with nothing new, in order; the last one repeats. */
export const SEED_WAITS_MS: readonly number[] = [1_000, 2_000, 4_000, 5_000];
/** A safety stop however the calls go: far more than a lagging site needs. */
export const MAX_SEED_CALLS = 120;

export type SeedPace = { kind: 'go' } | { kind: 'wait'; ms: number } | { kind: 'ask' };

/** What a reply shows: anything new in it counts as progress. */
function progressOf(state: SampleDeskState): string {
  return [state.nextStep ?? 'none', state.createdCount, state.done, ...state.steps.map((step) => `${step.status}:${step.created}`)].join('|');
}

/** Paces one run of "Create sample desk": call `after` with each reply. */
export function seedPacer(now: () => number) {
  let seen: string | null = null;
  let since = now();
  let waits = 0;
  return {
    after(state: SampleDeskState): SeedPace {
      const shown = progressOf(state);
      if (shown !== seen) {
        seen = shown;
        since = now();
        waits = 0;
        return { kind: 'go' };
      }
      if (now() - since >= SEED_STALL_LIMIT_MS) return { kind: 'ask' };
      const ms = SEED_WAITS_MS[Math.min(waits, SEED_WAITS_MS.length - 1)];
      waits += 1;
      return { kind: 'wait', ms };
    },
  };
}

/** The real clock and timer; a test swaps these for its own. */
export const seedTiming = {
  now: (): number => Date.now(),
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};
