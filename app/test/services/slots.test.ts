/**
 * Wave 2, E: "Pick a date that keeps everyone's promise". Only the request's reporter gets dates or
 * may pick; a date is offered only if nobody else newly misses a promise and every date involved is
 * firm; a pick is checked again against the desk as it is then; one booking per request, the first
 * wins; the customer never moves the queue: a desk lead confirms.
 */
import { describe, expect, it } from 'vitest';
import type { Caller } from '../../shared';
import type { OfferResult } from '../../shared/scheduler';
import type { RightsSource } from '../../src/services/access';
import { loadDesk } from '../../src/services/desk/store';
import { checkPlacement, safeSlotDates, slotsService } from '../../src/services/slots/service';
import type { FakeCall } from '../mocks/fake-jira';
import { desk, LEAD, setup, SPACE, unwrap } from './rush-fixture';

const REPORTER = 'cust-1';
type T = ReturnType<typeof setup>;

const customer = (accountId: string, key = 'DESK-9'): Caller => ({ accountId, accountType: 'customer', extension: { request: { key } } });

/** JSM's customer request, as the calling customer sees it: only their own requests, with the reporter. */
function withPortal(t: T, reporters: Record<string, string> = { 'DESK-9': REPORTER, 'DESK-1': 'cust-2', 'DESK-2': 'cust-3' }) {
  t.jira.on('GET', /\/rest\/servicedeskapi\/request\/[A-Z]+-\d+$/, (call: FakeCall) => {
    const key = /request\/([A-Z]+-\d+)$/.exec(call.path)?.[1] ?? '';
    const issue = t.issues.find((candidate) => candidate.key === key);
    if (!issue || reporters[key] === undefined) return { status: 404 };
    return { status: 200, body: { issueId: issue.id, issueKey: key, reporter: { accountId: reporters[key] } } };
  });
}

function service(t: T) {
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => true };
  return slotsService({ tables: t.deps.tables, jira: t.deps.jira, now: t.deps.now, newId: t.deps.newId, rights });
}

const offersOf = async (t: T, as = REPORTER, key = 'DESK-9') => service(t).getSlotOffers({ requestKey: key }, customer(as, key));

