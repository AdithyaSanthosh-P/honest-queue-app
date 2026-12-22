/**
 * A comparison that changes nothing (final review, section 4 #2, "the supposedly read-only MCP call
 * can affect the shared queue"). The Rovo and MCP `compare-offers` tool is open to any agent on the
 * desk, so it must never write: no comparison is kept, and no read of Jira is saved to the desk.
 *
 * It runs the same pure comparison as the lead's panel (`buildComparison`) on a snapshot held only
 * in memory: the saved desk, with what a fresh read of Jira found applied to a copy. That read is
 * the same membership-safe read the desk uses (as the app, departures confirmed), so the answer
 * matches what the lead would see, without changing what the lead sees.
 */
import { err, ok, type Result } from '../../../shared';
import type { IsoDate } from '../../../shared/dates';
import { BASIS_NOTE, DEFAULT_PLACEMENTS, MAX_OFFERS, type ComparePreview, type DatedRequest, type OfferView } from '../../../shared/offers';
import type { Placement, RequestId, RequestResult } from '../../../shared/scheduler';
import type { JiraClient } from '../../jira/client';
import { planDay, todayIn, type DeskState } from '../desk/model';
import { loadDesk, type DeskTables } from '../desk/store';
import { NO_DESK_WORDS, readJira, syncDayOf, withJiraNow } from '../desk/sync';
import { buildComparison, withoutKeptPlace } from './service';

/** What a read-only comparison answers: a preview's offers, with nothing to accept it by. */
export type ReadOnlyComparison = Pick<
  ComparePreview,
  'deskId' | 'deskRevision' | 'effectiveDate' | 'clock' | 'rushRequestId' | 'baseline' | 'offers' | 'firstPlaceWithNoNewMissedPromises' | 'names' | 'basis'
>;

export interface ReadOnlyDeps {
  tables: DeskTables;
  jira: JiraClient;
  now(): string;
}

const dated = (result: RequestResult): DatedRequest => ({
  requestId: result.id,
  earliestFinish: result.finish,
  status: result.status,
  promisedDate: result.promisedDate,
  late: result.late,
});

/** The desk as Jira stands now, in memory only: the saved desk with a fresh read applied to a copy. */
export async function snapshotOf(deps: ReadOnlyDeps, deskId: string): Promise<Result<DeskState>> {
  const loaded = await loadDesk(deps.tables, { deskId });
  if (loaded.kind === 'none') return err('NOT_CONFIGURED', NO_DESK_WORDS);
  const read = await readJira(deps.jira, loaded.state);
  if (!read.ok) return read;
  const state = loaded.state;
  // Same revision number: this copy is never saved, so it stands for the desk as last saved plus Jira
  // now. The plan moves to today before Jira's change, as a saved read does (second final review, 5.1 #6).
  return ok(withJiraNow(state, read.change, syncDayOf(state, deps.now())));
}

/** Compares offers for a waiting request without keeping anything or changing the desk. */
export async function compareReadOnly(
  deps: ReadOnlyDeps,
  request: { deskId: string; requestId: RequestId; placements?: Placement[] },
): Promise<Result<ReadOnlyComparison>> {
  const placements = Array.isArray(request.placements) && request.placements.length > 0 ? request.placements : [...DEFAULT_PLACEMENTS];
  if (placements.length > MAX_OFFERS) return err('INVALID_INPUT', `Compare at most ${MAX_OFFERS} offers at a time.`);
  const snapshot = await snapshotOf(deps, request.deskId);
  if (!snapshot.ok) return snapshot;
  const state = snapshot.data;
  const today: IsoDate = todayIn(state.clock.timeZone, deps.now());
  const day = planDay(state, today);
  const built = buildComparison(state, request.requestId, placements, [], day);
  if (built.kind === 'not-found') return err('NOT_FOUND', "That request isn't on this desk.");
  if (built.kind === 'placed') return err('INVALID_INPUT', 'This request already has a place in the queue.');
  if (built.kind === 'invalid') return err('INVALID_INPUT', built.message);
  if (built.kind === 'incomplete') return err('INCOMPLETE', 'This request needs its review steps and sizes before offers can be compared.', { missing: built.missing });
  return ok({
    deskId: state.deskId,
    deskRevision: state.revision,
    effectiveDate: day,
    clock: state.clock.mode === 'frozen' ? state.clock : { ...state.clock, today },
    rushRequestId: request.requestId,
    baseline: built.comparison.baseline.results.map(dated),
    offers: built.comparison.offers.map(
      (offer): OfferView => ({
        offerId: offer.offerId,
        placement: withoutKeptPlace(offer.placement),
        outcome: offer.outcome,
        position: offer.position,
        aheadOf: offer.position === null ? null : (built.input.requests[offer.position]?.id ?? null),
        rush: offer.rush ? dated(offer.rush) : null,
        impacts: offer.impacts,
        newlyLate: offer.newlyLate,
        slipped: offer.slipped,
        caveats: offer.caveats,
        rushCostGivenWhatIf: null,
        ...(offer.fairest === undefined ? {} : { fairest: offer.fairest }),
        ...(offer.searched === undefined ? {} : { searched: offer.searched }),
      }),
    ),
    firstPlaceWithNoNewMissedPromises: built.comparison.firstPlaceWithNoNewMissedPromises,
    names: built.names,
    basis: BASIS_NOTE,
  });
}
