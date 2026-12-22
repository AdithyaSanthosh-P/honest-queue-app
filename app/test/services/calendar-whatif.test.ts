/**
 * Try a calendar change, and what if a team needs one more day (Astra final review, section 6, A1
 * and B1), on the real legal sample desk: the sample service builds it, the real desk and offers
 * services compare on it. A preview with what-if edits is a simulation only: accept refuses it,
 * and the calendar changes only through desk settings.
 * Verify: `npx vitest run test/services/calendar-whatif.test.ts --maxWorkers=1 --minWorkers=1`.
 */
import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import type { WhatIfEdit } from '../../shared/desk';
import { isSimulation, SIMULATION_WORDS, type ComparePreview } from '../../shared/offers';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { deskService } from '../../src/services/desk/service';
import { loadDesk } from '../../src/services/desk/store';
import { offersService } from '../../src/services/offers/service';
import { buildSampleSpace, sampleService } from '../../src/services/sample/service';
import { createFakeSite } from '../mocks/fake-site';
import { createMemoryTables } from '../mocks/memory-tables';

const LEAD = 'lead-1';

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

async function sampleDesk() {
  const site = createFakeSite({
    people: [{ accountId: LEAD, displayName: 'Dana Lead', admin: true }],
    projects: [{ id: '20000', key: 'CLSD', name: 'Legal service desk', deskId: '7' }],
  });
  const db = createMemoryTables();
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => true, canSeeRequest: async () => true };
  // The sample's frozen Monday, in the morning.
  let now = Date.parse('2027-01-04T09:00:00.000Z');
  let ids = 0;
  const base = { tables: db, jira: jiraClient(site.jira, { sleep: async () => undefined }), now: () => new Date((now += 1000)).toISOString(), newId: (prefix: string) => `${prefix}-${(ids += 1)}` };
  const services = {
    ...sampleService({ ...base, rights, enqueueSpace: (job) => buildSampleSpace(base, job), sleep: async () => undefined, clock: () => 0 }),
    ...deskService({ ...base, rights }),
    ...offersService(base),
  };
  const caller = (projectId?: string): Caller => ({ accountId: LEAD, accountType: 'licensed', extension: projectId === undefined ? {} : { project: { id: projectId } } });
  const call = async <K extends ResolverName>(name: K, request?: unknown, projectId?: string): Promise<ResultOf<K>> =>
    (services[name] as (request: unknown, caller: Caller) => Promise<ResultOf<K>>)(request, caller(projectId));
  let state;
  for (let attempt = 0; attempt < 40 && !(state?.done ?? false); attempt += 1) state = unwrap(await call('seedSampleDesk', { runId: 'run-whatif', space: { kind: 'create' } }));
  if (!state?.done || state.projectId === null || state.deskId === null) throw new Error('the sample desk was not finished');
  const projectId = state.projectId;
  const deskId = state.deskId;
  const desk = unwrap(await call('getDesk', { projectId }, projectId));
  const rush = desk.unplaced[0];
  const byTitle = (prefix: string) => desk.requests.find((row) => row.title.startsWith(prefix))!.requestId;
  const settings = unwrap(await call('getDeskSettings', { deskId }, projectId));
  const reviewer = (name: string) => settings.teams.flatMap((team) => team.reviewers).find((candidate) => candidate.displayName === name)!.id;
  const mayaWednesday = settings.absences.find((absence) => absence.reviewer === reviewer('Maya') && absence.from === '2027-01-06')!;
  const compare = async (whatIf: WhatIfEdit[] = []): Promise<ComparePreview> => unwrap(await call('compareOffers', { requestId: rush.requestId, ...(whatIf.length > 0 ? { whatIf } : {}) }, projectId));
  const revision = async () => {
    const loaded = await loadDesk(db, { deskId });
    if (loaded.kind !== 'desk') throw new Error('no desk');
    return loaded.state;
  };
  return { db, call, projectId, deskId, rush, byTitle, reviewer, mayaWednesday, compare, revision, settings };
}

const accept = (s: Awaited<ReturnType<typeof sampleDesk>>, preview: ComparePreview, offerIndex: number, retryId: string) =>
  s.call(
    'acceptOffer',
    {
      previewId: preview.previewId,
      offerId: preview.offers[offerIndex].offerId,
      position: preview.offers[offerIndex].position,
      reason: 'The CEO needs the NDA by Wednesday',
      reasonCategory: 'leadership-priority',
      retryId,
    },
    s.projectId,
  );

const offerOf = (preview: ComparePreview, kind: string) => preview.offers.find((offer) => offer.placement.kind === kind)!;