describe("pick a date that keeps everyone's promise (wave 2, E)", () => {
  it('offers the reporter a few firm dates, as opaque single-use tokens, with nothing about anyone else', async () => {
    const t = setup();
    withPortal(t);
    await desk(t);
    const reply = unwrap(await offersOf(t));
    expect(reply.state).toBe('offers');
    if (reply.state !== 'offers') return;
    expect(reply.offers.length).toBeGreaterThan(0);
    expect(reply.offers.length).toBeLessThanOrEqual(4);
    for (const offer of reply.offers) {
      expect(offer.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(offer.token).toMatch(/^[A-Za-z0-9_-]{22,}$/);
    }
    expect(new Set(reply.offers.map((offer) => offer.token)).size).toBe(reply.offers.length);
    expect([...reply.offers.map((offer) => offer.date)].sort()).toEqual(reply.offers.map((offer) => offer.date));
    const text = JSON.stringify(reply);
    for (const other of ['DESK-1', 'DESK-2', 'Globex', 'Initech', 'Ana', 'position', 'place']) expect(text).not.toContain(other);
  });

  it('never offers a date that would make someone else newly miss a promise', async () => {
    const t = setup();
    withPortal(t);
    // DESK-1 is due Monday: taking DESK-9 first (finishing Monday) would make it late.
    t.issues.find((issue) => issue.id === '1001')!.duedate = '2027-01-04';
    await desk(t);
    const reply = unwrap(await offersOf(t));
    if (reply.state !== 'offers') throw new Error(reply.state);
    expect(reply.offers.map((offer) => offer.date)).not.toContain('2027-01-04');
  });

  it('a participant or anyone else who is not the reporter gets the same answer as for a request they cannot see', async () => {
    const t = setup();
    withPortal(t);
    await desk(t);
    const participant = await offersOf(t, 'cust-2');
    const missing = await service(t).getSlotOffers({ requestKey: 'NOPE-1' }, customer('cust-2', 'NOPE-1'));
    expect(participant).toEqual({ ok: false, error: expect.objectContaining({ code: 'NOT_VISIBLE' }) });
    expect(JSON.stringify(participant)).toBe(JSON.stringify(missing));
    const pick = await service(t).pickSlot({ requestKey: 'DESK-9', token: 'x'.repeat(24) }, customer('cust-2'));
    expect(JSON.stringify(pick)).toBe(JSON.stringify(missing));
  });

  it('says why there are no dates: no review steps yet', async () => {
    const t = setup();
    withPortal(t);
    await desk(t, false);
    expect(unwrap(await offersOf(t))).toEqual({ state: 'none', reason: 'no-steps' });
  });

  it('a pick books the date for the desk to confirm; the customer sees it as picked; nothing moves', async () => {
    const t = setup();
    withPortal(t);
    await desk(t);
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers') throw new Error(offers.state);
    const [first] = offers.offers;
    expect(unwrap(await service(t).pickSlot({ requestKey: 'DESK-9', token: first.token }, customer(REPORTER)))).toEqual({ state: 'pending', date: first.date });
    expect(unwrap(await offersOf(t))).toEqual({ state: 'picked', date: first.date, status: 'pending' });
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(view.requests.map((row) => row.requestId)).toEqual(['1001', '1002']);
  });

  it('one booking per request: of two picks at once, the first wins', async () => {
    const t = setup();
    withPortal(t);
    await desk(t);
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers' || offers.offers.length < 2) throw new Error('need two dates');
    const [a, b] = offers.offers;
    const results = await Promise.all([a, b].map((offer) => service(t).pickSlot({ requestKey: 'DESK-9', token: offer.token }, customer(REPORTER))));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.filter((result) => !result.ok && result.error.code === 'STALE')).toHaveLength(1);
    expect(await t.deps.tables.slot_picks.find({ issue_id: '1009' }, { limit: 5 })).toHaveLength(1);
  });

  it('a token works only for its own request and customer, and not after it expires', async () => {
    const t = setup();
    withPortal(t);
    await desk(t);
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers') throw new Error(offers.state);
    const [first] = offers.offers;
    const elsewhere = await service(t).pickSlot({ requestKey: 'DESK-1', token: first.token }, customer('cust-2', 'DESK-1'));
    expect(elsewhere).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    t.advance(16);
    expect(await service(t).pickSlot({ requestKey: 'DESK-9', token: first.token }, customer(REPORTER))).toMatchObject({ ok: false, error: { code: 'STALE' } });
  });

  it('checks the date again when it is picked: a change since makes it STALE, with the dates that work now', async () => {
    const t = setup();
    withPortal(t);
    const { deskId } = await desk(t);
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers') throw new Error(offers.state);
    const earliest = offers.offers[0];
    const settings = unwrap(await t.call('getDeskSettings', { deskId }));
    unwrap(await t.call('editDesk', { deskId, expectedRevision: settings.desk.revision, edits: [{ kind: 'set-promised-date', request: '1001', promisedDate: '2027-01-04' }] }));
    const pick = await service(t).pickSlot({ requestKey: 'DESK-9', token: earliest.token }, customer(REPORTER));
    expect(pick).toMatchObject({ ok: false, error: { code: 'STALE' } });
    if (pick.ok) return;
    const fresh = (pick.error as { details?: { state: string; offers?: Array<{ date: string }> } }).details;
    expect(fresh?.state).toBe('offers');
    expect(fresh?.offers?.map((offer) => offer.date)).not.toContain('2027-01-04');
  });

  it('limits how often dates are worked out: after 5 lists in 10 minutes the last list comes back', async () => {
    const t = setup();
    withPortal(t);
    await desk(t);
    let last = unwrap(await offersOf(t));
    for (let i = 0; i < 4; i += 1) last = unwrap(await offersOf(t));
    const rows = (await t.deps.tables.slot_offers.find({ issue_id: '1009' }, { limit: 100 })).length;
    const again = unwrap(await offersOf(t));
    expect(again).toEqual(last);
    expect((await t.deps.tables.slot_offers.find({ issue_id: '1009' }, { limit: 100 })).length).toBe(rows);
  });

  describe('the desk lead decides', () => {
    async function picked(t: T) {
      withPortal(t);
      const made = await desk(t);
      const offers = unwrap(await offersOf(t));
      if (offers.state !== 'offers') throw new Error(offers.state);
      const choice = offers.offers[offers.offers.length - 1];
      unwrap(await service(t).pickSlot({ requestKey: 'DESK-9', token: choice.token }, customer(REPORTER)));
      const view = unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD));
      return { ...made, date: choice.date, revision: view.state === 'pending' ? view.deskRevision : -1, pickId: view.state === 'pending' ? view.pickId : '' };
    }

    it('sees the pick, still safe, on the request panel', async () => {
      const t = setup();
      const { date } = await picked(t);
      expect(unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD))).toMatchObject({ state: 'pending', date, stillSafe: true });
    });

    it('confirm places the request and sets its promised date; nobody newly misses a promise; the customer sees it confirmed', async () => {
      const t = setup();
      const { date, revision, pickId } = await picked(t);
      expect(unwrap(await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: revision, pickId }, LEAD))).toMatchObject({ state: 'confirmed', date });
      const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
      const row = view.requests.find((candidate) => candidate.requestId === '1009');
      expect(row?.promisedDate).toBe(date);
      expect(row?.earliestFinish !== null && row!.earliestFinish! <= date).toBe(true);
      expect(view.requests.filter((candidate) => candidate.late === true)).toHaveLength(0);
      expect(unwrap(await offersOf(t))).toEqual({ state: 'picked', date, status: 'confirmed' });
    });

    it('decline frees the customer to pick again', async () => {
      const t = setup();
      const { revision, pickId } = await picked(t);
      expect(unwrap(await service(t).decideSlotPick({ requestId: '1009', decision: 'decline', expectedRevision: revision, pickId }, LEAD))).toMatchObject({ state: 'declined' });
      expect(unwrap(await offersOf(t)).state).toBe('offers');
    });

    it('confirm checks again: if the date would now make someone late, it is STALE and nothing changes', async () => {
      const t = setup();
      const { deskId } = await picked(t);
      const settings = unwrap(await t.call('getDeskSettings', { deskId }));
      unwrap(
        await t.call('editDesk', {
          deskId,
          expectedRevision: settings.desk.revision,
          edits: [
            { kind: 'add-holiday', date: '2027-01-05', name: 'Closed' },
            { kind: 'add-holiday', date: '2027-01-06', name: 'Closed' },
          ],
        }),
      );
      const before = unwrap(await t.call('getDesk', { projectId: SPACE }));
      const fresh = unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD));
      const decided = await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: fresh.state === 'pending' ? fresh.deskRevision : -1, pickId: fresh.state === 'pending' ? fresh.pickId : '' }, LEAD);
      expect(decided).toMatchObject({ ok: false, error: { code: 'STALE' } });
      const after = unwrap(await t.call('getDesk', { projectId: SPACE }));
      expect(after.desk.revision).toBe(before.desk.revision);
    });
  });
});

