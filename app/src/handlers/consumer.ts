/**
 * The mirror queue's consumer (plan T-501, T-206): after a decision is saved, it writes the
 * record onto each affected Jira request (one issue property and one internal note), off the
 * accept path so a slow or failed write never blocks or undoes an approval.
 *
 * - Jobs for one desk run one at a time (the queue's concurrency key per desk, limit 1).
 * - While some writes are still owed (Jira busy, a request over the per-job cap), the same job
 *   is pushed again with a growing delay under the same key. It does not throw: Forge's own
 *   retries would stack on ours (coord's T-206 review). `deliverMirror` stops retrying a
 *   request after `MAX_MIRROR_ATTEMPTS`, so `pending` reaches 0 and the chain ends.
 * - Only a failure to reach storage throws, so Forge retries the job later.
 * - The daily run (`recoverMirrors`) puts back any job that never arrived.
 * - The same queue carries the sample desk's space job (`kind: 'sample-space'`, T-208), which
 *   takes about 23 s and so can't run inside a screen's call.
 */
import type { AsyncEvent } from '@forge/events';
import { deliverMirror, type DeliveryOutcome, type MirrorDeps, type MirrorJobBody } from '../services/decisions/mirror';
import { liveMirrorDeps, MIRROR_QUEUE_KEY, mirrorConcurrencyKey } from '../services/decisions/queue';
import type { SpaceJob } from '../services/sample/service';
import type { MigrateJob } from '../store/migrations';
import type { AlertJob } from '../services/alert/service';

/** The queue key in `manifest.yml` (`consumer` → `queue`). */
export const MIRROR_QUEUE = MIRROR_QUEUE_KEY;

/** The job as it travels: the decision, plus how many times this consumer pushed it again. */
export interface MirrorJob extends MirrorJobBody {
  requeues?: number;
}

/** Forge's longest delay is 15 minutes (async events API, "Push API"). */
export const MAX_DELAY_SECONDS = 900;
/** A guard on top of the per-request attempt limit: after this many re-pushes the daily run takes over. */
export const MAX_REQUEUES = 8;

/** 60 s, 120 s, 240 s, ... up to 15 minutes. */
export const delayFor = (requeues: number): number => Math.min(MAX_DELAY_SECONDS, 60 * 2 ** requeues);

/** Puts the same job back on the queue later, under the same desk's lock. */
export type Requeue = (job: MirrorJob, delayInSeconds: number) => Promise<void>;

export interface ConsumerWiring {
  deps: () => Promise<Pick<MirrorDeps, 'tables' | 'jira' | 'now'>>;
  requeue: Requeue;
  /** Makes the sample desk's space (T-208). */
  space: (job: SpaceJob) => Promise<void>;
  /** Runs the storage setup (queued by the first read on a new site). */
  migrate: (job: MigrateJob) => Promise<void>;
  /** Posts the proactive rush alert (wave 2, A). */
  alert: (job: AlertJob) => Promise<void>;
}

/** Re-pushes of an unfinished storage setup before the daily run takes over. */
export const MAX_MIGRATE_REQUEUES = 20;

const forgeRequeue: Requeue = async (job, delayInSeconds) => {
  const { Queue } = await import('@forge/events');
  await new Queue({ key: MIRROR_QUEUE_KEY }).push({
    body: job,
    delayInSeconds,
    concurrency: { key: mirrorConcurrencyKey(job.deskId), limit: 1 },
  });
};

const liveSpace = async (job: SpaceJob): Promise<void> => {
  const { buildSampleSpace, liveSpaceDeps } = await import('../services/sample/service');
  await buildSampleSpace(await liveSpaceDeps(), job);
};

/**
 * Runs the migration chain under its lock. Unfinished (another run holds the lock, or the 25-a-minute
 * DDL limit cut it short): pushed again a minute later, so the setup finishes without anyone waiting.
 */
export async function runMigrateJob(
  job: MigrateJob,
  migrate: () => Promise<{ ready: boolean; progressed: boolean }>,
  requeue: (job: MigrateJob, delay: number) => Promise<void>,
): Promise<void> {
  const result = await migrate();
  if (result.ready) return;
  // Only a run that moved the setup forward pushes itself again. One that moved nothing (another run
  // holds the lock, the minute's DDL limit is spent, or a migration fails every time) stops here, so
  // jobs from screens polling never become chains of their own (review of 2099be9). The next request
  // and the daily run start it again.
  if (!result.progressed) {
    console.warn('[consumer] storage setup made no progress this time; the next request or the daily run will try again');
    return;
  }
  const requeues = job.requeues ?? 0;
  if (requeues >= MAX_MIGRATE_REQUEUES) {
    console.warn('[consumer] storage setup still unfinished after the last re-push; the daily run will carry on');
    return;
  }
  try {
    await requeue({ kind: 'migrate', requeues: requeues + 1 }, 60);
  } catch (error) {
    console.warn('[consumer] could not push the storage setup again:', error instanceof Error ? error.name : typeof error);
  }
}