describe("A1. Try a calendar change: Maya's Wednesday day off, previewed on Friday", () => {
  it('the rush at the top: Globex finishes Wed 6 Jan and the best place becomes first; back on the recorded calendar Globex is Thu 7, the rush first, and third is best', async () => {
    const s = await sampleDesk();
    const globex = s.byTitle('Globex');
    const before = await s.revision();

    const recorded = await s.compare();
    expect(recorded.whatIf).toEqual([]);
    expect(offerOf(recorded, 'top').impacts.find((impact) => impact.request === globex)).toMatchObject({ finishAfter: '2027-01-07', lateAfter: true, newlyLate: true });
    expect(recorded.firstPlaceWithNoNewMissedPromises).toBe(2);

    const friday = await s.compare([{ kind: 'move-absence', absence: s.mayaWednesday.id, from: '2027-01-08', to: '2027-01-08' }]);
    expect(isSimulation(friday)).toBe(true);
    const top = offerOf(friday, 'top');
    expect(top.position).toBe(0);
    expect(top.impacts.find((impact) => impact.request === globex)).toMatchObject({ finishAfter: '2027-01-06', lateAfter: false });
    expect(top.newlyLate).toEqual([]);
    expect(friday.firstPlaceWithNoNewMissedPromises).toBe(0);

    // "Use recorded calendar": the real comparison again, exactly as before.
    const back = await s.compare();
    expect(isSimulation(back)).toBe(false);
    expect(offerOf(back, 'top').impacts.find((impact) => impact.request === globex)).toMatchObject({ finishAfter: '2027-01-07', lateAfter: true });
    expect(back.firstPlaceWithNoNewMissedPromises).toBe(2);
    expect(back.offers.map((offer) => [offer.position, offer.rush?.earliestFinish ?? null, offer.newlyLate])).toEqual(recorded.offers.map((offer) => [offer.position, offer.rush?.earliestFinish ?? null, offer.newlyLate]));

    // Nothing was saved: the same desk revision, and Maya's day off is still the recorded Wednesday.
    const after = await s.revision();
    expect(after.revision).toBe(before.revision);
    expect(after.absences).toEqual(before.absences);
    const settings = unwrap(await s.call('getDeskSettings', { deskId: s.deskId }, s.projectId));
    expect(settings.absences.find((absence) => absence.id === s.mayaWednesday.id)).toMatchObject({ reviewer: s.reviewer('Maya'), from: '2027-01-06', to: '2027-01-06' });
  }, 60_000);

  it('a preview with a calendar change is a simulation only: accept refuses it in plain words and saves nothing', async () => {
    const s = await sampleDesk();
    const before = await s.revision();
    const friday = await s.compare([{ kind: 'move-absence', absence: s.mayaWednesday.id, from: '2027-01-08', to: '2027-01-08' }]);
    for (const [index, offer] of friday.offers.entries()) {
      const refused = await accept(s, friday, index, `retry-sim-${index}`);
      expect(refused, offer.placement.kind).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: SIMULATION_WORDS } });
    }
    expect(SIMULATION_WORDS).toBe('This was a preview with a calendar change. Go back to the recorded calendar and compare again before accepting.');
    const after = await s.revision();
    expect(after.revision).toBe(before.revision);
    expect(after.absences).toEqual(before.absences);
    expect(s.db.dump('desk_revisions').filter((row) => row.decision_json !== null)).toEqual([]);

    // Back on the recorded calendar, the same offer can be accepted, and the decision records no calendar change.
    const real = await s.compare();
    const accepted = unwrap(await accept(s, real, real.offers.findIndex((offer) => offer.placement.kind === 'fairest'), 'retry-real'));
    expect(accepted.decision.inputEdits).toEqual([]);
    expect((await s.revision()).absences).toEqual(before.absences);
  }, 60_000);
});

describe('B1. What if Legal needs one more day on the CEO NDA?', () => {
  it('first puts the NDA Wednesday and Globex Friday, late; third puts the NDA Thursday, late, with no existing promise newly missed; nothing is saved', async () => {
    const s = await sampleDesk();
    const globex = s.byTitle('Globex');
    const before = await s.revision();
    const legal = s.rush.steps.find((step) => s.settings.teams.find((team) => team.id === step.team)?.name === 'Legal')!;
    expect(legal.daysRemaining).toBe(1);
    const longer = await s.compare([{ kind: 'set-days-remaining', request: s.rush.requestId, step: legal.index, days: 2 }]);
    expect(isSimulation(longer)).toBe(true);

    const top = offerOf(longer, 'top');
    expect(top.rush).toMatchObject({ earliestFinish: '2027-01-06', late: false });
    expect(top.impacts.find((impact) => impact.request === globex)).toMatchObject({ finishAfter: '2027-01-08', lateAfter: true, newlyLate: true });

    const third = offerOf(longer, 'no-new-missed-promises');
    expect(third.position).toBe(2);
    expect(third.rush).toMatchObject({ earliestFinish: '2027-01-07', late: true });
    expect(third.newlyLate).toEqual([]);
    expect(longer.firstPlaceWithNoNewMissedPromises).toBe(2);

    // A simulation: it can't be accepted, and the rush's recorded estimate is still one day.
    expect(await accept(s, longer, 1, 'retry-longer')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: SIMULATION_WORDS } });
    const after = await s.revision();
    expect(after.revision).toBe(before.revision);
    expect(after.requests.find((request) => request.id === s.rush.requestId)?.steps).toEqual(before.requests.find((request) => request.id === s.rush.requestId)?.steps);
  }, 60_000);
});
