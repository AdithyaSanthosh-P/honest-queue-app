/**
 * How much slower this machine is right now than the laptop the timing tests' limits were set on.
 *
 * A timing test's limit catches a real slowdown in the code (a quadratic loop turning cubic, a scan
 * losing its budget), but a fixed limit also fails when the laptop is busy with other work (Chrome,
 * another lane's tests). So the limit is scaled by this factor, measured just before the timed run,
 * in the same process and under the same load: a fixed piece of pure work, timed in CPU, against
 * its time on the quiet laptop. A real slowdown in the code still fails, unless the machine got as
 * much slower at the same moment.
 */

/** CPU milliseconds the fixed work took on the quiet laptop (best of nine runs, 14 Dec 2026). */
export const QUIET_WORK_MS = 70;

/** A fixed piece of pure work: a sort and a loop of arithmetic, nothing to wait on. */
function fixedWork(): number {
  const values: number[] = [];
  for (let index = 0; index < 60_000; index += 1) values.push((index * 7919) % 100_003);
  values.sort((a, b) => a - b);
  let total = 0;
  for (let index = 0; index < 600_000; index += 1) total = (total * 31 + values[index % values.length]) % 1_000_003;
  return total;
}

/** CPU milliseconds the fixed work takes now, the best of three runs (noise only ever adds time). */
export function workMsNow(): number {
  let best = Infinity;
  for (let run = 0; run < 3; run += 1) {
    const since = process.cpuUsage();
    fixedWork();
    const used = process.cpuUsage(since);
    best = Math.min(best, (used.user + used.system) / 1000);
  }
  return best;
}

/** 1 on the quiet laptop or faster; 1.6 when the machine is 60% slower right now. */
export function slowdown(): number {
  return Math.max(1, workMsNow() / QUIET_WORK_MS);
}

/** Room for timing noise on top of the measured slowdown: a short measurement can miss a burst of load. */
export const NOISE = 1.5;

/**
 * What to multiply a quiet-laptop limit by, called just after the timed run with the slowdown measured
 * just before it: the larger of the two, so load that started during the run counts, times NOISE.
 * The limits stay far below what the slow code took (a lost scan budget 25 s, the cubic parser 295 s).
 */
export function headroom(before: number): number {
  return NOISE * Math.max(before, slowdown());
}
