/**
 * Offers and accept (plan T-205) on the in-memory store and a fake Jira, built to docs/spikes/T-005.md.
 * Verify: `npm test -- offers-service`.
 */
import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import { SIMULATION_WORDS, type ComparePreview } from '../../shared/offers';
import type { Row } from '../../shared/schema';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { deskService } from '../../src/services/desk/service';
import { appendRevision, loadDesk, REVISION_BYTE_BUDGET, rowBytes } from '../../src/services/desk/store';
import { offersService, reusingRanking } from '../../src/services/offers/service';
import { createFakeJira } from '../mocks/fake-jira';
import { createMemoryTables, type MemoryTables } from '../mocks/memory-tables';

const SPACE = '10000';
const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };
const OTHER_LEAD: Caller = { accountId: 'lead-2', accountType: 'licensed', extension: { project: { id: SPACE } } };

interface Issue {
  id: string;
  key: string;
  summary: string;
  duedate: string | null;
}

function setup() {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const inJira: Issue[] = [];
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, () => ({
    status: 200,
    body: { issues: inJira.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true },
  }));
  jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: LEAD.accountId, displayName: 'Dana Lead' } });
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [] } });
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => false };
  const clock = { now: Date.parse('2027-01-04T09:00:00.000Z') };
  let ids = 0;
  const deps = {
    tables: db,
    jira: jiraClient(jira, { sleep: async () => undefined }),
    now: () => new Date((clock.now += 1000)).toISOString(),
    newId: (prefix: string) => `${prefix}-${(ids += 1)}`,
  };
  const services = { ...deskService({ ...deps, rights }), ...offersService(deps) };
  const call = async <K extends ResolverName>(name: K, request: unknown, caller: Caller = LEAD): Promise<ResultOf<K>> => {
    const service = services[name] as ((request: unknown, caller: Caller) => Promise<ResultOf<K>>) | undefined;
    if (!service) throw new Error(`no service ${name}`);
    return service(request, caller);
  };
  return { db, inJira, clock, call };
}

type Setup = ReturnType<typeof setup>;

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

/**
 * One team of one reviewer (Ana); two placed requests of one day each, promised for Tuesday and
 * Wednesday; and a rush of one day waiting for a place. `extra` adds more placed requests.
 */
async function desk(t: Setup, extra = 0) {
  t.inJira.push({ id: '1001', key: 'DESK-1', summary: 'Globex DPA', duedate: '2027-01-05' });
  t.inJira.push({ id: '1002', key: 'DESK-2', summary: 'Initech SOW', duedate: '2027-01-06' });
  const more = Array.from({ length: extra }, (_, index) => `2${String(index).padStart(3, '0')}`);
  for (const id of more) t.inJira.push({ id, key: `DESK-${id}`, summary: `Request ${id} ${'x'.repeat(80)}`, duedate: '2027-06-01' });
  t.inJira.push({ id: '1009', key: 'DESK-9', summary: 'RUSH: Acquisition NDA', duedate: '2027-01-05' });
  const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
  unwrap(await t.call('syncDesk', { deskId }));
  const made = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }, { kind: 'add-reviewer', team: 'team-2', displayName: 'Ana', accountId: null }] }));
  const [team, ana] = made.createdIds as string[];
  const placed = ['1001', '1002', ...more];
  unwrap(await t.call('editDesk', { deskId, edits: [...placed, '1009'].map((id) => ({ kind: 'set-steps', request: id, steps: [{ team, days: 1, reviewer: null }] })) }));
  for (const id of placed) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
  return { deskId, team, ana };
}

const compare = async (t: Setup, extra: Record<string, unknown> = {}): Promise<ComparePreview> => unwrap(await t.call('compareOffers', { requestId: '1009', ...extra }));

const accept = (t: Setup, preview: ComparePreview, offerIndex: number, retryId: string, caller: Caller = LEAD, reason = 'Board meeting') =>
  t.call(
    'acceptOffer',
    {
      previewId: preview.previewId,
      offerId: preview.offers[offerIndex].offerId,
      position: preview.offers[offerIndex].position,
      reason,
      reasonCategory: 'leadership-priority',
      retryId,
    },
    caller,
  );

