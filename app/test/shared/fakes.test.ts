import { describe, expect, it } from 'vitest';
import { loadDemoDesk } from '../../eval/lib/demo-desk';
import {
  RESOLVER_NAMES,
  isToolError,
  type ComparePreview,
  type DeskInput,
  type DeskView,
  type OfferView,
  type Placement,
} from '../../shared';
import { SAMPLE, createFakeBackend, toyScheduler, type FakeBackend } from '../../shared/fakes';
import { schedule as realSchedule, insertRequest } from '../../src/scheduler';

const MONDAY = '2027-01-04';
const TUESDAY = '2027-01-05';
const WEDNESDAY = '2027-01-06';
const THURSDAY = '2027-01-07';

async function deskOf(fake: FakeBackend): Promise<DeskView> {
  const result = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

async function idOf(fake: FakeBackend, key: string): Promise<string> {
  const desk = await deskOf(fake);
  const row = [...desk.requests, ...desk.unplaced].find((candidate) => candidate.key === key);
  if (!row) throw new Error(`no request ${key}`);
  return row.requestId;
}

async function compare(fake: FakeBackend, placements?: Placement[], maya?: 'moved'): Promise<ComparePreview> {
  const settings = await fake.invoke('getDeskSettings', { deskId: SAMPLE.deskId });
  if (!settings.ok) throw new Error(settings.error.message);
  const dayOff = settings.data.absences.find((absence) => absence.reviewer === SAMPLE.maya && absence.from === SAMPLE.mayaDayOff);
  const result = await fake.invoke('compareOffers', {
    requestId: await idOf(fake, SAMPLE.rushKey),
    placements,
    whatIf:
      maya === 'moved' && dayOff
        ? [{ kind: 'move-absence', absence: dayOff.id, from: SAMPLE.mayaMovedTo, to: SAMPLE.mayaMovedTo }]
        : undefined,
  });
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
}

const accept = (fake: FakeBackend, preview: ComparePreview, offer: OfferView, retryId = 'retry-1') =>
  fake.invoke('acceptOffer', {
    previewId: preview.previewId,
    offerId: offer.offerId,
    position: offer.position,
    reason: "The CEO's office can't wait.",
    reasonCategory: 'leadership-priority',
    retryId,
  });

describe('the stand-in planner', () => {
  it('gives the sample desk the same dates as the real scheduler, before and after the rush', () => {
    const demo = loadDemoDesk();
    const real = realSchedule(demo.baseline).results.map((result) => result.finish);
    const realWithRush = realSchedule({
      ...demo.baseline,
      requests: insertRequest(demo.baseline.requests, demo.rush, { at: 'first' }),
    }).results.map((result) => result.finish);

    const fake = createFakeBackend();
    return Promise.all([deskOf(fake), compare(fake, [{ kind: 'top' }])]).then(([desk, preview]) => {
      expect(desk.requests.map((row) => row.earliestFinish)).toEqual(real);
      const top = preview.offers[0];
      const after = new Map(preview.baseline.map((row) => [row.requestId, row.earliestFinish]));
      for (const impact of top.impacts) after.set(impact.request, impact.finishAfter);
      expect([top.rush?.earliestFinish, ...desk.requests.map((row) => after.get(row.requestId))]).toEqual(realWithRush);
    });
  });

  it('rolling forward a day at a time gives the same dates as planning once', () => {
    const fake = createFakeBackend();
    return fake.invoke('getDayGrid', { deskId: SAMPLE.deskId, days: 10 }).then((grid) => {
      if (!grid.ok) throw new Error(grid.error.message);
      const demo = loadDemoDesk();
      // Build the shared-contract input straight from the file, independent of the fake's own conversion.
      const input: DeskInput = {
        today: demo.file.today,
        policy: demo.file.policy,
        teams: [...new Set(demo.file.reviewers.map((reviewer) => reviewer.team))].map((team) => ({ id: team, name: team })),
        reviewers: demo.file.reviewers.map((reviewer) => ({ ...reviewer, name: reviewer.id })),
        absences: demo.file.absences.map(({ reviewer, date }) => ({ reviewer, date })),
        holidays: demo.file.holidays.map((holiday) => holiday.date),
        requests: demo.file.requests.map((request) => ({
          id: request.id,
          promisedDate: request.deadline,
          steps: request.steps.map((step) => ({ team: step.team, days: step.days, reviewer: step.reviewer ?? null, owner: null })),
        })),
      };
      const once = toyScheduler.schedule(input);
      let rolled: DeskInput = input;
      for (const day of grid.data.days.slice(1)) rolled = toyScheduler.rollForward(rolled, day.date);
      const later = toyScheduler.schedule(rolled);
      for (const result of later.results) {
        const first = once.results.find((candidate) => candidate.id === result.id);
        if (result.status === 'done') expect(first?.finish && first.finish < rolled.today).toBe(true);
        else expect(result.finish).toBe(first?.finish);
      }
    });
  });

  it('gives an unsized request no date and marks what it could delay as uncertain', () => {
    const plan = toyScheduler.schedule({
      today: MONDAY,
      teams: [{ id: 'legal', name: 'Legal' }, { id: 'privacy', name: 'Privacy' }],
      reviewers: [{ id: 'ana', team: 'legal', name: 'Ana' }, { id: 'maya', team: 'privacy', name: 'Maya' }],
      absences: [],
      holidays: [],
      requests: [
        { id: 'sized-privacy', promisedDate: null, steps: [{ team: 'privacy', days: 1, reviewer: null, owner: null }] },
        { id: 'unsized', promisedDate: null, steps: [{ team: 'legal', days: null, reviewer: null, owner: null }] },
        { id: 'behind', promisedDate: null, steps: [{ team: 'legal', days: 1, reviewer: null, owner: null }] },
      ],
    });
    const [privacy, unsized, behind] = plan.results;
    expect(privacy).toMatchObject({ status: 'firm', finish: MONDAY });
    expect(unsized).toMatchObject({ status: 'none', finish: null, missing: [{ request: 'unsized', step: 0, what: 'size' }] });
    expect(behind).toMatchObject({ status: 'uncertain', uncertainBecause: ['unsized'] });
  });
});

describe('the sample desk story, through the stand-in services', () => {
  it('Globex is promised Wednesday and finishes Tuesday', async () => {
    const desk = await deskOf(createFakeBackend());
    const globex = desk.requests.find((row) => row.key === SAMPLE.globexKey);
    expect(globex).toMatchObject({ promisedDate: WEDNESDAY, earliestFinish: TUESDAY, late: false, status: 'firm' });
    expect(desk.requests.every((row) => row.late === false)).toBe(true);
    expect(desk.desk.clock).toEqual({ mode: 'frozen', today: MONDAY });
  });

  it('the rush at the top moves Globex to Thursday because Maya is away on Wednesday', async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const preview = await compare(fake);
    const [top, firstSafe, fairest, defer] = preview.offers;

    expect(top).toMatchObject({ outcome: 'placed', position: 0, newlyLate: [globexId] });
    expect(top.rush).toMatchObject({ earliestFinish: TUESDAY, late: false });
    const globex = top.impacts.find((impact) => impact.request === globexId);
    expect(globex).toMatchObject({ finishBefore: TUESDAY, finishAfter: THURSDAY, newlyLate: true, workingDaysLater: 2 });
    // The first day that changes is Monday: Legal is taken, so Globex waits.
    expect(globex?.firstDivergence).toMatchObject({ date: MONDAY, before: { kind: 'work' }, after: { kind: 'wait' } });

    const why = await fake.invoke('explainDate', { requestId: globexId, preview: { previewId: preview.previewId, offerId: top.offerId } });
    if (!why.ok) throw new Error(why.error.message);
    const privacy = why.data.explanation.steps[1];
    expect(privacy).toMatchObject({ limitedTo: 'named', eligible: [SAMPLE.maya], finish: THURSDAY });
    expect(privacy.timeline).toMatchObject([
      { date: WEDNESDAY, state: { kind: 'wait', wait: { reason: 'away', detail: { limitedTo: 'named' } } } },
      { date: THURSDAY, state: { kind: 'work' } },
    ]);

    // "After Globex" is the highest place where nobody becomes late; the rush finishes a day later than at the top, on the Wednesday it is wanted.
    expect(preview.firstPlaceWithNoNewMissedPromises).toBe(2);
    expect(firstSafe).toMatchObject({ outcome: 'placed', position: 2, newlyLate: [] });
    expect(firstSafe.rush).toMatchObject({ earliestFinish: WEDNESDAY, late: false });
    expect(defer).toMatchObject({ outcome: 'deferred', position: null, rush: null, impacts: [] });
    // Wave 2, F: the fairest place is offered too, with a score for every place.
    expect(fairest).toMatchObject({ outcome: 'placed', placement: { kind: 'fairest' } });
    expect(fairest.fairest?.scores).toHaveLength(preview.baseline.length + 1);
    expect(fairest.position).toBe(fairest.fairest?.position);
  });

  it("moving Maya's day off to Friday, tried inside the comparison, brings Globex back to Wednesday", async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const preview = await compare(fake, [{ kind: 'top' }], 'moved');
    expect(preview.whatIf).toHaveLength(1);
    expect(preview.offers[0].newlyLate).toEqual([]);
    expect(preview.offers[0].impacts.find((impact) => impact.request === globexId)).toMatchObject({ finishAfter: WEDNESDAY, lateAfter: false });
    // Trying it changed nothing on the desk.
    expect(fake.control.revision()).toBe(1);
  });
});

