/**
 * One test per "must" item for lane L1 in docs/reviews/wave1-review.md
 * (L1-2 to L1-12; L1-1 is in fakes.test.ts, L1-13 in contracts.test.ts).
 * Each failed on the stand-in and contracts as they were before the fix.
 */
import { describe, expect, it } from 'vitest';
import { SCHEMA, parseProposedSteps, type ComparePreview, type DeskEdit, type OfferView, type WouldMove } from '../../shared';
import { SAMPLE, createFakeBackend, type FakeBackend } from '../../shared/fakes';
import { schedule } from '../../src/scheduler';

const MONDAY = '2027-01-04';
const TUESDAY = '2027-01-05';
const WEDNESDAY = '2027-01-06';
const THURSDAY = '2027-01-07';

async function idOf(fake: FakeBackend, key: string): Promise<string> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  const row = [...desk.data.requests, ...desk.data.unplaced].find((candidate) => candidate.key === key);
  if (!row) throw new Error(`no request ${key}`);
  return row.requestId;
}

async function queue(fake: FakeBackend): Promise<{ order: string[]; revision: number }> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  return { order: desk.data.requests.map((row) => row.requestId), revision: desk.data.desk.revision };
}

async function compareRush(fake: FakeBackend): Promise<ComparePreview> {
  const result = await fake.invoke('compareOffers', { requestId: await idOf(fake, SAMPLE.rushKey) });
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
}

const accept = (fake: FakeBackend, preview: ComparePreview, offer: OfferView, retryId: string, reason = "The CEO's office can't wait.") =>
  fake.invoke('acceptOffer', {
    previewId: preview.previewId,
    offerId: offer.offerId,
    position: offer.position,
    reason,
    reasonCategory: 'leadership-priority',
    retryId,
  });

/** Moves Globex to the end of the queue, which makes it miss its promise. */
async function globexLast(fake: FakeBackend, reason?: string) {
  const globexId = await idOf(fake, SAMPLE.globexKey);
  const { order, revision } = await queue(fake);
  return fake.invoke('reorderRequests', {
    deskId: SAMPLE.deskId,
    expectedRevision: revision,
    order: [...order.filter((id) => id !== globexId), globexId],
    ...(reason ? { reason, reasonCategory: 'customer-escalation' as const } : {}),
  });
}

describe('L1-2: a queue change that moves dates is refused or recorded', () => {
  it('placing at the bottom is refused when it would move someone, and says who', async () => {
    const fake = createFakeBackend();
    const requestId = await idOf(fake, SAMPLE.incompleteKey);
    await fake.invoke('editDesk', {
      deskId: SAMPLE.deskId,
      edits: [{ kind: 'set-steps', request: requestId, steps: [{ team: 'team-security', days: 5, reviewer: null }] }],
    });
    const result = await fake.invoke('placeAtBottom', { deskId: SAMPLE.deskId, requestId });
    if (result.ok || result.error.code !== 'INVALID_INPUT' || !result.error.details) throw new Error('expected a refusal with what would move');
    expect((result.error.details as WouldMove).impacts.length).toBeGreaterThan(0);
    expect((await queue(fake)).order).not.toContain(requestId);
    // The rush at the bottom moves nobody, so that one is allowed.
    expect(await fake.invoke('placeAtBottom', { deskId: SAMPLE.deskId, requestId: await idOf(fake, SAMPLE.rushKey) })).toMatchObject({ ok: true });
  });

  it('a reorder that makes Globex miss its promise needs a reason, and is then recorded and copied to Globex', async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const refused = await globexLast(fake);
    if (refused.ok || refused.error.code !== 'INVALID_INPUT' || !refused.error.details) throw new Error('expected a refusal');
    expect((refused.error.details as WouldMove).newlyLate).toEqual([globexId]);
    expect(fake.control.revision()).toBe(1);

    const done = await globexLast(fake, 'Globex asked us to hold it.');
    if (!done.ok) throw new Error(done.error.message);
    expect(done.data.decision).toMatchObject({ kind: 'reorder', rush: null, chosen: null, reasonCategory: 'customer-escalation' });
    expect(done.data.decision?.impacts.find((impact) => impact.requestId === globexId)).toMatchObject({ newlyLate: true });
    expect(fake.control.propertyOf(globexId)).toMatchObject({ role: 'moved' });
    // Only what the portal shows (T-206 security review, MUST 1).
    expect(Object.keys(fake.control.propertyOf(globexId) ?? {}).sort()).toEqual(['approvedAt', 'decisionId', 'deskRevision', 'reasonCategory', 'role']);
    expect(await fake.invoke('listDecisions', { deskId: SAMPLE.deskId })).toMatchObject({ ok: true, data: [{ kind: 'reorder' }] });
  });

  it('a reorder that moves nobody records nothing', async () => {
    const fake = createFakeBackend();
    const { order, revision } = await queue(fake);
    expect(await fake.invoke('reorderRequests', { deskId: SAMPLE.deskId, expectedRevision: revision, order })).toMatchObject({
      ok: true,
      data: { decision: null },
    });
  });
});