const decisionRows = (db: MemoryTables) => db.dump('desk_revisions').filter((row) => row.decision_json !== null);

describe('compare', () => {
  it("reads Jira afresh and offers the top, the highest safe place, the fairest place and not now, against today's saved desk", async () => {
    const t = setup();
    await desk(t);
    const preview = await compare(t);
    expect(preview.offers.map((offer) => [offer.placement.kind, offer.outcome])).toEqual([
      ['top', 'placed'],
      ['no-new-missed-promises', 'placed'],
      ['fairest', 'placed'],
      ['defer', 'deferred'],
    ]);
    // Only the fairest offer carries the ranking: one score for each of the three places.
    expect(preview.offers.map((offer) => offer.fairest?.scores.length ?? null)).toEqual([null, null, 3, null]);
    expect(preview.offers[2].position).toBe(preview.offers[2].fairest?.position);
    // At the top, the rush takes Ana's Monday and both placed requests move one day.
    expect(preview.offers[0]).toMatchObject({ position: 0, rush: { earliestFinish: '2027-01-04' } });
    expect(preview.offers[0].impacts.map((impact) => impact.request)).toEqual(['1001', '1002']);
    expect(preview.baseline.map((row) => row.earliestFinish)).toEqual(['2027-01-04', '2027-01-05']);
    expect(t.db.dump('previews')).toHaveLength(1);
  });

  it('with what-if edits, the fairest place is worked out once and reused for what the rush alone costs (review of F, MUST 2)', () => {
    const offers = [
      { id: 'offer-1', placement: { kind: 'top' as const } },
      { id: 'offer-2', placement: { kind: 'fairest' as const } },
      { id: 'offer-3', placement: { kind: 'defer' as const } },
    ];
    const positions = { offers: [{ position: 0 }, { position: 2 }, { position: null }] };
    expect(reusingRanking(offers, positions)).toEqual([
      { id: 'offer-1', placement: { kind: 'top' } },
      { id: 'offer-2', placement: { kind: 'position', index: 2 } },
      { id: 'offer-3', placement: { kind: 'defer' } },
    ]);
  });

  it('accept and explain use the place the preview showed, never a fresh scan (review of F, last round, 3)', async () => {
    const t = setup();
    await desk(t);
    const preview = await compare(t, { placements: [{ kind: 'fairest' }, { kind: 'no-new-missed-promises' }] });
    const [row] = t.db.dump('previews');
    // The places found are kept with the preview.
    expect(row.placements_json).toEqual([
      { kind: 'fairest', at: preview.offers[0].position },
      { kind: 'no-new-missed-promises', at: preview.offers[1].position },
    ]);
    // Say the scan had stopped at its time limit with the bottom as the best so far: that is the place on screen.
    await t.db.previews.update({ preview_id: (row as { preview_id: string }).preview_id }, { placements_json: [{ kind: 'fairest', at: 2 }, { kind: 'no-new-missed-promises', at: 2 }] });
    const why = unwrap(await t.call('explainDate', { requestId: '1009', preview: { previewId: preview.previewId, offerId: preview.offers[0].offerId } }));
    expect(why.explanation.position).toBe(2);
    const accepted = unwrap(
      await t.call('acceptOffer', { previewId: preview.previewId, offerId: preview.offers[0].offerId, position: 2, reason: 'Board meeting', reasonCategory: 'leadership-priority', retryId: 'r-at' }),
    );
    // The record names the offer as the lead saw it, without the kept place inside it.
    expect(accepted.decision.chosen).toEqual({ placement: { kind: 'fairest' }, outcome: 'placed', position: 2 });
  });

  it('refuses a rush without sizes, an unknown request and one already placed', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'set-steps', request: '1009', steps: [] }] }));
    expect(await t.call('compareOffers', { requestId: '1009' })).toMatchObject({ ok: false, error: { code: 'INCOMPLETE' } });
    expect(await t.call('compareOffers', { requestId: 'nope' })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await t.call('compareOffers', { requestId: '1001' })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it('what-if edits are tried in the comparison only, with what the rush alone costs given them', async () => {
    const t = setup();
    const { deskId, ana } = await desk(t);
    const preview = await compare(t, { whatIf: [{ kind: 'add-absence', reviewer: ana, from: '2027-01-04', to: '2027-01-04', note: null }] });
    expect(preview.offers[0].rushCostGivenWhatIf).not.toBeNull();
    const saved = await loadDesk(t.db, { deskId });
    if (saved.kind !== 'desk') throw new Error('no desk');
    expect(saved.state.absences).toEqual([]);
  });
});