describe('safeSlotDates: which places give a date to offer', () => {
  const offer = (over: Partial<OfferResult> & { finish?: string | null; status?: string }): OfferResult => {
    const { finish, status, ...rest } = over;
    return {
      offerId: 'o',
      placement: { kind: 'position', index: 0 },
      outcome: 'placed',
      position: 0,
      rush: { id: 'r', status: status ?? 'firm', finish: finish === undefined ? '2027-01-06' : finish, late: false, missing: [], uncertainBecause: [] },
      impacts: [],
      newlyLate: [],
      slipped: [],
      caveats: { uncertain: [], noDate: [] },
      plan: {},
      ...rest,
    } as unknown as OfferResult;
  };

  it('keeps firm dates where nobody newly misses a promise, earliest first, one per date, at most 4', () => {
    const dates = safeSlotDates([
      offer({ finish: '2027-01-08', position: 3 }),
      offer({ finish: '2027-01-05', position: 0 }),
      offer({ finish: '2027-01-05', position: 1 }),
      offer({ finish: '2027-01-06', position: 2 }),
      offer({ finish: '2027-01-11', position: 4 }),
      offer({ finish: '2027-01-12', position: 5 }),
    ]);
    expect(dates).toEqual([
      { date: '2027-01-05', position: 0 },
      { date: '2027-01-06', position: 2 },
      { date: '2027-01-08', position: 3 },
      { date: '2027-01-11', position: 4 },
    ]);
  });

  it("drops a place where someone newly misses a promise, an uncertain date, a date it can't vouch for, or no date", () => {
    expect(
      safeSlotDates([
        offer({ newlyLate: ['x'] }),
        offer({ status: 'uncertain' }),
        offer({ caveats: { uncertain: ['y'], noDate: [] } }),
        offer({ finish: null, status: 'none' }),
        offer({ outcome: 'not-possible', position: null, rush: null }),
      ]),
    ).toEqual([]);
  });

  it('a request with no date at all elsewhere does not block a date', () => {
    expect(safeSlotDates([offer({ caveats: { uncertain: [], noDate: ['z'] } })])).toEqual([{ date: '2027-01-06', position: 0 }]);
  });
});