describe('compare and accept: the four responses', () => {
  it('success: records the decision once, on the rush request and on each request it moved', async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const preview = await compare(fake);
    const first = await accept(fake, preview, preview.offers[0]);
    if (!first.ok) throw new Error(first.error.message);
    expect(first.data).toMatchObject({ replayed: false, deskRevision: 2 });
    expect(first.data.decision).toMatchObject({
      basedOnRevision: 1,
      reasonCategory: 'leadership-priority',
      approvedBy: { displayName: 'Dana Lead' },
      rush: { key: SAMPLE.rushKey, earliestFinish: TUESDAY },
      chosen: { position: 0, outcome: 'placed' },
    });
    expect(first.data.decision.impacts.find((impact) => impact.requestId === globexId)).toMatchObject({
      key: SAMPLE.globexKey,
      finishBefore: TUESDAY,
      finishAfter: THURSDAY,
      newlyLate: true,
    });

    // The same press sent twice records one decision.
    const again = await accept(fake, preview, preview.offers[0]);
    expect(again).toMatchObject({ ok: true, data: { replayed: true, decision: { decisionId: first.data.decision.decisionId } } });
    const list = await fake.invoke('listDecisions', { deskId: SAMPLE.deskId });
    expect(list).toMatchObject({ ok: true, data: [{ rushKey: SAMPLE.rushKey, movedCount: first.data.decision.impacts.length }] });

    // The desk now shows what the preview promised, and Globex's panel carries the record.
    const desk = await deskOf(fake);
    expect(desk.requests[0]).toMatchObject({ key: SAMPLE.rushKey, earliestFinish: TUESDAY });
    expect(desk.requests.find((row) => row.key === SAMPLE.globexKey)).toMatchObject({ earliestFinish: THURSDAY, late: true });
    const panel = await fake.invoke('getRequestPanel', { requestId: globexId });
    expect(panel).toMatchObject({ ok: true, data: { membership: 'placed', decisions: [{ decisionId: first.data.decision.decisionId }] } });

    // The requester sees their own date and that it moved, and nothing else.
    fake.control.setRole('requester');
    expect(await fake.invoke('getPortalPromise', { requestKey: SAMPLE.globexKey })).toEqual({
      ok: true,
      data: {
        state: 'promised',
        promisedDate: WEDNESDAY,
        expectedFinish: THURSDAY,
        expected: 'late',
        moved: { on: MONDAY, reasonCategory: 'leadership-priority' },
      },
    });
    expect(await fake.invoke('getPortalPromise', { requestKey: SAMPLE.rushKey })).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
  });

  it('STALE: another lead changed the desk, and the error carries the new comparison', async () => {
    const fake = createFakeBackend();
    const preview = await compare(fake);
    fake.control.otherLeadReorders();
    const result = await accept(fake, preview, preview.offers[0]);
    expect(result.ok).toBe(false);
    if (result.ok || result.error.code !== 'STALE' || result.error.details.kind !== 'changed') throw new Error('expected STALE changed');
    const { changes, comparison, chosenOfferId } = result.error.details;
    expect(changes).toEqual([{ kind: 'desk-changed', fromRevision: 1, toRevision: 2 }]);
    expect(comparison.deskRevision).toBe(2);
    expect(comparison.previewId).not.toBe(preview.previewId);
    expect(chosenOfferId).toBe(comparison.offers[0].offerId);
    expect(await fake.invoke('listDecisions', { deskId: SAMPLE.deskId })).toEqual({ ok: true, data: [] });

    // Accepting against the fresh comparison works.
    const retry = await accept(fake, comparison, comparison.offers[0], 'retry-2');
    expect(retry).toMatchObject({ ok: true, data: { replayed: false } });
  });

  it('STALE: a request was resolved in Jira after the preview, before any event arrived', async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const preview = await compare(fake);
    fake.control.resolveInJira(globexId);
    const result = await accept(fake, preview, preview.offers[0]);
    if (result.ok || result.error.code !== 'STALE' || result.error.details.kind !== 'changed') throw new Error('expected STALE changed');
    expect(result.error.details.changes).toContainEqual({ kind: 'request-left', request: globexId });
    expect(result.error.details.comparison.jiraFingerprint).not.toBe(preview.jiraFingerprint);
    expect(result.error.details.comparison.baseline.some((row) => row.requestId === globexId)).toBe(false);
  });

  it('NO_PERMISSION: an agent who is not a lead can look but not compare or accept', async () => {
    const fake = createFakeBackend();
    const preview = await compare(fake);
    fake.control.setRole('agent');
    expect((await deskOf(fake)).viewer).toMatchObject({ canView: true, canAct: false });
    expect(await fake.invoke('compareOffers', { requestId: preview.rushRequestId })).toMatchObject({ ok: false, error: { code: 'NO_PERMISSION' } });
    expect(await accept(fake, preview, preview.offers[0])).toMatchObject({ ok: false, error: { code: 'NO_PERMISSION' } });
    fake.control.setRole('outsider');
    expect(await fake.invoke('getDesk', { projectId: SAMPLE.projectId })).toMatchObject({ ok: false, error: { code: 'NO_PERMISSION' } });
  });

  it('INCOMPLETE: a request with no steps says what is missing, then compares once steps are confirmed', async () => {
    const fake = createFakeBackend();
    const requestId = await idOf(fake, SAMPLE.incompleteKey);
    const result = await fake.invoke('compareOffers', { requestId });
    if (result.ok || result.error.code !== 'INCOMPLETE') throw new Error('expected INCOMPLETE');
    expect(result.error.details.missing).toEqual([{ request: requestId, step: null, what: 'steps' }]);

    const proposal = await fake.invoke('proposeSteps', { requestId, source: 'parser' });
    if (!proposal.ok) throw new Error(proposal.error.message);
    expect(proposal.data.steps.map((step) => [step.teamName, step.days])).toEqual([['Security', 2], ['Legal', 1]]);
    expect(proposal.data.steps.every((step) => step.citations.length > 0)).toBe(true);
    expect(await fake.invoke('confirmProposal', { proposalId: proposal.data.id })).toMatchObject({ ok: true, data: { proposal: { status: 'confirmed' } } });
    expect(await fake.invoke('compareOffers', { requestId })).toMatchObject({ ok: true });
  });
});