describe('accept', () => {
  it('records the decision in one insert: the place, the record, the Jira writes owed; the desk shows it', async () => {
    const t = setup();
    await desk(t);
    const preview = await compare(t);
    const before = t.db.dump('desk_revisions').length;
    const data = unwrap(await accept(t, preview, 0, 'retry-1'));
    expect(t.db.dump('desk_revisions')).toHaveLength(before + 1);
    expect(data).toMatchObject({
      replayed: false,
      decision: { kind: 'accept', reason: 'Board meeting', approvedBy: { displayName: 'Dana Lead' }, rush: { key: 'DESK-9' }, chosen: { position: 0 } },
    });
    expect(data.decision.impacts.map((impact) => impact.key)).toEqual(['DESK-1', 'DESK-2']);
    expect(data.decision.mirror.map((entry) => [entry.requestId, entry.property])).toEqual([
      ['1009', 'pending'],
      ['1001', 'pending'],
      ['1002', 'pending'],
    ]);
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(view.requests.map((row) => row.key)).toEqual(['DESK-9', 'DESK-1', 'DESK-2']);
    expect(t.db.dump('decisions').map((row) => row.kind)).toEqual(['accept']);
  });

  it('acceptance: the same accept sent twice records one decision; a reused retry ID for a different choice is refused', async () => {
    const t = setup();
    await desk(t);
    const preview = await compare(t);
    const first = unwrap(await accept(t, preview, 0, 'retry-1'));
    const again = unwrap(await accept(t, preview, 0, 'retry-1'));
    expect(again).toMatchObject({ replayed: true, decision: { decisionId: first.decision.decisionId }, deskRevision: first.deskRevision });
    expect(decisionRows(t.db)).toHaveLength(1);
    expect(await accept(t, preview, 0, 'retry-1', LEAD, 'A different reason')).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
  });

  it("the record keeps how sure each date was: the rush request's and every moved request's (Astra's second review, 5.3)", async () => {
    const t = setup();
    await desk(t);
    const preview = await compare(t);
    const { decision } = unwrap(await accept(t, preview, 0, 'retry-certainty'));
    expect(decision.rush?.status).toBe(preview.offers[0].rush?.status);
    expect(decision.rush?.status).toBeDefined();
    expect(decision.impacts.length).toBeGreaterThan(0);
    for (const impact of decision.impacts) {
      expect(impact.statusAfter).toBe(preview.offers[0].impacts.find((shown) => shown.request === impact.requestId)?.statusAfter);
    }
  });

  it('a retry of an accept that already succeeded replays even after the desk and Jira moved on, never STALE (T-005 rule 2)', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const preview = await compare(t);
    const first = unwrap(await accept(t, preview, 0, 'retry-1'));
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-holiday', date: '2027-01-18', name: 'Company day' }] }));
    t.inJira.splice(0, 1);
    t.clock.now += 60 * 60_000;
    expect(unwrap(await accept(t, preview, 0, 'retry-1'))).toMatchObject({ replayed: true, decision: { decisionId: first.decision.decisionId } });
  });

  it('acceptance: two leads accepting at once: one succeeds, the other gets STALE', async () => {
    const t = setup();
    await desk(t);
    const preview = await compare(t);
    const [a, b] = await Promise.all([accept(t, preview, 0, 'retry-a', LEAD), accept(t, preview, 1, 'retry-b', OTHER_LEAD)]);
    expect([a, b].map((result) => (result.ok ? 'saved' : result.error.code)).sort()).toEqual(['STALE', 'saved']);
    const loser = [a, b].find((result) => !result.ok);
    expect(loser).toMatchObject({ error: { details: { kind: 'already-decided', decision: { decisionId: [a, b].find((result) => result.ok)?.data.decision.decisionId } } } });
    expect(decisionRows(t.db)).toHaveLength(1);
  });

  it('acceptance: preview, resolve a request in Jira, accept before any event: STALE with the new comparison', async () => {
    const t = setup();
    await desk(t);
    const preview = await compare(t);
    t.inJira.splice(
      t.inJira.findIndex((issue) => issue.id === '1001'),
      1,
    );
    const result = await accept(t, preview, 0, 'retry-1');
    expect(result).toMatchObject({ ok: false, error: { code: 'STALE', details: { kind: 'changed', changes: [{ kind: 'request-left', request: '1001' }] } } });
    if (result.ok) throw new Error('expected STALE');
    const details = result.error.details as { comparison: ComparePreview; chosenOfferId: string | null };
    expect(details.comparison.previewId).not.toBe(preview.previewId);
    expect(details.comparison.offers[0].impacts.map((impact) => impact.request)).toEqual(['1002']);
    expect(details.chosenOfferId).toBe(details.comparison.offers[0].offerId);
    expect(decisionRows(t.db)).toHaveLength(0);
    // Accepting the fresh comparison works.
    expect(await accept(t, details.comparison, 0, 'retry-2')).toMatchObject({ ok: true });
  });

  it('an old preview is refused as STALE (it expired); a rush resolved in Jira is unavailable', async () => {
    const t = setup();
    await desk(t);
    const preview = await compare(t);
    t.clock.now += 31 * 60_000;
    expect(await accept(t, preview, 0, 'retry-1')).toMatchObject({
      ok: false,
      error: { code: 'STALE', details: { kind: 'changed', changes: expect.arrayContaining([{ kind: 'preview-expired' }]) } },
    });
    const fresh = await compare(t);
    t.inJira.splice(
      t.inJira.findIndex((issue) => issue.id === '1009'),
      1,
    );
    expect(await accept(t, fresh, 0, 'retry-2')).toMatchObject({ ok: false, error: { code: 'STALE', details: { kind: 'unavailable' } } });
  });

  it('"not now" records the decision without a place', async () => {
    const t = setup();
    await desk(t);
    const preview = await compare(t);
    const data = unwrap(await accept(t, preview, preview.offers.findIndex((offer) => offer.placement.kind === 'defer'), 'retry-1'));
    expect(data.decision.chosen).toMatchObject({ outcome: 'deferred', position: null });
    expect(data.decision.inputEdits).toEqual([]);
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(view.unplaced.map((row) => row.key)).toEqual(['DESK-9']);
  });

  it('a preview with what-if edits is a simulation only: no offer of it is accepted, "not now" included, and nothing is saved (Astra final review, A1)', async () => {
    // Before this rule, accepting such a preview saved its what-if edits with the decision.
    const t = setup();
    const { deskId, ana } = await desk(t);
    const preview = await compare(t, { whatIf: [{ kind: 'add-absence', reviewer: ana, from: '2027-01-11', to: '2027-01-11', note: 'Training' }] });
    for (const [index] of preview.offers.entries()) {
      expect(await accept(t, preview, index, `retry-${index}`)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT', message: SIMULATION_WORDS } });
    }
    expect(decisionRows(t.db)).toEqual([]);
    const settings = unwrap(await t.call('getDeskSettings', { deskId }));
    expect(settings.absences).toEqual([]);
  });
});