describe("coord's review of E (14 Dec)", () => {
  /** Counts desk loads (each reads the teams), to see whether dates were worked out. */
  function countLoads(t: T): () => number {
    let loads = 0;
    const repo = t.deps.tables.teams;
    const original = repo.findWithRemoved.bind(repo);
    repo.findWithRemoved = ((...args: Parameters<typeof original>) => {
      loads += 1;
      return original(...args);
    }) as typeof repo.findWithRemoved;
    return () => loads;
  }

  it('(S1, N3) a token is checked at most once: sent again, it is refused before any dates are worked out', async () => {
    const t = setup();
    withPortal(t);
    const { deskId } = await desk(t);
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers') throw new Error(offers.state);
    const earliest = offers.offers[0];
    // Make the earliest date unsafe, so the first pick is STALE.
    const settings = unwrap(await t.call('getDeskSettings', { deskId }));
    unwrap(await t.call('editDesk', { deskId, expectedRevision: settings.desk.revision, edits: [{ kind: 'set-promised-date', request: '1001', promisedDate: '2027-01-04' }] }));
    expect(await service(t).pickSlot({ requestKey: 'DESK-9', token: earliest.token }, customer(REPORTER))).toMatchObject({ ok: false, error: { code: 'STALE' } });
    const loads = countLoads(t);
    for (let i = 0; i < 5; i += 1) {
      const again = await service(t).pickSlot({ requestKey: 'DESK-9', token: earliest.token }, customer(REPORTER));
      expect(again).toMatchObject({ ok: false, error: { code: 'STALE' } });
    }
    // The dates that come back with STALE are rate-limited lists; the spent token itself never weighs again.
    expect(loads()).toBeLessThanOrEqual(5);
    const rows = await t.deps.tables.slot_offers.find({ token: earliest.token }, { limit: 1 });
    expect(rows[0].used_at).not.toBeNull();
  });

  it('(S2) books only on the desk that holds the request now', async () => {
    const t = setup();
    withPortal(t);
    await desk(t);
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers') throw new Error(offers.state);
    await t.deps.tables.slot_offers.update({ token: offers.offers[0].token }, { desk_id: 'another-desk' });
    expect(await service(t).pickSlot({ requestKey: 'DESK-9', token: offers.offers[0].token }, customer(REPORTER))).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect(await t.deps.tables.slot_picks.find({ issue_id: '1009' }, { limit: 1 })).toHaveLength(0);
  });

  it('(S2) a pending pick on a desk that no longer holds the request is void: the customer can pick again', async () => {
    const t = setup();
    withPortal(t);
    await desk(t);
    await t.deps.tables.slot_picks.insert({ issue_id: '1009', desk_id: 'old-desk', account_id: REPORTER, date: '2027-01-06' as never, position: 0, state: 'pending', picked_at: '2027-01-04T09:00:00.000Z' as never, decided_by: null, decided_at: null });
    expect(unwrap(await offersOf(t)).state).toBe('offers');
  });

  async function picked(t: T) {
    withPortal(t);
    const made = await desk(t);
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers') throw new Error(offers.state);
    const choice = offers.offers[offers.offers.length - 1];
    unwrap(await service(t).pickSlot({ requestKey: 'DESK-9', token: choice.token }, customer(REPORTER)));
    const view = unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD));
    if (view.state !== 'pending') throw new Error(view.state);
    return { ...made, date: choice.date, revision: view.deskRevision, pickId: view.pickId };
  }

  it('(S3) the lead confirms what they saw: a desk changed since is STALE and nothing changes', async () => {
    const t = setup();
    const { deskId, revision, pickId } = await picked(t);
    const settings = unwrap(await t.call('getDeskSettings', { deskId }));
    unwrap(await t.call('editDesk', { deskId, expectedRevision: settings.desk.revision, edits: [{ kind: 'add-holiday', date: '2027-03-01', name: 'Far away' }] }));
    const before = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: revision, pickId }, LEAD)).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect(unwrap(await t.call('getDesk', { projectId: SPACE })).desk.revision).toBe(before.desk.revision);
    expect(unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD)).state).toBe('pending');
  });

  it('(S3) confirm and decline at once: exactly one wins, and a decline never leaves the queue moved', async () => {
    const t = setup();
    const { revision, pickId } = await picked(t);
    const [confirmed, declined] = await Promise.all([
      service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: revision, pickId }, LEAD),
      service(t).decideSlotPick({ requestId: '1009', decision: 'decline', expectedRevision: revision, pickId }, LEAD),
    ]);
    expect([confirmed.ok, declined.ok].filter(Boolean)).toHaveLength(1);
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    const placed = view.requests.some((row) => row.requestId === '1009');
    const state = (await t.deps.tables.slot_picks.find({ issue_id: '1009' }, { limit: 1 }))[0].state;
    expect(state === 'confirmed' ? placed : !placed).toBe(true);
  });

  it('(S3) a decline while a confirm holds the pick is refused, and changes nothing', async () => {
    const t = setup();
    const { revision, pickId } = await picked(t);
    await t.deps.tables.slot_picks.update({ issue_id: '1009' }, { state: 'confirming' });
    expect(await service(t).decideSlotPick({ requestId: '1009', decision: 'decline', expectedRevision: revision, pickId }, LEAD)).toMatchObject({ ok: false });
    expect((await t.deps.tables.slot_picks.find({ issue_id: '1009' }, { limit: 1 }))[0].state).toBe('confirming');
  });

  it('a confirm that was cut off does not hold the pick for ever: after a minute it can be looked at and declined again', async () => {
    const t = setup();
    const { revision, pickId } = await picked(t);
    // A confirm claimed the pick an hour ago and never finished (cut off by a timeout or a crash).
    await t.deps.tables.slot_picks.update({ issue_id: '1009' }, { state: 'confirming', decided_by: LEAD.accountId, decided_at: '2027-01-04T08:00:00.000Z' as never });
    const view = unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD));
    expect(view).toMatchObject({ state: 'pending', stillSafe: true });
    unwrap(await service(t).decideSlotPick({ requestId: '1009', decision: 'decline', expectedRevision: revision, pickId }, LEAD));
    expect((await t.deps.tables.slot_picks.find({ issue_id: '1009' }, { limit: 1 }))[0].state).toBe('declined');
  });

  it('a cut-off confirm can be confirmed again by a lead, after a minute', async () => {
    const t = setup();
    const { revision, pickId } = await picked(t);
    await t.deps.tables.slot_picks.update({ issue_id: '1009' }, { state: 'confirming', decided_by: 'someone-else', decided_at: '2027-01-04T08:00:00.000Z' as never });
    unwrap(await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: revision, pickId }, LEAD));
    const row = (await t.deps.tables.slot_picks.find({ issue_id: '1009' }, { limit: 1 }))[0];
    expect(row).toMatchObject({ state: 'confirmed', decided_by: LEAD.accountId });
  });

  it("(N1) Jira failing to answer reads as NOT_VISIBLE for the requester, never as a different answer", async () => {
    const t = setup();
    t.jira.on('GET', /\/rest\/servicedeskapi\/request\//, { status: 500 });
    await desk(t);
    expect(await offersOf(t)).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(await service(t).pickSlot({ requestKey: 'DESK-9', token: 'x'.repeat(24) }, customer(REPORTER))).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
  });
});