describe('L1-3: no edit can leave the desk unplannable', () => {
  const refused: [string, DeskEdit[]][] = [
    ['a reviewer a step names', [{ kind: 'remove-reviewer', reviewer: 'rev-ana' }]],
    ['a reviewer moved off the team a step names them for', [{ kind: 'update-reviewer', reviewer: 'rev-ana', team: 'team-privacy' }]],
    ['a holiday that is not a date', [{ kind: 'add-holiday', date: 'not-a-date', name: 'Offsite' }]],
    ['a second holiday on the same day', [{ kind: 'add-holiday', date: '2027-01-18', name: 'Twice' }]],
    ['an absence on a day that does not exist', [{ kind: 'add-absence', reviewer: 'rev-maya', from: '2027-02-30', to: '2027-02-30', note: null }]],
    ['a named reviewer from another team', [{ kind: 'set-steps', request: '10120', steps: [{ team: 'team-legal', days: 1, reviewer: 'rev-maya' }] }]],
    ['half a day', [{ kind: 'set-steps', request: '10120', steps: [{ team: 'team-legal', days: 0.5, reviewer: null }] }]],
    ['a promised date that is not a date', [{ kind: 'set-promised-date', request: '10101', promisedDate: 'soon' }]],
  ];

  it.each(refused)('refuses %s, and the desk is unchanged', async (_label, edits) => {
    const fake = createFakeBackend();
    expect(await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(fake.control.revision()).toBe(1);
    expect(() => schedule(fake.control.deskInput())).not.toThrow();
  });

  it('refuses removing a team a step still uses', async () => {
    const fake = createFakeBackend();
    const added = await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [{ kind: 'add-team', name: 'Tax' }] });
    if (!added.ok) throw new Error(added.error.message);
    const team = added.data.createdIds[0] as string;
    await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [{ kind: 'set-steps', request: '10120', steps: [{ team, days: 1, reviewer: null }] }] });
    expect(await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [{ kind: 'remove-team', team }] })).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
    expect(() => schedule(fake.control.deskInput())).not.toThrow();
  });

  it('after every kind of edit that is allowed, the real scheduler still plans the desk', async () => {
    const fake = createFakeBackend();
    const edits: DeskEdit[] = [
      { kind: 'add-team', name: 'Tax' },
      { kind: 'rename-team', team: 'team-finance', name: 'Finance and tax' },
      { kind: 'add-reviewer', team: 'team-legal', displayName: 'Cal', accountId: null },
      { kind: 'update-reviewer', reviewer: 'rev-noor', displayName: 'Noor A.' },
      { kind: 'order-reviewers', team: 'team-legal', reviewers: [] },
      { kind: 'add-absence', reviewer: 'rev-maya', from: '2027-01-11', to: '2027-01-12', note: 'Day off' },
      { kind: 'move-absence', absence: 'abs-1', from: '2027-01-08', to: '2027-01-08' },
      { kind: 'remove-absence', absence: 'abs-2' },
      { kind: 'add-holiday', date: '2027-01-26', name: 'Offsite' },
      { kind: 'remove-holiday', holiday: 'hol-1' },
      { kind: 'set-steps', request: '10120', steps: [{ team: 'team-security', days: 2, reviewer: null }] },
      { kind: 'set-days-remaining', request: '10101', step: 0, days: 1 },
      { kind: 'set-promised-date', request: '10101', promisedDate: '2027-01-07' },
      { kind: 'set-leads', accountIds: ['acct-lead'] },
      { kind: 'set-queue-jql', jql: 'project = DESK' },
      // Fay is the only Finance reviewer: removing her leaves Finance steps with nobody, which is "no date", not an error.
      { kind: 'remove-reviewer', reviewer: 'rev-fay' },
    ];
    expect(new Set(edits.map((edit) => edit.kind)).size).toBe(16);
    for (const edit of edits) {
      const sent =
        edit.kind === 'order-reviewers'
          ? { ...edit, reviewers: fake.control.deskInput().reviewers.filter((reviewer) => reviewer.team === 'team-legal').map((reviewer) => reviewer.id).reverse() }
          : edit;
      expect(await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [sent] }), edit.kind).toMatchObject({ ok: true });
      expect(() => schedule(fake.control.deskInput()), edit.kind).not.toThrow();
    }
  });
});