describe('the T-005 rules for accept', () => {
  it('rule 3: a desk rebuilt from its revisions alone, accept included, has the same state and decision IDs', async () => {
    const t = setup();
    const { deskId, ana } = await desk(t);
    // A calendar change saved through desk settings, then an accept on the recorded calendar.
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-absence', reviewer: ana, from: '2027-01-11', to: '2027-01-11', note: null }] }));
    const preview = await compare(t);
    unwrap(await accept(t, preview, 0, 'retry-1'));
    const original = await loadDesk(t.db, { deskId });
    const fresh = createMemoryTables();
    await fresh.desks.insert({ ...(t.db.dump('desks')[0] as Row<'desks'>), projected_revision: 0, leads_json: [] });
    for (const row of t.db.dump('desk_revisions')) await fresh.desk_revisions.insert(row as Row<'desk_revisions'>);
    const rebuilt = await loadDesk(fresh, { deskId });
    if (original.kind !== 'desk' || rebuilt.kind !== 'desk') throw new Error('no desk');
    expect(rebuilt.state).toEqual(original.state);
    for (const table of ['decisions', 'decision_impacts', 'requests', 'absences', 'reviewers', 'teams'] as const) {
      const sorted = (db: MemoryTables) => JSON.stringify(db.dump(table).map((row) => JSON.stringify(row)).sort());
      expect(sorted(fresh), table).toBe(sorted(t.db));
    }
  });

  it('rule 3 across midnight: a desk rebuilt from its revisions alone moves its plan to the accept day exactly once', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    t.clock.now += 24 * 60 * 60_000;
    unwrap(await accept(t, await compare(t, { placements: [{ kind: 'top' }] }), 0, 'retry-1'));
    const original = await loadDesk(t.db, { deskId });
    if (original.kind !== 'desk') throw new Error('no desk');
    expect(original.state.anchorDate).toBe('2027-01-05');
    const monday = t.db.dump('desk_revisions').find((row) => row.revision === 1)?.anchor_date;
    expect(monday).toBe('2027-01-04');
    // From the revisions alone, starting from Monday's anchor.
    const fresh = createMemoryTables();
    await fresh.desks.insert({ ...(t.db.dump('desks')[0] as Row<'desks'>), projected_revision: 0, anchor_date: monday as Row<'desks'>['anchor_date'], leads_json: [] });
    for (const row of t.db.dump('desk_revisions')) await fresh.desk_revisions.insert(row as Row<'desk_revisions'>);
    const rebuilt = await loadDesk(fresh, { deskId });
    if (rebuilt.kind !== 'desk') throw new Error('no desk');
    expect(rebuilt.state).toEqual(original.state);
    // A catch-up cut off after writing the steps but before moving the cursor and anchor: running
    // it again must not take the days that passed off a second time.
    const last = original.state.revision;
    await t.db.desks.update({ desk_id: deskId }, { projected_revision: last - 1, anchor_date: monday as Row<'desks'>['anchor_date'] });
    const again = await loadDesk(t.db, { deskId });
    if (again.kind !== 'desk') throw new Error('no desk');
    expect(again.state.requests).toEqual(original.state.requests);
    expect(again.state.anchorDate).toBe('2027-01-05');
  });

  it('rule 1: two overlapping catch-ups over an accept end on the same state', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    unwrap(await accept(t, await compare(t), 0, 'retry-1'));
    await t.db.desks.update({ desk_id: deskId }, { projected_revision: 2 });
    const before = new Map(t.db.dump('requests').map((row) => [row.issue_id, Number(row.row_revision)]));
    const [a, b] = await Promise.all([loadDesk(t.db, { deskId }), loadDesk(t.db, { deskId })]);
    if (a.kind !== 'desk' || b.kind !== 'desk') throw new Error('no desk');
    expect(a.state).toEqual(b.state);
    expect(a.state.order[0]).toBe('1009');
    for (const row of t.db.dump('requests')) expect(Number(row.row_revision)).toBeGreaterThanOrEqual(before.get(row.issue_id) ?? 0);
  });

  it('rule 5: the whole accept insert for a 200-request desk fits the budget, and an oversized one is refused', async () => {
    const t = setup();
    await desk(t, 197);
    const preview = await compare(t, { placements: [{ kind: 'top' }] });
    const data = unwrap(await accept(t, preview, 0, 'retry-1'));
    const row = t.db.dump('desk_revisions').find((candidate) => candidate.revision === data.deskRevision);
    const bytes = rowBytes(row);
    expect(data.decision.impacts.length).toBeGreaterThan(150);
    expect(bytes).toBeLessThan(REVISION_BYTE_BUDGET);
    const huge = { ...data.decision, reason: 'x'.repeat(REVISION_BYTE_BUDGET) };
    expect(
      await appendRevision(t.db, {
        deskId: preview.deskId,
        revision: data.deskRevision + 1,
        change: { kind: 'reorder' },
        order: [],
        anchorDate: '2027-01-04',
        actor: 'x',
        now: '2027-01-04T09:00:00.000Z',
        decision: huge,
      }),
    ).toEqual({ kind: 'too-large' });
    console.log(`200-request accept insert: ${(bytes / 1024).toFixed(0)} KiB of ${(REVISION_BYTE_BUDGET / 1024).toFixed(0)} KiB`);
  }, 120_000);
});