describe('final review R-D, #5: confirming a customer-picked date checks it again on the desk as it is now', () => {
  /** The customer picks Monday 4 Jan (taking DESK-9 first keeps every promise while DESK-1 is due Tuesday). */
  async function pickedMonday(t: T) {
    withPortal(t);
    const made = await desk(t);
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers') throw new Error(offers.state);
    const monday = offers.offers.find((offer) => offer.date === '2027-01-04');
    if (monday === undefined) throw new Error('Monday was not offered');
    unwrap(await service(t).pickSlot({ requestKey: 'DESK-9', token: monday.token }, customer(REPORTER)));
    const view = unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD));
    if (view.state !== 'pending') throw new Error(view.state);
    return { ...made, revision: view.deskRevision, pickId: view.pickId };
  }

  it("(Astra's first experiment) a Jira due date changed after the pick: confirm is refused and nobody is made late", async () => {
    const t = setup();
    const { revision, pickId } = await pickedMonday(t);
    // DESK-1's due date moves from Tuesday to Monday in Jira, before the lead confirms.
    t.issues.find((issue) => issue.id === '1001')!.duedate = '2027-01-04';
    const decided = await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: revision, pickId }, LEAD);
    expect(decided).toMatchObject({ ok: false, error: { code: 'STALE' } });
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(view.requests.some((row) => row.requestId === '1009')).toBe(false);
    expect(view.requests.filter((row) => row.late === true)).toHaveLength(0);
    expect(unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD))).toMatchObject({ state: 'pending', stillSafe: false });
    // Even confirming again on the new revision is refused: the date is no longer safe.
    const fresh = unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD));
    const again = await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: fresh.state === 'pending' ? fresh.deskRevision : -1, pickId: fresh.state === 'pending' ? fresh.pickId : '' }, LEAD);
    expect(again).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect(unwrap(await t.call('getDesk', { projectId: SPACE })).requests.filter((row) => row.late === true)).toHaveLength(0);
  });

  it("(Astra's third review, 3.6) the same change made a moment ago, before Jira's search shows it: confirm is still refused", async () => {
    const t = setup();
    const { revision, pickId } = await pickedMonday(t);
    t.issues.find((issue) => issue.id === '1001')!.duedate = '2027-01-04';
    // Jira's search still shows DESK-1's old due date unless the search names DESK-1 in reconcileIssues.
    t.jira.on('POST', /search\/jql$/, (call: FakeCall) => {
      const body = call.body as { jql: string; reconcileIssues?: number[] };
      const ids = /id in \(([^)]*)\)/.exec(String(body.jql))?.[1]?.split(',').map((id) => id.trim().replace(/"/g, ''));
      const found = ids ? t.issues.filter((issue) => ids.includes(issue.id)) : t.issues;
      const fresh = (body.reconcileIssues ?? []).includes(1001);
      return {
        status: 200,
        body: {
          issues: found.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.id === '1001' && !fresh ? '2027-01-05' : issue.duedate, priority: { name: issue.priority }, security: null, project: { id: SPACE } } })),
          isLast: true,
        },
      };
    });
    const decided = await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: revision, pickId }, LEAD);
    expect(decided).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect(unwrap(await t.call('getDesk', { projectId: SPACE })).requests.some((row) => row.requestId === '1009')).toBe(false);
  });

  it('places the request and sets its new promise in one revision', async () => {
    const t = setup();
    const { revision, pickId } = await pickedMonday(t);
    const before = unwrap(await t.call('getDesk', { projectId: SPACE })).desk.revision;
    expect(unwrap(await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: revision, pickId }, LEAD))).toMatchObject({ state: 'confirmed', date: '2027-01-04' });
    const view = unwrap(await t.call('getDesk', { projectId: SPACE }));
    expect(view.desk.revision).toBe(before + 1);
    const row = view.requests.find((candidate) => candidate.requestId === '1009');
    expect(row).toMatchObject({ promisedDate: '2027-01-04', earliestFinish: '2027-01-04' });
    expect(view.requests.filter((candidate) => candidate.late === true)).toHaveLength(0);
    // The decision record says what happened, with the customer's date as the promise.
    const decisions = await t.deps.tables.decisions.find({ rush_issue_id: '1009' });
    expect(decisions).toHaveLength(1);
    const record = (await t.deps.tables.desk_revisions.find({ revision: decisions[0].revision }, { limit: 1 }))[0].decision_json;
    expect(record).toMatchObject({ kind: 'accept', reasonCategory: 'customer-picked-date', rush: { requestId: '1009', promisedDate: '2027-01-04', earliestFinish: '2027-01-04', late: false } });
  });
});