describe('L1-4: a retry ID stands for one choice', () => {
  it('replays the same choice, refuses a different one, and keys replays per desk', async () => {
    const fake = createFakeBackend();
    const preview = await compareRush(fake);
    const [top, , defer] = preview.offers;
    const first = await accept(fake, preview, top, 'retry-a');
    if (!first.ok) throw new Error(first.error.message);
    expect(await accept(fake, preview, top, 'retry-a')).toMatchObject({ ok: true, data: { replayed: true } });
    // Same retry ID, a different offer or a different reason: refused, not "replayed".
    expect(await accept(fake, preview, defer, 'retry-a')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await accept(fake, preview, top, 'retry-a', 'Another reason')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(
      await fake.invoke('acceptOffer', { previewId: 'made-up', offerId: 'made-up', position: 0, reason: 'x', reasonCategory: 'other', retryId: 'retry-a' }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(SCHEMA.desk_revisions.columns).toHaveProperty('retry_hash');
    expect(SCHEMA.desk_revisions.unique).toEqual([['desk_id', 'retry_id']]);
  });
});

describe('L1-5: the losing accept gets an answer it can use', () => {
  it('a second lead accepting the same rush learns it is already decided, and sees the decision', async () => {
    const fake = createFakeBackend();
    const first = await compareRush(fake);
    const second = await compareRush(fake);
    const won = await accept(fake, first, first.offers[0], 'retry-1');
    if (!won.ok) throw new Error(won.error.message);
    const lost = await accept(fake, second, second.offers[1], 'retry-2');
    if (lost.ok || lost.error.code !== 'STALE') throw new Error('expected STALE');
    expect(lost.error.details).toMatchObject({ kind: 'already-decided', decision: { decisionId: won.data.decision.decisionId } });
  });

  it('a rush request resolved in Jira before accept is unavailable, not INVALID_INPUT', async () => {
    const fake = createFakeBackend();
    const preview = await compareRush(fake);
    fake.control.resolveInJira(preview.rushRequestId);
    const result = await accept(fake, preview, preview.offers[0], 'retry-1');
    if (result.ok || result.error.code !== 'STALE') throw new Error('expected STALE');
    expect(result.error.details.kind).toBe('unavailable');
  });
});

describe('L1-6: accept re-reads Jira and recomputes the fingerprint', () => {
  it('a change to an unplaced ticket does not make the preview stale', async () => {
    const fake = createFakeBackend();
    const preview = await compareRush(fake);
    expect(preview.observedAt).toEqual(expect.any(String));
    fake.control.changePromiseInJira(await idOf(fake, SAMPLE.incompleteKey), '2027-02-01');
    expect(await accept(fake, preview, preview.offers[0], 'retry-1')).toMatchObject({ ok: true });
  });

  it.each([
    ['request-changed', (fake: FakeBackend, globex: string) => fake.control.changePromiseInJira(globex, THURSDAY)],
    ['date-moved', (fake: FakeBackend) => fake.control.moveClock(1)],
  ] as const)('%s makes it stale, with that change named', async (kind, change) => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const preview = await compareRush(fake);
    change(fake, globexId);
    const result = await accept(fake, preview, preview.offers[0], 'retry-1');
    if (result.ok || result.error.code !== 'STALE' || result.error.details.kind !== 'changed') throw new Error('expected STALE changed');
    expect(result.error.details.changes.map((entry) => entry.kind)).toContain(kind);
  });

  it('request-arrived: a resolved request reopened in Jira comes back and makes it stale', async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    fake.control.resolveInJira(globexId);
    const preview = await compareRush(fake);
    fake.control.reopenInJira(globexId);
    const result = await accept(fake, preview, preview.offers[0], 'retry-1');
    if (result.ok || result.error.code !== 'STALE' || result.error.details.kind !== 'changed') throw new Error('expected STALE changed');
    expect(result.error.details.changes).toContainEqual({ kind: 'request-arrived', request: globexId });
  });
});

describe('L1-7: the record on a request is never overwritten by an older decision', () => {
  it('a slow write from decision 1 lands after decision 2 and changes nothing', async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    fake.control.stallMirror(globexId);
    const preview = await compareRush(fake);
    const first = await accept(fake, preview, preview.offers[0], 'retry-1');
    if (!first.ok) throw new Error(first.error.message);
    expect(first.data.decision.mirror.find((entry) => entry.requestId === globexId)).toMatchObject({ property: 'pending' });
    expect(fake.control.propertyOf(globexId)).toBeNull();

    // Decision 2 writes to Globex at once, while decision 1's write is still held.
    fake.control.resumeMirror(globexId);
    const second = await globexLast(fake, 'Hold Globex.');
    if (!second.ok || !second.data.decision) throw new Error('expected a reorder decision');
    expect(fake.control.propertyOf(globexId)).toMatchObject({ decisionId: second.data.decision.decisionId });

    // Decision 1's write arrives late: Jira keeps decision 2.
    fake.control.releaseMirrors();
    expect(fake.control.propertyOf(globexId)).toMatchObject({ decisionId: second.data.decision.decisionId });
    const reread = await fake.invoke('getDecision', { decisionId: first.data.decision.decisionId });
    if (!reread.ok) throw new Error(reread.error.message);
    expect(reread.data.mirror.find((entry) => entry.requestId === globexId)).toMatchObject({ property: 'done' });
  });

  it('a failed write shows as failed on the record', async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    fake.control.failMirror(globexId);
    const preview = await compareRush(fake);
    const result = await accept(fake, preview, preview.offers[0], 'retry-1');
    if (!result.ok) throw new Error(result.error.message);
    expect(result.data.decision.mirror.find((entry) => entry.requestId === globexId)).toMatchObject({
      property: 'failed',
      problem: expect.any(String),
    });
  });
});