describe('one baseline for the screen, the record and the mirror (CR-3, review L1-1)', () => {
  it('"not now" with a what-if that delays Globex shows Globex in the preview, and the simulation is never saved', async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const rushId = await idOf(fake, SAMPLE.rushKey);
    // What if Maya were also away on Tuesday? Globex's Privacy day then moves to Thursday.
    const result = await fake.invoke('compareOffers', {
      requestId: rushId,
      placements: [{ kind: 'defer' }],
      whatIf: [{ kind: 'add-absence', reviewer: SAMPLE.maya, from: TUESDAY, to: TUESDAY, note: 'What if' }],
    });
    if (!result.ok) throw new Error(result.error.message);
    const [defer] = result.data.offers;
    expect(defer.outcome).toBe('deferred');
    expect(defer.newlyLate).toEqual([globexId]);
    expect(defer.impacts.find((impact) => impact.request === globexId)).toMatchObject({
      finishBefore: TUESDAY,
      finishAfter: THURSDAY,
      newlyLate: true,
    });
    // The rush isn't placed, so it costs nothing on its own.
    expect(defer.rushCostGivenWhatIf).toEqual({ impacts: [], newlyLate: [] });

    // A what-if preview is a simulation only (Astra final review, A1): accepting it saves nothing.
    expect(await accept(fake, result.data, defer)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(fake.control.revision()).toBe(1);
    const desk = await deskOf(fake);
    expect(desk.requests.find((row) => row.key === SAMPLE.globexKey)).toMatchObject({ earliestFinish: TUESDAY, late: false });
  });

  it('a placed offer with a what-if is measured against today, and also says what the rush alone costs', async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const preview = await compare(fake, [{ kind: 'top' }], 'moved');
    const [top] = preview.offers;
    // Against today Globex finishes a day later (Tue -> Wed) but keeps its Wednesday promise.
    expect(top.impacts.find((impact) => impact.request === globexId)).toMatchObject({ finishBefore: TUESDAY, finishAfter: WEDNESDAY });
    expect(top.slipped).toContain(globexId);
    expect(top.newlyLate).toEqual([]);
    expect(top.rushCostGivenWhatIf).not.toBeNull();
  });
});

