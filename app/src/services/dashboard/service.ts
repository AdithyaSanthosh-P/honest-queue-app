/**
 * The promise dashboard's resolver (wave 2, D): reads the desk, its plan and day grid, and its
 * promise ledger, and works the dashboard out with the shared figures, so the stand-in backend
 * and this service say exactly the same thing.
 */
import { DASHBOARD_GRID_DAYS, dashboardOf, err, ok, type ResolverName, type ServiceTable } from '../../../shared';
import type { Caller } from '../../../shared';
import type { DeskChoice, PromiseEntry } from '../../../shared/dashboard';
import { MAX_REQUESTS_PER_DESK } from '../../../shared/desk';
import type { Tables } from '../../store/tables';
import { planDay, todayIn } from '../desk/model';
import { canView, jiraRights, type RightsSource } from '../access';
import { storeGated } from '../desk/service';
import { isDetachedDesk } from '../sample/service';
import { loadDesk, type DeskTables } from '../desk/store';
import { NO_DESK_WORDS, TOO_LARGE_WORDS } from '../desk/sync';
import { dayGridOf, namesOf, planOf } from '../desk/view';

export interface DashboardDeps {
  tables: DeskTables & Pick<Tables, 'promise_ledger'>;
  /** Jira's answer for the caller, space by space, for the gadget's list of desks. */
  rights: RightsSource;
  now(): string;
}

export function dashboardService(deps: DashboardDeps): ServiceTable {
  return {
    /**
     * The desks the caller can see as an agent (browse and agent in the desk's space), for the
     * dashboard gadget's picker. A space Jira can't answer for is left out; removed sample desks never show.
     */
    async listMyDesks(_request: void, caller: Caller) {
      if (caller.accountType === 'customer' || caller.accountType === 'unlicensed') return ok([] as DeskChoice[]);
      const desks = (await deps.tables.desks.find({})).filter((desk) => !isDetachedDesk(desk));
      const choices: DeskChoice[] = [];
      for (const desk of desks.sort((a, b) => (a.project_key < b.project_key ? -1 : a.project_key > b.project_key ? 1 : 0))) {
        const rights = await deps.rights.inSpace(caller, desk.project_id);
        if (rights !== null && canView(rights)) choices.push({ deskId: desk.desk_id, projectId: desk.project_id, projectKey: desk.project_key, isSample: desk.is_sample });
      }
      return ok(choices);
    },

    async getDashboard({ deskId }: { deskId: string }) {
      const loaded = await loadDesk(deps.tables, { deskId });
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK_WORDS);
      const state = loaded.state;
      if (state.requests.filter((request) => request.state !== 'done').length > MAX_REQUESTS_PER_DESK) return err('TOO_LARGE', TOO_LARGE_WORDS);
      const realToday = todayIn(state.clock.timeZone, deps.now());
      const day = planDay(state, realToday);
      const plan = planOf(state, realToday);
      const results = new Map(plan.results.map((result) => [result.id, result]));
      const rows = state.requests
        .filter((request) => request.state !== 'done')
        .map((request) => {
          const result = results.get(request.id);
          return {
            requestId: request.id,
            key: request.key,
            title: request.title,
            state: request.state,
            promisedDate: request.promisedDate,
            earliestFinish: result?.finish ?? null,
            status: result?.status ?? ('none' as const),
            late: result?.late ?? null,
          };
        });
      const entries: PromiseEntry[] = (await deps.tables.promise_ledger.find({ desk_id: deskId })).map((row) => ({
        requestId: row.issue_id,
        firstPromised: row.first_promised,
        resolvedOn: row.resolved_on,
      }));
      return ok(
        dashboardOf({
          deskId,
          deskRevision: state.revision,
          clock: state.clock,
          isSample: state.isSample,
          today: day,
          entries,
          grid: dayGridOf(state, plan, realToday, { from: day, days: DASHBOARD_GRID_DAYS }),
          rows: { requests: rows.filter((row) => row.state === 'open'), unplaced: rows.filter((row) => row.state === 'unplaced') },
          names: namesOf(state),
        }),
      );
    },
  };
}

/** The resolver names this service answers. */
export const DASHBOARD_RESOLVERS: readonly ResolverName[] = ['getDashboard', 'listMyDesks'];

/** The dashboard resolver on the real store, for the resolver table. */
export function liveDashboardServices(): ServiceTable {
  const build = async (): Promise<ServiceTable> => {
    const [{ forgeRunner }, { sqlTables }, { forgeTransport, jiraClient }] = await Promise.all([import('../../store/sql'), import('../../store/tables'), import('../../jira/client')]);
    return dashboardService({ tables: sqlTables(await forgeRunner()), rights: jiraRights(jiraClient(await forgeTransport())), now: () => new Date().toISOString() });
  };
  return storeGated(DASHBOARD_RESOLVERS, build);
}
