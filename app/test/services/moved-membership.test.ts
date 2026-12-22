/**
 * Astra's third review, 3.5: a request resolved on desk A (kept there as done), then moved to desk
 * B's space and reopened, has two desk rows. Every lookup of "the request's desk" picks the one desk
 * that holds it open, so it is never reported missing, refused or shown without its promise.
 */
import { describe, expect, it } from 'vitest';
import type { Caller } from '../../shared';
import type { Row } from '../../shared/schema';
import { storeDesks, type RightsSource } from '../../src/services/access';
import { recordPromiseEvent } from '../../src/services/dashboard/ledger';
import { activeDeskOfIssue, deskOfIssue, memberRow } from '../../src/services/desk/membership';
import { intakeService } from '../../src/services/intake/service';
import { offersService } from '../../src/services/offers/service';
import { slotsService } from '../../src/services/slots/service';
import { desk, LEAD, setup, unwrap, type Setup } from './rush-fixture';

const OLD_DESK = 'desk-old';

/** Desk A, in another space, that still keeps `issueId` as done (it was resolved there before it moved). */
async function oldDeskKeepsDone(t: Setup, issueId: string, key: string) {
  const row: Row<'desks'> = {
    desk_id: OLD_DESK,
    project_id: '20000',
    project_key: 'OLD',
    queue_jql: 'project = OLD',
    clock_mode: 'real',
    frozen_today: null,
    policy_json: { timeZone: 'UTC' } as never,
    projected_revision: 3,
    anchor_date: '2027-01-01' as never,
    needs_sync: false,
    is_sample: false,
    leads_json: [],
    last_synced_at: null,
    created_at: '2027-01-01T00:00:00.000Z' as never,
  };
  await t.db.desks.insert(row);
  await t.db.requests.applyAt(3, { desk_id: OLD_DESK, issue_id: issueId, issue_key: key, title: 'Old row', state: 'done', promised_date: null, promise_source: null, inputs_confirmed: false, jira_updated: null });
}

describe("Astra's third review, 3.5: one active desk for a request that moved projects", () => {
  it('the lookup picks the desk that holds it open, over a done row elsewhere', async () => {
    const t = setup();
    const { deskId } = await desk(t);
    await oldDeskKeepsDone(t, '1001', 'DESK-1');
    expect(await deskOfIssue(t.db, '1001')).toBe(deskId);
    expect(await activeDeskOfIssue(t.db, '1001')).toBe(deskId);
    expect((await memberRow(t.db, { issueKey: 'DESK-1' }))?.row.desk_id).toBe(deskId);
    // The access check finds the one desk, so the request panel and the lead's actions work there.
    expect((await storeDesks(t.db).ofRequest('1001'))?.deskId).toBe(deskId);
  });

  it('a request open on two desks at once is still ambiguous: no desk', async () => {
    const t = setup();
    await desk(t);
    await oldDeskKeepsDone(t, '1001', 'DESK-1');
    await t.db.requests.applyAt(4, { desk_id: OLD_DESK, issue_id: '1001', issue_key: 'DESK-1', title: 'Old row', state: 'open', promised_date: null, promise_source: null, inputs_confirmed: false, jira_updated: null });
    expect(await deskOfIssue(t.db, '1001')).toBeNull();
    expect(await storeDesks(t.db).ofRequest('1001')).toBeNull();
  });

  it('only a done row: that desk for the record, but no active desk', async () => {
    const t = setup();
    await oldDeskKeepsDone(t, '4242', 'OLD-1');
    expect(await deskOfIssue(t.db, '4242')).toBe(OLD_DESK);
    expect(await activeDeskOfIssue(t.db, '4242')).toBeNull();
  });

  it('compare offers finds the rush on its new desk instead of reporting it missing', async () => {
    const t = setup();
    await desk(t);
    await oldDeskKeepsDone(t, '1009', 'DESK-9');
    const base = { tables: t.deps.tables, jira: t.deps.jira, now: t.deps.now, newId: t.deps.newId };
    const compared = await offersService(base).compareOffers!({ requestId: '1009', placements: [{ kind: 'top' }] }, LEAD);
    expect(compared.ok).toBe(true);
  });

  it("the customer's date list finds the request's desk instead of saying it is on none", async () => {
    const t = setup();
    await desk(t);
    await oldDeskKeepsDone(t, '1009', 'DESK-9');
    t.jira.on('GET', /\/rest\/servicedeskapi\/request\/DESK-9$/, () => ({ status: 200, body: { issueId: '1009', issueKey: 'DESK-9', reporter: { accountId: 'cust-1' } } }));
    const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => true };
    const customer: Caller = { accountId: 'cust-1', accountType: 'customer', extension: { request: { key: 'DESK-9' } } };
    const reply = unwrap(await slotsService({ tables: t.deps.tables, jira: t.deps.jira, now: t.deps.now, newId: t.deps.newId, rights }).getSlotOffers({ requestKey: 'DESK-9' }, customer));
    expect(reply.state).toBe('offers');
  });

  it("'Suggest steps' works on the request's new desk instead of saying it is on none", async () => {
    const t = setup();
    const { deskId } = await desk(t);
    await oldDeskKeepsDone(t, '1001', 'DESK-1');
    const intake = intakeService({ tables: t.deps.tables, jira: t.deps.jira, now: t.deps.now, newId: t.deps.newId });
    const proposed = unwrap(await intake.proposeSteps!({ requestId: '1001', source: 'parser' }, LEAD));
    expect((await t.db.proposals.find({ proposal_id: proposed.id }, { limit: 1 }))[0].desk_id).toBe(deskId);
  });

  it("a reopening on the new desk leaves the old desk's record of when it resolved the request alone", async () => {
    const t = setup();
    const { deskId } = await desk(t);
    await oldDeskKeepsDone(t, '1001', 'DESK-1');
    const kept = { desk_id: OLD_DESK, issue_id: '1001', first_promised: '2026-12-20' as never, resolved_on: '2026-12-18' as never, updated_at: '2026-12-18T10:00:00.000Z' as never };
    await t.db.promise_ledger.insert(kept);
    const reopened = { eventType: 'avi:jira:updated:issue', issue: { id: '1001' }, changelog: { items: [{ field: 'resolution', fieldId: 'resolution', from: '10000', to: null }] } };
    await recordPromiseEvent({ tables: t.db, jira: t.deps.jira, now: t.deps.now }, reopened);
    expect((await t.db.promise_ledger.find({ desk_id: OLD_DESK, issue_id: '1001' }, { limit: 1 }))[0].resolved_on).toBe('2026-12-18');
    // The desk that holds it open records the reopening as before.
    expect((await t.db.promise_ledger.find({ desk_id: deskId, issue_id: '1001' }, { limit: 1 }))[0]?.resolved_on ?? null).toBeNull();
  });
});