describe('explainDate', () => {
  it("opens a date in today's plan and under one compared offer", async () => {
    const t = setup();
    await desk(t);
    const now = unwrap(await t.call('explainDate', { requestId: '1001' }));
    expect(now.explanation.finish).toBe('2027-01-04');
    const preview = await compare(t);
    const underTop = unwrap(await t.call('explainDate', { requestId: '1001', preview: { previewId: preview.previewId, offerId: preview.offers[0].offerId } }));
    expect(underTop.explanation.finish).toBe('2027-01-05');
    expect(await t.call('explainDate', { requestId: '1001', preview: { previewId: 'gone', offerId: 'offer-1' } })).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });
});

describe("coord's review of T-205", () => {
  it('(1) a date opened under an old comparison is refused once the desk has moved on: compare again', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    const preview = await compare(t);
    unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-holiday', date: '2027-01-05', name: 'Company day' }] }));
    expect(await t.call('explainDate', { requestId: '1001', preview: { previewId: preview.previewId, offerId: preview.offers[0].offerId } })).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND', message: "That comparison isn't available any more. Compare again." },
    });
  });

  it('(2) a late accept finds the other lead\'s decision without reading the desk\'s history row by row', async () => {
    const t = setup();
    await desk(t);
    const preview = await compare(t);
    unwrap(await accept(t, preview, 0, 'retry-a'));
    const scans: unknown[] = [];
    const find = t.db.desk_revisions.find;
    t.db.desk_revisions.find = async (where, options) => {
      if (options?.above) scans.push(options.above);
      return find(where, options);
    };
    expect(await accept(t, preview, 1, 'retry-b', OTHER_LEAD)).toMatchObject({ ok: false, error: { code: 'STALE', details: { kind: 'already-decided' } } });
    t.db.desk_revisions.find = find;
    expect(scans).toEqual([]);
  });

  it('(3) a retry ID over 64 characters, too many what-if edits, or a comparison too big to keep are refused', async () => {
    const t = setup();
    const { ana } = await desk(t);
    const preview = await compare(t);
    expect(await accept(t, preview, 0, 'r'.repeat(65))).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    const absence = (index: number, note: string | null) => ({ kind: 'add-absence', reviewer: ana, from: `2027-02-${String((index % 27) + 1).padStart(2, '0')}`, to: `2027-02-${String((index % 27) + 1).padStart(2, '0')}`, note });
    expect(await t.call('compareOffers', { requestId: '1009', whatIf: Array.from({ length: 51 }, (_, index) => absence(index, null)) })).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    expect(await t.call('compareOffers', { requestId: '1009', whatIf: [absence(0, 'x'.repeat(70_000))] })).toMatchObject({ ok: false, error: { code: 'TOO_LARGE' } });
    expect(t.db.dump('previews')).toHaveLength(1);
  });
});