describe('the other states a screen has to show', () => {
  it('SETTING_UP, NOT_CONFIGURED and a forced failure', async () => {
    const settingUp = createFakeBackend({ settingUp: true });
    expect(await settingUp.invoke('ping')).toMatchObject({ ok: true });
    expect(await settingUp.invoke('getDesk', { projectId: SAMPLE.projectId })).toEqual({
      ok: false,
      error: { code: 'SETTING_UP', message: expect.any(String), details: { retryAfterSeconds: 30 } },
    });

    const empty = createFakeBackend({ role: 'admin', noDesk: true });
    expect(await empty.invoke('getDesk', { projectId: SAMPLE.projectId })).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED' } });
    let state = await empty.invoke('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } });
    for (let guard = 0; state.ok && !state.data.done && guard < 20; guard += 1) {
      state = await empty.invoke('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } });
    }
    expect(state).toMatchObject({ ok: true, data: { done: true, nextStep: null, deskId: SAMPLE.deskId } });
    expect(await empty.invoke('getDesk', { projectId: SAMPLE.projectId })).toMatchObject({ ok: true });

    const fake = createFakeBackend();
    fake.control.failNext('getDesk', 'FAILED');
    expect(await fake.invoke('getDesk', { projectId: SAMPLE.projectId })).toMatchObject({ ok: false, error: { code: 'FAILED' } });
    expect(await fake.invoke('getDesk', { projectId: SAMPLE.projectId })).toMatchObject({ ok: true });
  });

  it('edits change the plan, and a reorder against an old revision is refused', async () => {
    const fake = createFakeBackend();
    const before = await deskOf(fake);
    const stale = await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [{ kind: 'add-holiday', date: TUESDAY, name: 'Offsite' }] });
    expect(stale).toMatchObject({ ok: true, data: { revision: 2, createdIds: [expect.any(String)] } });
    const after = await deskOf(fake);
    expect(after.requests.find((row) => row.key === SAMPLE.globexKey)?.earliestFinish).not.toBe(TUESDAY);
    const refused = await fake.invoke('reorderRequests', {
      deskId: SAMPLE.deskId,
      expectedRevision: before.desk.revision,
      order: before.requests.map((row) => row.requestId).reverse(),
    });
    expect(refused).toEqual({ ok: false, error: { code: 'STALE', message: expect.any(String), details: { currentRevision: 2 } } });
  });

  it('every resolver answers with the envelope for every kind of caller', async () => {
    for (const role of ['admin', 'lead', 'agent', 'outsider', 'requester'] as const) {
      const fake = createFakeBackend({ role });
      for (const name of RESOLVER_NAMES) {
        // Deliberately untyped: this checks behaviour on junk input, not the types.
        const result = await (fake.invoke as (name: string, payload: unknown) => Promise<{ ok: boolean }>)(name, {
          deskId: SAMPLE.deskId,
          projectId: SAMPLE.projectId,
          requestId: 'nope',
          requestKey: 'NOPE-1',
          proposalId: 'nope',
          decisionId: 'nope',
          previewId: 'nope',
          offerId: 'nope',
          position: null,
          reason: 'because',
          reasonCategory: 'other',
          retryId: `retry-${name}`,
          runId: 'run',
          space: { kind: 'create' },
          edits: [],
          order: [],
          expectedRevision: 1,
          query: 'a',
          source: 'parser',
        });
        expect(typeof result.ok, `${role} ${name}`).toBe('boolean');
      }
    }
  });
});