describe('L1-8: the portal shows the date expected now', () => {
  it("after Maya's day off moves to Friday, Globex's requester reads Wednesday, not the Thursday from decision time", async () => {
    const fake = createFakeBackend();
    const preview = await compareRush(fake);
    const accepted = await accept(fake, preview, preview.offers[0], 'retry-1');
    if (!accepted.ok) throw new Error(accepted.error.message);
    const settings = await fake.invoke('getDeskSettings', { deskId: SAMPLE.deskId });
    if (!settings.ok) throw new Error(settings.error.message);
    const dayOff = settings.data.absences.find((absence) => absence.reviewer === SAMPLE.maya && absence.from === SAMPLE.mayaDayOff);
    await fake.invoke('editDesk', {
      deskId: SAMPLE.deskId,
      edits: [{ kind: 'move-absence', absence: dayOff?.id ?? '', from: SAMPLE.mayaMovedTo, to: SAMPLE.mayaMovedTo }],
    });
    fake.control.setRole('requester');
    expect(await fake.invoke('getPortalPromise', { requestKey: SAMPLE.globexKey })).toEqual({
      ok: true,
      data: {
        state: 'promised',
        promisedDate: WEDNESDAY,
        expectedFinish: WEDNESDAY,
        expected: 'on-time',
        moved: { on: MONDAY, reasonCategory: 'leadership-priority' },
      },
    });
  });
});

describe('L1-9 and L1-11: the storage description', () => {
  it('the current revision is never a second copy, and confidence keeps its fraction', () => {
    expect(SCHEMA.desks.columns).not.toHaveProperty('version');
    expect(SCHEMA.desks.columns).toHaveProperty('projected_revision');
    expect(SCHEMA.proposals.columns).not.toHaveProperty('confidence');
    expect(SCHEMA.proposals.columns).toHaveProperty('confidence_pct');
    expect(SCHEMA.previews.columns).toHaveProperty('observed_at');
    expect(SCHEMA.mirror_status.columns).toHaveProperty('desk_revision');
  });
});

