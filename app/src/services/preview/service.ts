/**
 * getPlanInput (wave 2, C): the queue's scheduler input, for the live drag preview on the queue
 * page. The Frame works out each dragged order in the browser with the same pure scheduler the
 * server uses, so dragging costs no server calls; the order is then saved, and checked again, by
 * `reorderRequests`.
 *
 * It is exactly the input `reorderRequests` measures a new order against: the desk moved to the
 * plan's day first (`advancedTo`, second final review, 5.2), so a page opened the morning after the
 * last change previews today's plan, not the plan as of that change. Team and reviewer names are
 * blanked: no titles, no names, only IDs, steps, days off, holidays and the policy. Leads only
 * (`RESOLVERS`): only they can reorder.
 */
import { err, ok, type ResolverName, type ServiceTable } from '../../../shared';
import { storeGated } from '../desk/service';
import { advancedTo, planDay, todayIn, toInput } from '../desk/model';
import { loadDesk, type DeskTables } from '../desk/store';

export interface PreviewDeps {
  tables: DeskTables;
  /** Now, as an ISO date and time. */
  now(): string;
}

export function previewService(deps: PreviewDeps): ServiceTable {
  return {
    async getPlanInput({ deskId }) {
      if (typeof deskId !== 'string' || deskId === '') return err('INVALID_INPUT');
      const loaded = await loadDesk(deps.tables, { deskId });
      if (loaded.kind === 'none') return err('NOT_CONFIGURED', 'This space has no review desk yet.');
      const state = loaded.state;
      // The same day and the same move to it as saving the order uses (desk service, `onToday`).
      const input = toInput(advancedTo(state, planDay(state, todayIn(state.clock.timeZone, deps.now()))).state);
      return ok({
        deskRevision: loaded.state.revision,
        input: {
          ...input,
          teams: input.teams.map((team) => ({ id: team.id, name: '' })),
          reviewers: input.reviewers.map((reviewer) => ({ id: reviewer.id, team: reviewer.team, name: '' })),
        },
      });
    },
  };
}

/** The resolver names this service answers. */
export const PREVIEW_RESOLVERS: readonly ResolverName[] = ['getPlanInput'];

/** The preview resolver on the real store, for the resolver table. */
export function livePreviewServices(): ServiceTable {
  const build = async (): Promise<ServiceTable> => {
    const [{ forgeRunner }, { sqlTables }] = await Promise.all([import('../../store/sql'), import('../../store/tables')]);
    return previewService({ tables: sqlTables(await forgeRunner()), now: () => new Date().toISOString() });
  };
  return storeGated(PREVIEW_RESOLVERS, build);
}