describe('second final review, 5.1 #5: a customer date confirmed on a later day gets no credit for work done before it was placed', () => {
  /**
   * Ana and Ben do Legal. DESK-1 (two days) and DESK-2 (one day) are Ana's alone, placed on Monday;
   * Ben has nothing to do. DESK-9 waits, one day, either of them, no due date.
   */
  async function benIdleOnMonday(t: T) {
    withPortal(t);
    for (const [id, due] of [['1001', '2027-01-08'], ['1002', '2027-01-08'], ['1009', null]] as const) t.issues.find((issue) => issue.id === id)!.duedate = due;
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('syncDesk', { deskId }));
    const [team] = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }] })).createdIds as string[];
    const [ana] = unwrap(
      await t.call('editDesk', {
        deskId,
        edits: [
          { kind: 'add-reviewer', team, displayName: 'Ana', accountId: null },
          { kind: 'add-reviewer', team, displayName: 'Ben', accountId: null },
        ],
      }),
    ).createdIds as string[];
    unwrap(
      await t.call('editDesk', {
        deskId,
        edits: [
          { kind: 'set-steps', request: '1001', steps: [{ team, days: 2, reviewer: ana }] },
          { kind: 'set-steps', request: '1002', steps: [{ team, days: 1, reviewer: ana }] },
          { kind: 'set-steps', request: '1009', steps: [{ team, days: 1, reviewer: null }] },
        ],
      }),
    );
    for (const id of ['1001', '1002']) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
    return { deskId };
  }

  it('picked and confirmed on Tuesday: DESK-9 finishes Tuesday, not on Monday before it had a place', async () => {
    const t = setup();
    const { deskId } = await benIdleOnMonday(t);
    t.advance(24 * 60); // Tuesday 5 Jan
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers') throw new Error(offers.state);
    const tuesday = offers.offers.find((offer) => offer.date === '2027-01-05');
    if (tuesday === undefined) throw new Error(`Tuesday was not offered: ${offers.offers.map((offer) => offer.date).join(', ')}`);
    unwrap(await service(t).pickSlot({ requestKey: 'DESK-9', token: tuesday.token }, customer(REPORTER)));
    const view = unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD));
    expect(view).toMatchObject({ state: 'pending', date: '2027-01-05', stillSafe: true, moves: true });
    if (view.state !== 'pending') return;
    const decided = await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: view.deskRevision, pickId: view.pickId }, LEAD);
    expect(decided).toMatchObject({ ok: true, data: { state: 'confirmed', date: '2027-01-05' } });
    const desk = unwrap(await t.call('getDesk', { projectId: SPACE }));
    // At the top (the highest place that gives Tuesday): Ben takes it on Tuesday; Ana carries on with DESK-1.
    expect(desk.requests.map((row) => [row.key, row.earliestFinish])).toEqual([
      ['DESK-9', '2027-01-05'],
      ['DESK-1', '2027-01-05'],
      ['DESK-2', '2027-01-06'],
    ]);
    // The move to Tuesday is saved with the placement, so the plan reloads the same.
    const loaded = await loadDesk(t.db, { deskId });
    if (loaded.kind !== 'desk') throw new Error('no desk');
    expect(loaded.state.anchorDate).toBe('2027-01-05');
    expect(loaded.state.requests.find((request) => request.id === '1001')?.steps[0].daysRemaining).toBe(1);
    expect(loaded.state.requests.find((request) => request.id === '1009')?.steps[0].daysRemaining).toBe(1);
    // The decision record says the same date.
    const record = (await t.deps.tables.desk_revisions.find({ desk_id: deskId, revision: loaded.state.revision }, { limit: 1 }))[0].decision_json;
    expect(record).toMatchObject({ effectiveDate: '2027-01-05', rush: { requestId: '1009', earliestFinish: '2027-01-05' } });
  });

  it("checkPlacement on Tuesday measures the place on Tuesday's plan, not Monday's", async () => {
    const t = setup();
    const { deskId } = await benIdleOnMonday(t);
    t.advance(24 * 60);
    const loaded = await loadDesk(t.db, { deskId });
    if (loaded.kind !== 'desk') throw new Error('no desk');
    const checked = checkPlacement(loaded.state, '1009', 0, '2027-01-05' as never, t.deps.now());
    expect(checked).toMatchObject({ kind: 'safe', finish: '2027-01-05', day: '2027-01-05' });
  });
});