describe('L1-10: a proposed step never carries invented evidence', () => {
  it('refuses a quote that is not in the text it names, and keeps a real one', async () => {
    const fake = createFakeBackend();
    expect(
      await fake.action('propose-steps', {
        requestKey: SAMPLE.incompleteKey,
        steps: JSON.stringify([{ team: 'Security', days: 2, quote: 'Security said three weeks' }]),
      }),
    ).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(
      await fake.action('propose-steps', {
        requestKey: SAMPLE.incompleteKey,
        steps: JSON.stringify([{ team: 'Legal', days: 1, quote: 'Security to review', commentId: '20001' }]),
      }),
    ).toMatchObject({ error: { code: 'INVALID_INPUT' } });
    expect(
      await fake.action('propose-steps', {
        requestKey: SAMPLE.incompleteKey,
        steps: JSON.stringify([{ team: 'Legal', days: 1, reviewer: 'Ana', quote: 'has to be Ana', commentId: '20001' }]),
      }),
    ).toMatchObject({ status: 'pending' });
    const panel = await fake.invoke('getRequestPanel', { requestId: await idOf(fake, SAMPLE.incompleteKey) });
    if (!panel.ok) throw new Error(panel.error.message);
    const [citation] = panel.data.proposal?.steps[0].citations ?? [];
    expect(citation).toMatchObject({ source: { kind: 'comment', commentId: '20001' }, text: 'has to be Ana' });
    expect(citation.start).toBeGreaterThan(0);
  });
});

describe('L1-12: every declared error can be produced, so every screen can be built for it', () => {
  it('NOT_VISIBLE, TOO_LARGE, INCOMPLETE on accept, a failed seed step, NOT_CONFIGURED, and FAILED from a throw', async () => {
    const fake = createFakeBackend({ role: 'admin' });
    const globexId = await idOf(fake, SAMPLE.globexKey);
    fake.control.hideRequest(globexId);
    expect(await fake.invoke('getRequestPanel', { requestId: globexId })).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(await fake.action('explain-date', { requestKey: SAMPLE.globexKey })).toMatchObject({ error: { code: 'NOT_VISIBLE' } });

    fake.control.setTooLarge(true);
    expect(await fake.invoke('getDesk', { projectId: SAMPLE.projectId })).toMatchObject({ ok: false, error: { code: 'TOO_LARGE' } });
    expect(await fake.action('list-desk', { spaceKey: SAMPLE.projectKey })).toMatchObject({ error: { code: 'TOO_LARGE' } });
    fake.control.setTooLarge(false);

    // The rush loses its steps after the preview: accept can't plan it.
    const preview = await compareRush(fake);
    await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [{ kind: 'set-steps', request: preview.rushRequestId, steps: [] }] });
    expect(await accept(fake, preview, preview.offers[0], 'retry-1')).toMatchObject({ ok: false, error: { code: 'INCOMPLETE' } });

    const empty = createFakeBackend({ role: 'admin', noDesk: true });
    empty.control.failSeedStep('requests');
    let state = await empty.invoke('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } });
    for (let guard = 0; state.ok && !state.data.steps.some((step) => step.status === 'failed') && guard < 10; guard += 1) {
      state = await empty.invoke('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } });
    }
    expect(state).toMatchObject({ ok: true, data: { done: false, nextStep: 'requests' } });
    if (state.ok) expect(state.data.steps.find((step) => step.name === 'requests')).toMatchObject({ status: 'failed', problem: expect.any(String) });
    // A new run ID resumes the unfinished run instead of starting over (review L1-16).
    expect(await empty.invoke('seedSampleDesk', { runId: 'run-2', space: { kind: 'create' } })).toMatchObject({ ok: true, data: { runId: 'run-1' } });

    for (const reply of [
      await empty.invoke('getDecision', { decisionId: 'decision-1' }),
      await empty.invoke('confirmProposal', { proposalId: 'proposal-1' }),
      await empty.invoke('rejectProposal', { proposalId: 'proposal-1' }),
    ]) {
      expect(reply).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED' } });
    }
    expect(await createFakeBackend({ noDesk: true }).action('get-decision', { requestKey: SAMPLE.globexKey })).toMatchObject({
      error: { code: 'NOT_CONFIGURED' },
    });

    fake.control.failNextTool('list-desk', 'FAILED');
    expect(await fake.action('list-desk', { spaceKey: SAMPLE.projectKey })).toMatchObject({ error: { code: 'FAILED' } });
    // A handler that throws answers FAILED, not INVALID_INPUT and not a crash.
    expect(await (fake.invoke as (name: string, payload: unknown) => Promise<unknown>)('getDayGrid', null)).toMatchObject({
      ok: false,
      error: { code: 'FAILED' },
    });
  });
});

