/**
 * Puts mirror jobs on the Forge queue. Jobs for one desk run one at a time: the queue's
 * `concurrency` with one key per desk and a limit of 1 (async events API, "Controlling processing
 * concurrency": https://developer.atlassian.com/platform/forge/runtime-reference/async-events-api/).
 * A request belongs to one desk, so two writes to the same request never overlap (T-005 rule 4).
 */
import type { Enqueue, MirrorDeps } from './mirror';

/** The queue key in `manifest.yml` (`consumer` → `queue`). */
export const MIRROR_QUEUE_KEY = 'hq-mirror';

/** The concurrency key for one desk's mirror jobs. */
export const mirrorConcurrencyKey = (deskId: string): string => `hq-mirror-${deskId}`;

export function forgeEnqueue(): Enqueue {
  return async (job) => {
    const { Queue } = await import('@forge/events');
    await new Queue({ key: MIRROR_QUEUE_KEY }).push({ body: job, concurrency: { key: mirrorConcurrencyKey(job.deskId), limit: 1 } });
  };
}

/**
 * The mirror's dependencies on the real store and Jira, for the queue consumer
 * (`deliverMirror(deps, event.body)`; deliver again later while `pending > 0`) and the daily trigger
 * (`recoverMirrors(deps)`). Wired by L1 in `src/handlers/`.
 */
export async function liveMirrorDeps(): Promise<MirrorDeps> {
  const [{ forgeTransport, jiraClient }, { forgeRunner }, { sqlTables }] = await Promise.all([
    import('../../jira/client'),
    import('../../store/sql'),
    import('../../store/tables'),
  ]);
  return { tables: sqlTables(await forgeRunner()), jira: jiraClient(await forgeTransport()), now: () => new Date().toISOString(), enqueue: forgeEnqueue() };
}