describe('second final review, 5.3: a stale lead tab confirms only the pick it shows', () => {
  it('another lead declined and the customer picked again: the old tab’s confirm is refused and nothing changes', async () => {
    const t = setup();
    withPortal(t);
    await desk(t);
    const first = unwrap(await offersOf(t));
    if (first.state !== 'offers' || first.offers.length < 2) throw new Error('need two dates');
    const shown = first.offers[first.offers.length - 1];
    unwrap(await service(t).pickSlot({ requestKey: 'DESK-9', token: shown.token }, customer(REPORTER)));
    // The lead's tab shows this pick.
    const tab = unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD));
    if (tab.state !== 'pending') throw new Error(tab.state);
    expect(tab.pickId).toMatch(/^[0-9a-f]{16}$/);
    // Another lead declines it; the customer picks a different date. The desk itself doesn't change.
    unwrap(await service(t).decideSlotPick({ requestId: '1009', decision: 'decline', expectedRevision: tab.deskRevision, pickId: tab.pickId }, LEAD));
    const second = unwrap(await offersOf(t));
    if (second.state !== 'offers') throw new Error(second.state);
    const other = second.offers.find((offer) => offer.date !== shown.date);
    if (other === undefined) throw new Error('need another date');
    unwrap(await service(t).pickSlot({ requestKey: 'DESK-9', token: other.token }, customer(REPORTER)));
    const before = unwrap(await t.call('getDesk', { projectId: SPACE })).desk.revision;
    expect(before).toBe(tab.deskRevision);
    // The old tab confirms what it shows: refused, with the pick as it stands now.
    const stale = await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: tab.deskRevision, pickId: tab.pickId }, LEAD);
    expect(stale).toMatchObject({ ok: false, error: { code: 'STALE', details: { state: 'pending', date: other.date } } });
    expect(unwrap(await t.call('getDesk', { projectId: SPACE })).desk.revision).toBe(before);
    expect((await t.deps.tables.slot_picks.find({ issue_id: '1009' }, { limit: 1 }))[0]).toMatchObject({ state: 'pending', date: other.date });
    // A decline from the old tab is refused the same way: the customer's new pick stays.
    const staleDecline = await service(t).decideSlotPick({ requestId: '1009', decision: 'decline', expectedRevision: tab.deskRevision, pickId: tab.pickId }, LEAD);
    expect(staleDecline).toMatchObject({ ok: false, error: { code: 'STALE' } });
    expect((await t.deps.tables.slot_picks.find({ issue_id: '1009' }, { limit: 1 }))[0]).toMatchObject({ state: 'pending', date: other.date });
    // Looked at again, the new pick can be confirmed.
    const fresh = unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD));
    if (fresh.state !== 'pending') throw new Error(fresh.state);
    expect(fresh.pickId).not.toBe(tab.pickId);
    expect(unwrap(await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: fresh.deskRevision, pickId: fresh.pickId }, LEAD))).toMatchObject({ state: 'confirmed', date: other.date });
  });

  it('a confirm or decline that names no pick is refused, and nothing changes', async () => {
    const t = setup();
    withPortal(t);
    await desk(t);
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers') throw new Error(offers.state);
    unwrap(await service(t).pickSlot({ requestKey: 'DESK-9', token: offers.offers[0].token }, customer(REPORTER)));
    const tab = unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD));
    if (tab.state !== 'pending') throw new Error(tab.state);
    for (const decision of ['confirm', 'decline'] as const) {
      expect(await service(t).decideSlotPick({ requestId: '1009', decision, expectedRevision: tab.deskRevision } as never, LEAD)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
    }
    expect((await t.deps.tables.slot_picks.find({ issue_id: '1009' }, { limit: 1 }))[0].state).toBe('pending');
  });
});