describe('the dates the story relies on still hold', () => {
  it('Globex: Tuesday today, Thursday with the rush at the top', async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const preview = await compareRush(fake);
    expect(preview.offers[0].impacts.find((impact) => impact.request === globexId)).toMatchObject({ finishBefore: TUESDAY, finishAfter: THURSDAY });
  });
});

describe("Codex's re-check of 12 Dec (docs/reviews/wave1-review.md, re-check)", () => {
  const addTuesday: DeskEdit = { kind: 'add-absence', reviewer: SAMPLE.maya, from: TUESDAY, to: TUESDAY, note: 'cover' };
  const absences = async (fake: FakeBackend) => {
    const settings = await fake.invoke('getDeskSettings', { deskId: SAMPLE.deskId });
    if (!settings.ok) throw new Error(settings.error.message);
    return settings.data.absences;
  };

  it('1. a new absence never takes the ID of a saved one, so "add one, remove abs-1" previews what really moves', async () => {
    const plain = createFakeBackend();
    const added = await plain.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [addTuesday] });
    if (!added.ok) throw new Error(added.error.message);
    expect((await absences(plain)).filter((absence) => absence.id === added.data.createdIds[0])).toHaveLength(1);

    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const preview = await fake.invoke('compareOffers', {
      requestId: await idOf(fake, SAMPLE.rushKey),
      placements: [{ kind: 'defer' }],
      whatIf: [addTuesday as never, { kind: 'remove-absence', absence: 'abs-1' }],
    });
    if (!preview.ok) throw new Error(preview.error.message);
    const [defer] = preview.data.offers;
    // Maya is away Tuesday and back Wednesday: in the preview Globex finishes Wednesday.
    expect(defer.impacts.find((impact) => impact.request === globexId)).toMatchObject({ finishBefore: TUESDAY, finishAfter: WEDNESDAY });
    // A simulation only (Astra final review, A1): accept refuses it. Saved through desk settings, the same edits move Globex for real.
    expect(await accept(fake, preview.data, defer, 'retry-1')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const saved = await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [addTuesday, { kind: 'remove-absence', absence: 'abs-1' }] });
    if (!saved.ok) throw new Error(saved.error.message);
    const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
    if (!desk.ok) throw new Error(desk.error.message);
    expect(desk.data.requests.find((row) => row.requestId === globexId)?.earliestFinish).toBe(WEDNESDAY);
  });

  it('2. edits that cannot all apply are refused whole, and the calendar is untouched', async () => {
    const fake = createFakeBackend();
    const before = await absences(fake);
    const result = await fake.invoke('compareOffers', {
      requestId: await idOf(fake, SAMPLE.rushKey),
      placements: [{ kind: 'defer' }],
      whatIf: [{ kind: 'remove-absence', absence: 'abs-1' }, addTuesday as never, { kind: 'move-absence', absence: 'abs-1', from: THURSDAY, to: THURSDAY }],
    });
    expect(result).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const same = await fake.invoke('editDesk', {
      deskId: SAMPLE.deskId,
      edits: [{ kind: 'remove-absence', absence: 'abs-1' }, { kind: 'move-absence', absence: 'abs-1', from: THURSDAY, to: THURSDAY }],
    });
    expect(same).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await absences(fake)).toEqual(before);
    expect(fake.control.revision()).toBe(1);
  });

  it("3. changing the caller's what-if list after compare changes nothing", async () => {
    const fake = createFakeBackend();
    const whatIf = [{ ...addTuesday }] as [Extract<DeskEdit, { kind: 'add-absence' }>];
    const preview = await fake.invoke('compareOffers', { requestId: await idOf(fake, SAMPLE.rushKey), placements: [{ kind: 'defer' }], whatIf });
    if (!preview.ok) throw new Error(preview.error.message);
    whatIf[0].from = '2027-01-11';
    whatIf[0].to = '2027-01-11';
    expect(preview.data.whatIf).toEqual([addTuesday]);
    // Still a simulation only: nothing of it reaches the calendar (Astra final review, A1).
    expect(await accept(fake, preview.data, preview.data.offers[0], 'retry-1')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect((await absences(fake)).some((absence) => absence.reviewer === SAMPLE.maya && (absence.from === TUESDAY || absence.from === '2027-01-11'))).toBe(false);
  });

  it('4. a long absence keeps every one of its days', async () => {
    const fake = createFakeBackend();
    await fake.invoke('editDesk', {
      deskId: SAMPLE.deskId,
      edits: [{ kind: 'add-absence', reviewer: SAMPLE.maya, from: '2025-12-01', to: '2027-01-31', note: 'Long leave' }],
    });
    const grid = await fake.invoke('getDayGrid', { deskId: SAMPLE.deskId, days: 15 });
    if (!grid.ok) throw new Error(grid.error.message);
    const maya = grid.data.rows.find((row) => row.reviewer === SAMPLE.maya);
    expect(maya?.cells.filter((cell) => cell.kind === 'work')).toEqual([]);
    expect(fake.control.deskInput().absences.filter((absence) => absence.reviewer === SAMPLE.maya && absence.date === MONDAY)).toHaveLength(1);
  });

  it('5. an accept with a field missing is refused, never replayed', async () => {
    const fake = createFakeBackend();
    const preview = await compareRush(fake);
    const defer = preview.offers[2];
    expect(await accept(fake, preview, defer, 'retry-1')).toMatchObject({ ok: true });
    const body = { previewId: preview.previewId, offerId: defer.offerId, reason: "The CEO's office can't wait.", reasonCategory: 'leadership-priority', retryId: 'retry-1' };
    expect(await (fake.invoke as (name: string, payload: unknown) => Promise<unknown>)('acceptOffer', body)).toMatchObject({
      ok: false,
      error: { code: 'INVALID_INPUT' },
    });
  });

  it('6. confirming a proposal checks its steps like any other edit', async () => {
    const fake = createFakeBackend();
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const proposal = await fake.invoke('proposeSteps', { requestId: globexId, source: 'parser' });
    if (!proposal.ok) throw new Error(proposal.error.message);
    expect(
      await fake.invoke('confirmProposal', { proposalId: proposal.data.id, steps: [{ team: 'team-retired', days: 1, reviewer: null }] }),
    ).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(() => schedule(fake.control.deskInput())).not.toThrow();
    expect(fake.control.revision()).toBe(1);
  });

  it('7. syncing a change to an unplaced request does not make a comparison stale', async () => {
    const fake = createFakeBackend();
    const preview = await compareRush(fake);
    fake.control.changePromiseInJira(await idOf(fake, SAMPLE.incompleteKey), '2027-02-01');
    expect(await fake.invoke('syncDesk', { deskId: SAMPLE.deskId })).toMatchObject({ ok: true });
    expect(await accept(fake, preview, preview.offers[0], 'retry-1')).toMatchObject({ ok: true });
  });

  it('8. a request whose date did not change gets no "moved" notice in the portal', async () => {
    const fake = createFakeBackend();
    // The steps change through the desk, then "not now" is accepted on the recorded inputs.
    const edited = await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [{ kind: 'set-steps', request: '10101', steps: [] }] });
    if (!edited.ok) throw new Error(edited.error.message);
    const preview = await fake.invoke('compareOffers', { requestId: await idOf(fake, SAMPLE.rushKey), placements: [{ kind: 'defer' }] });
    if (!preview.ok) throw new Error(preview.error.message);
    const accepted = await accept(fake, preview.data, preview.data.offers[0], 'retry-1');
    if (!accepted.ok) throw new Error(accepted.error.message);
    fake.control.setRole('requester');
    const portal = await fake.invoke('getPortalPromise', { requestKey: SAMPLE.globexKey });
    expect(portal).toMatchObject({ ok: true, data: { expectedFinish: TUESDAY, moved: null } });
  });

  it('9. a comment ID that is not text or a number is refused, not read as "the description"', () => {
    expect(parseProposedSteps('[{"team":"Security","days":2,"quote":"Security to review","commentId":false}]').ok).toBe(false);
    expect(parseProposedSteps('[{"team":"Security","days":2,"quote":"Security to review","commentId":""}]').ok).toBe(false);
    expect(parseProposedSteps('[{"team":"Security","days":2,"quote":"Security to review","commentId":null}]')).toMatchObject({ ok: true, value: [{ commentId: null }] });
  });
});