describe('the tools', () => {
  it('compare-offers gives the same answer as the screen, in words', async () => {
    const fake = createFakeBackend();
    const reply = await fake.action('compare-offers', { requestKey: SAMPLE.rushKey, offers: `top, after:${SAMPLE.globexKey}` });
    if (isToolError(reply)) throw new Error(reply.error.message);
    const [top, afterGlobex] = reply.offers;
    expect(top).toMatchObject({ offer: 'At the top of the queue', place: 1, rushFinish: TUESDAY, newlyLateKeys: [SAMPLE.globexKey] });
    expect(top.moved.find((move) => move.key === SAMPLE.globexKey)).toMatchObject({ finishBefore: TUESDAY, finishAfter: THURSDAY });
    expect(afterGlobex).toMatchObject({ offer: `Just after ${SAMPLE.globexKey}`, place: 3, rushFinish: WEDNESDAY, newlyLateKeys: [] });
    expect(reply).toMatchObject({ deskRevision: 1, basis: 'Computed by fixed rules from recorded inputs.' });
  });

  it('explain-date names the reviewer and the day that blocks', async () => {
    const fake = createFakeBackend();
    const preview = await compare(fake);
    await accept(fake, preview, preview.offers[0]);
    const reply = await fake.action('explain-date', { requestKey: SAMPLE.globexKey });
    if (isToolError(reply)) throw new Error(reply.error.message);
    expect(reply.steps[1]).toMatchObject({ team: 'Privacy', only: 'Maya', finish: THURSDAY });
    expect(reply.steps[1].timeline[0]).toEqual({ date: WEDNESDAY, worked: false, what: 'Waits. Privacy: Maya only. Maya is away.' });

    const record = await fake.action('get-decision', { requestKey: SAMPLE.globexKey });
    if (isToolError(record)) throw new Error(record.error.message);
    expect(record.decisions[0]).toMatchObject({ rushKey: SAMPLE.rushKey, chosen: 'At the top of the queue', approvedBy: 'Dana Lead' });
  });

  it('list-desk, propose-steps and tool errors', async () => {
    const fake = createFakeBackend();
    const desk = await fake.action('list-desk', { spaceKey: SAMPLE.projectKey });
    if (isToolError(desk)) throw new Error(desk.error.message);
    expect(desk.queue).toHaveLength(18);
    expect(desk.unplaced.map((line) => line.key)).toEqual([SAMPLE.rushKey, SAMPLE.incompleteKey]);

    const proposed = await fake.action('propose-steps', {
      requestKey: SAMPLE.incompleteKey,
      steps: JSON.stringify([{ team: 'Security', days: 2, quote: 'Security to review the questionnaire (2 days)' }]),
    });
    expect(proposed).toMatchObject({ status: 'pending', steps: [{ team: 'Security', days: 2 }] });
    // Proposing schedules nothing: the request still has no steps.
    expect(await fake.invoke('compareOffers', { requestId: await idOf(fake, SAMPLE.incompleteKey) })).toMatchObject({
      ok: false,
      error: { code: 'INCOMPLETE' },
    });

    expect(await fake.action('propose-steps', { requestKey: SAMPLE.incompleteKey, steps: '[{"team":"Legal","days":1}]' })).toMatchObject({
      error: { code: 'INVALID_INPUT' },
    });
    expect(await fake.action('compare-offers', { requestKey: SAMPLE.rushKey, offers: 'sideways' })).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    fake.control.setRole('agent');
    expect(await fake.action('list-desk', { spaceKey: SAMPLE.projectKey })).toMatchObject({ deskRevision: 1 });
    expect(await fake.action('propose-steps', { requestKey: SAMPLE.incompleteKey, steps: '[]' })).toMatchObject({ error: { code: 'NO_PERMISSION' } });
    fake.control.setRole('outsider');
    expect(await fake.action('list-desk', { spaceKey: SAMPLE.projectKey })).toMatchObject({ error: { code: 'NO_PERMISSION' } });
  });
});

describe("the stand-in planner's owners (Codex's review of F, SHOULD 5)", () => {
  it('an owner holding two started steps works on one a day, as the real engine plans it', () => {
    const owned = (id: string) => ({ id, promisedDate: '2027-01-04', steps: [{ team: 'legal', days: 1, reviewer: null, owner: 'ana' }] });
    const input = {
      today: '2027-01-04',
      policy: { stickyOwner: true },
      teams: [{ id: 'legal', name: 'Legal' }],
      reviewers: [{ id: 'ana', team: 'legal', name: 'Ana' }],
      absences: [],
      holidays: [],
      requests: [owned('ONE'), owned('TWO')],
    };
    const finishes = (plan: { results: Array<{ id: string; finish: string | null; late: boolean | null }> }) => plan.results.map((result) => [result.id, result.finish, result.late]);
    expect(finishes(realSchedule(input))).toEqual([
      ['ONE', '2027-01-04', false],
      ['TWO', '2027-01-05', true],
    ]);
    expect(finishes(toyScheduler.schedule(input))).toEqual(finishes(realSchedule(input)));
  });
});