describe("Astra's third review, 3.2: a lead sees or decides a customer's pick only for a request they can open, on the desk that holds it", () => {
  const blind = async () => new Set<string>();
  const withVisibility = (t: T, visibility: (caller: Caller, ids: readonly string[]) => Promise<ReadonlySet<string>>) => {
    const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => true };
    return slotsService({ tables: t.deps.tables, jira: t.deps.jira, now: t.deps.now, newId: t.deps.newId, rights, visibility });
  };

  async function picked(t: T) {
    withPortal(t);
    await desk(t);
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers') throw new Error(offers.state);
    unwrap(await service(t).pickSlot({ requestKey: 'DESK-9', token: offers.offers[0].token }, customer(REPORTER)));
    const view = unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD));
    if (view.state !== 'pending') throw new Error(view.state);
    return view;
  }

  it("a lead who can't open the request in Jira gets nothing about the pick: no date, no time, no safety", async () => {
    const t = setup();
    await picked(t);
    const seen = await withVisibility(t, blind).getSlotPick({ requestId: '1009' }, LEAD);
    expect(seen).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(JSON.stringify(seen)).not.toMatch(/2027-|stillSafe|pickedAt/);
  });

  it("a lead who can't open the request can't confirm or decline it, and nothing changes", async () => {
    const t = setup();
    const view = await picked(t);
    const before = unwrap(await t.call('getDesk', { projectId: SPACE })).desk.revision;
    for (const decision of ['confirm', 'decline'] as const) {
      const decided = await withVisibility(t, blind).decideSlotPick({ requestId: '1009', decision, expectedRevision: view.deskRevision, pickId: view.pickId }, LEAD);
      expect(decided).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
      expect(JSON.stringify(decided)).not.toContain('2027-');
    }
    expect((await t.deps.tables.slot_picks.find({ issue_id: '1009' }, { limit: 1 }))[0].state).toBe('pending');
    expect(unwrap(await t.call('getDesk', { projectId: SPACE })).desk.revision).toBe(before);
  });

  it('a pick made on a desk that no longer holds the request is not shown or decided on the request’s desk now', async () => {
    const t = setup();
    const view = await picked(t);
    // The request moved: its pick names the old desk.
    await t.deps.tables.slot_picks.update({ issue_id: '1009' }, { desk_id: 'desk-old' });
    expect(unwrap(await service(t).getSlotPick({ requestId: '1009' }, LEAD))).toEqual({ state: 'none' });
    const decided = await service(t).decideSlotPick({ requestId: '1009', decision: 'confirm', expectedRevision: view.deskRevision, pickId: view.pickId }, LEAD);
    expect(decided).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(unwrap(await t.call('getDesk', { projectId: SPACE })).requests.some((row) => row.requestId === '1009')).toBe(false);
  });

  it('a request on no desk at all: nothing about its pick', async () => {
    const t = setup();
    await picked(t);
    expect(await service(t).getSlotPick({ requestId: '4242' }, LEAD)).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
  });
});

describe("Astra's third review, 3.2: the dates offered for a placed request credit work done before today to it, not to the next in line", () => {
  /** One reviewer, Ana. DESK-9 (two days) placed first, DESK-1 (one day) after it, both on Monday. */
  async function aThenB(t: T) {
    withPortal(t);
    for (const [id, due] of [['1001', '2027-01-15'], ['1002', null], ['1009', '2027-01-15']] as const) t.issues.find((issue) => issue.id === id)!.duedate = due;
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('syncDesk', { deskId }));
    const [team] = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-team', name: 'Legal' }] })).createdIds as string[];
    const [ana] = unwrap(await t.call('editDesk', { deskId, edits: [{ kind: 'add-reviewer', team, displayName: 'Ana', accountId: null }] })).createdIds as string[];
    unwrap(
      await t.call('editDesk', {
        deskId,
        edits: [
          { kind: 'set-steps', request: '1009', steps: [{ team, days: 2, reviewer: ana }] },
          { kind: 'set-steps', request: '1001', steps: [{ team, days: 1, reviewer: ana }] },
        ],
      }),
    );
    for (const id of ['1009', '1001']) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));
    return { deskId };
  }

  it('asked on Tuesday, DESK-9 (one day left after Monday) can still finish Tuesday at the top', async () => {
    const t = setup();
    await aThenB(t);
    t.advance(24 * 60); // Tuesday 5 Jan
    const offers = unwrap(await offersOf(t));
    if (offers.state !== 'offers') throw new Error(offers.state);
    // Monday's work was DESK-9's: it has one day left, so Tuesday is a date the desk can keep.
    expect(offers.offers[0].date).toBe('2027-01-05');
  });
});