describe('across midnight (final review, 4 #4: the plan moves to today before it changes)', () => {
  const DAY = 24 * 60 * 60_000;
  const rowsOf = async (t: Setup) => {
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    return Object.fromEntries(view.requests.map((row) => [row.requestId, { finish: row.earliestFinish, status: row.status }]));
  };

  it('a rush accepted at the top a day after the desk was made finishes that day after a reload; a reorder a day later still matches a fresh plan', async () => {
    const t = setup();
    // Monday: DESK-1 (Mon), DESK-2 (Tue), DESK-2000 (Wed), DESK-2001 (Thu), one day each, all Ana's.
    const { deskId } = await desk(t, 2);
    expect(Object.values(await rowsOf(t)).map((row) => row.finish)).toEqual(['2027-01-04', '2027-01-05', '2027-01-06', '2027-01-07']);

    // Tuesday: DESK-1 was done on Monday as planned. The rush goes to the top.
    t.clock.now += DAY;
    const preview = await compare(t, { placements: [{ kind: 'top' }] });
    expect(preview.effectiveDate).toBe('2027-01-05');
    const top = preview.offers[0];
    expect(top.rush?.earliestFinish).toBe('2027-01-05');
    const displaced = top.impacts.find((impact) => impact.request === '1002');
    expect(displaced?.finishAfter).toBe('2027-01-06');
    unwrap(await accept(t, preview, 0, 'retry-midnight'));

    // A reload shows exactly the preview: the rush finishes today, not "done" or with no date.
    const afterAccept = await rowsOf(t);
    expect(afterAccept['1009']).toEqual({ finish: '2027-01-05', status: expect.not.stringMatching(/^done$/) });
    expect(afterAccept['1002'].finish).toBe(displaced?.finishAfter);
    for (const impact of top.impacts) expect(afterAccept[impact.request].finish).toBe(impact.finishAfter);

    // The new anchor, the work left and the owners are saved with the accept itself.
    const acceptRow = decisionRows(t.db).at(-1);
    expect(acceptRow?.anchor_date).toBe('2027-01-05');
    expect(t.db.dump('desks')[0].anchor_date).toBe('2027-01-05');
    expect(t.db.dump('steps').find((step) => step.issue_id === '1001')?.days_remaining).toBe(0);

    // Wednesday: the rush and DESK-1 are done. DESK-2001 goes to the very top.
    t.clock.now += DAY;
    const before = await rowsOf(t);
    expect(before['1009'].status).toBe('done');
    expect(before['1002'].finish).toBe('2027-01-06');
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    const order = ['2001', '1009', '1001', '1002', '2000'];
    const moved = unwrap(await t.call('reorderRequests', { deskId, expectedRevision: view.desk.revision, order, reason: 'Board asked', reasonCategory: 'leadership-priority' }));
    // The reorder is measured on Wednesday's plan: DESK-2001 comes forward to today, the others slip
    // a day, and nothing is planned in the past.
    expect(moved.decision?.impacts.map((impact) => [impact.requestId, impact.finishBefore, impact.finishAfter])).toEqual([
      ['2001', '2027-01-08', '2027-01-06'],
      ['1002', '2027-01-06', '2027-01-07'],
      ['2000', '2027-01-07', '2027-01-08'],
    ]);
    // A fresh plan from Wednesday with the work left: DESK-2001 Wed, DESK-2 Thu, DESK-2000 Fri.
    const afterReorder = await rowsOf(t);
    expect(afterReorder['2001'].finish).toBe('2027-01-06');
    expect(afterReorder['1002'].finish).toBe('2027-01-07');
    expect(afterReorder['2000'].finish).toBe('2027-01-08');
    expect(afterReorder['1009'].status).toBe('done');
    expect(t.db.dump('desks')[0].anchor_date).toBe('2027-01-06');
  });

  it('an edit made a day later is saved against today, so days left typed today count from today', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    t.clock.now += DAY;
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect((await rowsOf(t))['1001'].status).toBe('done');
    // Tuesday: "Legal didn't get to Globex yesterday": DESK-1 still has a day left, from today.
    unwrap(await t.call('editDesk', { deskId, expectedRevision: view.desk.revision, edits: [{ kind: 'set-days-remaining', request: '1001', step: 0, days: 1 }] }));
    const rows = await rowsOf(t);
    expect(rows['1001']).toEqual({ finish: '2027-01-05', status: expect.not.stringMatching(/^done$/) });
    expect(rows['1002'].finish).toBe('2027-01-06');
    expect(t.db.dump('desks')[0].anchor_date).toBe('2027-01-05');
  });
});
