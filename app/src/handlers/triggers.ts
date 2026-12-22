/**
 * Functions the platform calls without a user: after install, on Jira issue
 * events, and once a day (plan T-501).
 *
 * - installed: run the database migrations, so the first screen finds its tables.
 * - daily: run any migration still missing (an upgrade that added one, or an
 *   install whose run failed), then the services' daily work once they exist.
 * - issue events: hand the issue ID to the services once they exist. Events can
 *   arrive minutes late or twice, so nothing here is trusted for a decision; the
 *   desk reads Jira again before any date is promised.
 *
 * A failed run is logged and left for the next one: the daily run and the lazy
 * check in `withStore` both start the migrations again.
 */
import {
  forgeMigrationRunner,
  migrateOnce,
  readiness,
  sqlMigrationLock,
  type MigrationLock,
  type MigrationRunnerLike,
} from '../store/migrations';

interface IssueEvent {
  eventType?: string;
  issue?: { id?: string };
  /** What changed, on `avi:jira:updated:issue` (Forge events reference, "Issue updated"). */
  changelog?: { items?: unknown };
}

/** What the triggers need. Tests pass their own; the platform gets `LIVE_TRIGGERS`. */
export interface TriggerWiring {
  /** The migration runner and the lock every run takes, so install and a first read can't race (T-201). */
  migrations: () => Promise<{ runner: MigrationRunnerLike; lock: MigrationLock }>;
  /** The services' daily work: the mirror's recovery (T-206). */
  daily?: () => Promise<void>;
  /** The reaction to a changed issue: the proactive rush alert (wave 2, A). Gets the whole event. */
  issueChanged?: (event: IssueEvent) => Promise<void>;
  /** The promise ledger behind the dashboard (wave 2, D): first promises and resolved days. Gets the whole event. */
  promiseLedger?: (event: IssueEvent) => Promise<void>;
}

/** Loaded on first use, so nothing touches the platform at import time. */
async function liveMigrations(): Promise<{ runner: MigrationRunnerLike; lock: MigrationLock }> {
  const [runner, { forgeRunner }, { sql }] = await Promise.all([
    forgeMigrationRunner(),
    import('../store/sql'),
    import('@forge/sql'),
  ]);
  return { runner, lock: sqlMigrationLock(await forgeRunner(), (statement) => sql.executeDDL(statement)) };
}

/** The daily safety net for the mirror (T-206): puts back lost jobs and clears old comparisons. */
async function liveDaily(): Promise<void> {
  const [{ recoverMirrors }, { liveMirrorDeps }] = await Promise.all([
    import('../services/decisions/mirror'),
    import('../services/decisions/queue'),
  ]);
  const outcome = await recoverMirrors(await liveMirrorDeps());
  console.log(`[trigger] daily: mirror jobs put back ${outcome.requeued}, comparisons cleared ${outcome.previewsCleared}`);
}

/** A due date or priority change on a desk's request queues the rush alert (wave 2, A). */
async function liveIssueChanged(event: IssueEvent): Promise<void> {
  const { liveAlertDeps, queueAlert } = await import('../services/alert/service');
  if (await queueAlert(await liveAlertDeps(), event)) console.log('[trigger] rush alert queued for', event.issue?.id ?? '');
}

/** A due date change or a resolution on a desk's request is written to the promise ledger (wave 2, D). */
async function livePromiseLedger(event: IssueEvent): Promise<void> {
  const [{ recordPromiseEvent }, { forgeTransport, jiraClient }, { forgeRunner }, { sqlTables }] = await Promise.all([
    import('../services/dashboard/ledger'),
    import('../jira/client'),
    import('../store/sql'),
    import('../store/tables'),
  ]);
  const outcome = await recordPromiseEvent(
    { tables: sqlTables(await forgeRunner()), jira: jiraClient(await forgeTransport()), now: () => new Date().toISOString() },
    event,
  );
  if (outcome === 'recorded') console.log('[trigger] promise ledger updated for', event.issue?.id ?? '');
}

export const LIVE_TRIGGERS: TriggerWiring = { migrations: liveMigrations, daily: liveDaily, issueChanged: liveIssueChanged, promiseLedger: livePromiseLedger };

const kind = (error: unknown): string => (error instanceof Error ? error.name : typeof error);

/** What one migration run did: whether the store is ready, and whether this run moved it forward. */
export interface MigrateResult {
  ready: boolean;
  /** At least one more migration is done than before this run. */
  progressed: boolean;
}

/**
 * Runs every missing migration. Answers whether the store is ready afterwards, and whether this
 * run made progress: a run that moved nothing (another run holds the lock, the minute's DDL limit is
 * spent, or a migration fails every time) is told apart from one cut short half-way (review of 2099be9).
 */
export async function migrate(wiring: TriggerWiring, when: string): Promise<MigrateResult> {
  let runner: MigrationRunnerLike | null = null;
  let before = 0;
  const after = async (): Promise<MigrateResult> => {
    const state = await readiness(runner as MigrationRunnerLike);
    return { ready: state.ready, progressed: state.done.length > before };
  };
  try {
    const { runner: theRunner, lock } = await wiring.migrations();
    runner = theRunner;
    before = (await readiness(runner)).done.length;
    const outcome = await migrateOnce(runner, lock);
    const state = await readiness(runner);
    const ran = outcome.kind === 'ran' ? `ran ${outcome.names.length}` : 'busy (another run holds the lock, or the minute\'s limit was reached)';
    console.log(`[trigger] ${when}: migrations ${ran}, done ${state.done.length}, pending ${state.pending.length}`);
    return { ready: state.ready, progressed: state.done.length > before };
  } catch (error) {
    console.error(`[trigger] ${when}: migrations failed:`, kind(error));
    if (runner === null) return { ready: false, progressed: false };
    try {
      return await after();
    } catch {
      return { ready: false, progressed: false };
    }
  }
}

export async function installed(wiring: TriggerWiring): Promise<void> {
  await migrate(wiring, 'installed');
}

export async function daily(wiring: TriggerWiring): Promise<void> {
  const { ready } = await migrate(wiring, 'daily');
  if (!ready || !wiring.daily) return;
  try {
    await wiring.daily();
  } catch (error) {
    console.error('[trigger] daily work failed:', kind(error));
  }
}

export async function issueEvent(wiring: TriggerWiring, event: IssueEvent): Promise<void> {
  const eventType = event?.eventType ?? 'unknown';
  const issueId = event?.issue?.id;
  // The event type and issue ID only: no request text goes to the logs.
  console.log('[trigger] issue event', eventType, issueId ?? '');
  if (!issueId) return;
  // Each reaction on its own: one failing never stops the other.
  if (wiring.issueChanged) {
    try {
      await wiring.issueChanged(event);
    } catch (error) {
      console.error('[trigger] issue event failed:', kind(error));
    }
  }
  if (wiring.promiseLedger) {
    try {
      await wiring.promiseLedger(event);
    } catch (error) {
      console.error('[trigger] promise ledger failed:', kind(error));
    }
  }
}

export const onInstalled = (): Promise<void> => installed(LIVE_TRIGGERS);
export const onDaily = (): Promise<void> => daily(LIVE_TRIGGERS);
export const onIssueEvent = (event: IssueEvent): Promise<void> => issueEvent(LIVE_TRIGGERS, event);