const liveMigrate = async (job: MigrateJob): Promise<void> => {
  const [{ migrate, LIVE_TRIGGERS }, { queueMigrations }] = await Promise.all([import('./triggers'), import('../store/migrations')]);
  await runMigrateJob(job, () => migrate(LIVE_TRIGGERS, 'queued'), (next, delay) => queueMigrations(next, delay));
};

const liveAlert = async (job: AlertJob): Promise<void> => {
  const { liveAlertDeps, runAlert } = await import('../services/alert/service');
  console.log('[consumer] rush alert:', await runAlert(await liveAlertDeps(), job));
};

const isAlertJob = (body: unknown): body is AlertJob =>
  typeof body === 'object' &&
  body !== null &&
  (body as AlertJob).kind === 'rush-alert' &&
  typeof (body as AlertJob).deskId === 'string' &&
  (body as AlertJob).deskId !== '' &&
  typeof (body as AlertJob).issueId === 'string' &&
  /^\d+$/.test((body as AlertJob).issueId) &&
  Array.isArray((body as AlertJob).changed);

export const LIVE_CONSUMER: ConsumerWiring = { deps: liveMirrorDeps, requeue: forgeRequeue, space: liveSpace, migrate: liveMigrate, alert: liveAlert };

const isSpaceJob = (body: unknown): body is SpaceJob =>
  typeof body === 'object' &&
  body !== null &&
  (body as SpaceJob).kind === 'sample-space' &&
  typeof (body as SpaceJob).runId === 'string' &&
  (body as SpaceJob).runId !== '' &&
  typeof (body as SpaceJob).leadAccountId === 'string' &&
  (body as SpaceJob).leadAccountId !== '';

const isJob = (body: unknown): body is MirrorJob =>
  typeof body === 'object' &&
  body !== null &&
  typeof (body as MirrorJob).deskId === 'string' &&
  (body as MirrorJob).deskId !== '' &&
  Number.isInteger((body as MirrorJob).revision);

/** Handles one job. Exported for tests. */
export async function consume(wiring: ConsumerWiring, event: { jobId?: string; body?: unknown }): Promise<DeliveryOutcome | null> {
  if (typeof event.body === 'object' && event.body !== null && (event.body as MigrateJob).kind === 'migrate') {
    await wiring.migrate(event.body as MigrateJob);
    return null;
  }
  if (isAlertJob(event.body)) {
    // A throw (Jira or storage unreachable) goes to Forge's retry; the note's marker stops a double post.
    await wiring.alert(event.body);
    return null;
  }
  if (isSpaceJob(event.body)) {
    // A throw (storage unreachable) goes to Forge's retry; a refusal from Jira is recorded for the screen.
    await wiring.space(event.body);
    return null;
  }
  if (!isJob(event.body)) {
    // Nothing to retry: a malformed job would fail the same way every time.
    console.error('[consumer] mirror job dropped: not a { deskId, revision } job');
    return null;
  }
  const job = event.body;
  const requeues = job.requeues ?? 0;
  // A throw here (storage unreachable, a table missing) goes to Forge's retry.
  const outcome = await deliverMirror(await wiring.deps(), { deskId: job.deskId, revision: job.revision });
  console.log(`[consumer] mirror revision ${job.revision}: done ${outcome.done}, failed ${outcome.failed}, pending ${outcome.pending}`);
  if (outcome.pending === 0) return outcome;
  if (requeues >= MAX_REQUEUES) {
    console.warn('[consumer] mirror writes still owed after the last re-push; the daily run will queue them again');
    return outcome;
  }
  try {
    await wiring.requeue({ deskId: job.deskId, revision: job.revision, requeues: requeues + 1 }, delayFor(requeues));
  } catch (error) {
    // Not thrown: the writes done so far stand, and the daily run finds what is owed.
    console.warn('[consumer] could not push the mirror job again; the daily run will:', error instanceof Error ? error.name : typeof error);
  }
  return outcome;
}

export async function mirrorConsumer(event: AsyncEvent<MirrorJob>): Promise<void> {
  await consume(LIVE_CONSUMER, event);
}
