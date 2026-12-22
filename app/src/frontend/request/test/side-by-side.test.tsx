/**
 * Final review, section 6, A2 and A3 (UI half): the comparison a lead can scan, and a decision
 * record that explains the place that was not chosen.
 *
 *  - Two default placements that land on the same place with the same result show as ONE offer
 *    that gives both reasons (the sample: "no new missed promises" and "fairest" are both 3rd).
 *  - First on screen, a side-by-side of the places: the rush request's finish and whether it meets
 *    its own date, each request that becomes late, how many others move, promises missed.
 *  - A "Why?" opens right under the outcome it belongs to, not after every card.
 *  - The record says why this place: what the other place would have broken, built from the saved
 *    record only, with requests the reader can't open kept masked.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import { groupSameOffers, type Backend, type DecisionRecord, type OfferView } from '../../../../shared';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider } from '../../shared';
import { elements, render, settle, textOf, words } from '../../shared/test/render';
import { RecordView } from '../RecordView';
import { RequestScreen } from '../RequestScreen';
import { recordImpactWords, recordWhyWords, sideBySide } from '../words';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: () => Promise.resolve({}) }, invoke: () => Promise.reject(new Error('no bridge')) }));

const HIDDEN = { key: '', title: "A request you can't open" };
const LEAD_REASON = "The CEO's office needs this NDA before Friday's board meeting.";

async function idOf(fake: FakeBackend, key: string): Promise<string> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  const row = [...desk.data.requests, ...desk.data.unplaced].find((candidate) => candidate.key === key);
  if (!row) throw new Error(`no request ${key}`);
  return row.requestId;
}

async function openPanel(backend: Backend, requestId: string): Promise<ReactTestInstance> {
  const screen = await render(
    <BackendProvider backend={backend}>
      <RequestScreen requestId={requestId} />
    </BackendProvider>,
  );
  await settle();
  return screen.root;
}

async function click(node: ReactTestInstance | undefined): Promise<void> {
  expect(node, 'button').toBeDefined();
  await act(async () => (node?.props.onClick as () => void)());
  await settle();
  await settle();
}

const buttonIn = (root: ReactTestInstance, label: string) => elements(root, 'Button').find((node) => words(node) === label);

/** The offer cards (each has "Choose this offer"). */
function cards(root: ReactTestInstance): Array<{ title: string; text: string; node: ReactTestInstance }> {
  return elements(root, 'SectionMessage')
    .filter((node) => elements(node, 'Button').some((candidate) => ['Choose this offer', 'Chosen'].includes(words(candidate))))
    .map((node) => ({ title: String(node.props.title), text: words(node), node }));
}

/** The side-by-side columns: the Boxes whose first line is the place ("Put first"). */
const columns = (root: ReactTestInstance) => elements(root, 'Box').filter((node) => /^Put \w+$/.test(textOf(elements(node, 'Text')[0]?.props.children)));

async function comparedSample(): Promise<{ fake: FakeBackend; root: ReactTestInstance }> {
  const fake = createFakeBackend();
  const root = await openPanel(fake, await idOf(fake, SAMPLE.rushKey));
  await click(buttonIn(root, 'Compare offers'));
  return { fake, root };
}

describe('A2: duplicate offers are merged', () => {
  it('groups offers that land on the same place with the same result, and keeps the rest apart', async () => {
    const fake = createFakeBackend();
    const preview = await fake.invoke('compareOffers', { requestId: await idOf(fake, SAMPLE.rushKey) });
    if (!preview.ok) throw new Error(preview.error.message);
    const groups = groupSameOffers(preview.data.offers);
    expect(groups.map((group) => group.members.map((offer) => offer.placement.kind))).toEqual([
      ['top'],
      ['no-new-missed-promises', 'fairest'],
      ['defer'],
    ]);
    expect(groups[1].offer.placement.kind).toBe('no-new-missed-promises');
    // Same place but a different result (a what-if could do that) is never merged.
    const [, safe, fairest] = preview.data.offers;
    const different = { ...fairest, newlyLate: ['10102'] } as OfferView;
    expect(groupSameOffers([safe, different])).toHaveLength(2);
  });

  it('the sample desk shows one card for third place, with both reasons it qualifies', async () => {
    const { root } = await comparedSample();
    const shown = cards(root);
    expect(shown.map((card) => card.title)).toEqual([
      'At the top of the queue',
      'At place 3: the highest place where nobody newly misses a promise, and the fairest place',
      'Not now',
    ]);
    const third = shown[1];
    expect(third.text).toContain('Why this place: it is the highest place where nobody newly misses a promise.');
    expect(third.text).toMatch(/It is also the fairest place: All \d+ places tried\./);
    expect(elements(third.node, 'Lozenge').map(words)).toContain('Fairest');
    // The live line counts the offers a lead can choose between.
    const live = elements(root, 'Box').filter((node) => node.props.role === 'status');
    expect(words(live[0])).toMatch(/^3 offers compared\./);
  });
});

describe('A2: the side-by-side comes first', () => {
  it('shows the rush finish, the newly late request, how many move and the promises missed for each place', async () => {
    const { root } = await comparedSample();
    const found = columns(root);
    expect(found).toHaveLength(2);
    // Before the detailed cards, in reading order.
    const all = root.findAll(() => true);
    expect(all.indexOf(found[0])).toBeLessThan(all.indexOf(cards(root)[0].node));
    const [first, third] = found.map((node) => words(node));
    expect(first).toContain('Put first');
    expect(first).toContain('Acquisition NDA (DESK-119): Tue 5 Jan, meets its date Wed 6 Jan');
    expect(first).toContain('Globex - Data sharing agreement (DESK-102): Thu 7 Jan, late (promised Wed 6 Jan)');
    expect(first).toContain('Other requests that move: 4');
    expect(first).toContain('Existing promises newly missed: 1');
    expect(buttonIn(found[0], 'Why Thu 7 Jan?')).toBeDefined();

    expect(third).toContain('Put third');
    expect(third).toContain('Acquisition NDA (DESK-119): Wed 6 Jan, meets its date Wed 6 Jan');
    expect(third).toContain('Globex - Data sharing agreement (DESK-102): Tue 5 Jan, on time');
    expect(third).toContain('Other requests that move: 4');
    expect(third).toContain('Existing promises newly missed: 0');
    expect(buttonIn(found[1], 'See who still moves')).toBeDefined();
  });

  it('keeps requests the lead cannot open masked in the side-by-side', async () => {
    const fake = createFakeBackend();
    const rushId = await idOf(fake, SAMPLE.rushKey);
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const preview = await fake.invoke('compareOffers', { requestId: rushId });
    if (!preview.ok) throw new Error(preview.error.message);
    const masked = {
      ...preview.data,
      names: { ...preview.data.names, requests: { ...preview.data.names.requests, [globexId]: HIDDEN, [rushId]: HIDDEN } },
    };
    const found = sideBySide(masked, groupSameOffers(masked.offers));
    const text = found.flatMap((column) => [column.title, column.qualifies, column.rush, ...column.late.map((row) => row.text), ...column.stillMoving.map((line) => line.text)]).join(' ');
    expect(found[0].rush).toBe("A request you can't open: Tue 5 Jan, meets its date Wed 6 Jan");
    expect(found[0].late[0].text).toBe("A request you can't open: Thu 7 Jan, late (promised Wed 6 Jan)");
    expect(text).not.toMatch(/DESK-102|DESK-119|Globex|Acquisition/);
  });

  it('stacks at narrow widths: the columns sit in a row that wraps', async () => {
    const { root } = await comparedSample();
    const row = columns(root)[0].parent as ReactTestInstance;
    expect(String(row.type)).toBe('Inline');
    expect(row.props.shouldWrap).toBe(true);
  });

  it('"See who still moves" lists the moved requests with names, under that place', async () => {
    const { root } = await comparedSample();
    await click(buttonIn(columns(root)[1], 'See who still moves'));
    const third = words(columns(root)[1]);
    expect(third).toContain('Stark - MSA redline (DESK-107) would finish Wed 13 Jan instead of Fri 8 Jan.');
    expect(words(columns(root)[0])).not.toContain('Stark - MSA redline');
    expect(buttonIn(columns(root)[1], 'Hide who moves')).toBeDefined();
  });
});

describe('A2: an explanation opens beneath its own outcome', () => {
  it('in the side-by-side, under the place it was pressed in', async () => {
    const { root } = await comparedSample();
    await click(buttonIn(columns(root)[0], 'Why Thu 7 Jan?'));
    expect(words(columns(root)[0])).toContain('Why DESK-102 finishes Thu 7 Jan');
    for (const card of cards(root)) expect(card.text).not.toContain('Why DESK-102 finishes');
  });

  it('in an offer card, inside that card and not after the last one', async () => {
    const { root } = await comparedSample();
    await click(buttonIn(cards(root)[0].node, 'Why DESK-102?'));
    const [top, third, notNow] = cards(root);
    expect(top.text).toContain('Why DESK-102 finishes Thu 7 Jan');
    expect(top.text).toContain('Privacy: Maya only. Maya is out Wed 6 Jan. Starts Thu.');
    expect(third.text).not.toContain('Why DESK-102 finishes');
    expect(notNow.text).not.toContain('Why DESK-102 finishes');
    // Directly beneath the line it explains.
    const topWords = top.text;
    expect(topWords.indexOf('Why DESK-102 finishes')).toBeGreaterThan(topWords.indexOf('Globex - Data sharing agreement (DESK-102) would finish Thu 7 Jan'));
    expect(topWords.indexOf('Why DESK-102 finishes')).toBeLessThan(topWords.indexOf('Umbrella - DPA renewal (DESK-104)'));
  });
});

// ---------------------------------------------------------------- A3


function savedRecord(change: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    decisionId: 'decision-1',
    kind: 'accept',
    deskId: 'desk-1',
    rush: { requestId: '10119', key: 'DESK-119', title: 'RUSH: CEO office - Acquisition NDA', promisedDate: '2027-01-06', earliestFinish: '2027-01-06', late: false, status: 'firm' },
    chosen: { placement: { kind: 'no-new-missed-promises' }, outcome: 'placed', position: 2 },
    considered: [
      { placement: { kind: 'top' }, outcome: 'placed', position: 0, rushFinish: '2027-01-05', movedCount: 4, newlyLateCount: 1, chosen: false },
      { placement: { kind: 'no-new-missed-promises' }, outcome: 'placed', position: 2, rushFinish: '2027-01-06', movedCount: 4, newlyLateCount: 0, chosen: true },
      { placement: { kind: 'fairest' }, outcome: 'placed', position: 2, rushFinish: '2027-01-06', movedCount: 4, newlyLateCount: 0, chosen: false },
      { placement: { kind: 'defer' }, outcome: 'deferred', position: null, rushFinish: null, movedCount: 0, newlyLateCount: 0, chosen: false },
    ],
    reason: LEAD_REASON,
    reasonCategory: 'deal-deadline',
    approvedBy: { accountId: 'lead-1', displayName: 'Dana Lead' },
    approvedAt: '2027-01-04T09:00:00.000Z',
    clock: { mode: 'real', today: '2027-01-04', timeZone: 'UTC' },
    impacts: ['10104', '10107', '10112', '10118'].map((requestId) => ({
      requestId,
      key: `DESK-${requestId.slice(-3)}`,
      title: 'Some request',
      finishBefore: '2027-01-07',
      finishAfter: '2027-01-08',
      promisedDate: '2027-01-22',
      lateBefore: false,
      lateAfter: false,
      newlyLate: false,
      workingDaysLater: 1,
      firstDivergence: null,
      statusAfter: 'firm',
    })),
    mirror: [],
    names: { teams: {}, reviewers: {}, requests: {} },
    ...change,
  } as unknown as DecisionRecord;
}

describe('A3: the record explains the place that was not chosen', () => {
  it('says why third place, from the saved record alone', () => {
    expect(recordWhyWords(savedRecord())).toEqual({
      title: 'Why third place?',
      lines: [
        'Putting Acquisition NDA (DESK-119) first would have broken one existing promise.',
        "Third place met Acquisition NDA (DESK-119)'s date with no newly missed promises.",
        'Four other requests still moved.',
        'Not taking it now was also an option.',
      ],
    });
  });

  it("never says the rush met its date when that date could still change (Astra's second review, 5.3)", () => {
    const rush = { ...savedRecord().rush!, status: 'uncertain' as const };
    expect(recordWhyWords(savedRecord({ rush }))?.lines[1]).toBe(
      'Third place gave Acquisition NDA (DESK-119) Wed 6 Jan, a date that could still change (its date is Wed 6 Jan), with no newly missed promises.',
    );
    // Sure dates keep the plain words.
    expect(recordWhyWords(savedRecord({ rush: { ...rush, status: 'firm' } }))?.lines[1]).toBe("Third place met Acquisition NDA (DESK-119)'s date with no newly missed promises.");
  });

  it("the record view says \"Still on time\" only for a sure date, and words an unsure rush date as one (Astra's second review, 5.3)", async () => {
    const unsure = savedRecord({
      rush: { ...savedRecord().rush!, status: 'uncertain' },
      impacts: savedRecord().impacts.map((impact, index) => ({ ...impact, statusAfter: index === 0 ? 'uncertain' : 'firm' })),
    });
    const screen = await render(<RecordView record={unsure} />);
    const seen = words(screen.root);
    expect(seen).toContain('finishes Wed 6 Jan, a date that could still change.');
    expect(elements(screen.root, 'Lozenge').map((badge) => words(badge)).filter((text) => text === 'Still on time')).toHaveLength(3);
    expect(elements(screen.root, 'Lozenge').map((badge) => words(badge))).toContain('Could change');
  });

  it("shows a moved request's promised date when it now finishes on it, so Stark's lost buffer is visible (Astra's third review, 4.5)", async () => {
    const stark = { requestId: '10118', key: 'DESK-118', title: 'Stark - Vendor security review', finishBefore: '2027-01-08', finishAfter: '2027-01-13', promisedDate: '2027-01-13' };
    const record = savedRecord({ impacts: [...savedRecord().impacts.slice(0, 3), { ...savedRecord().impacts[3], ...stark }] });
    expect(recordImpactWords(record.impacts[3])).toBe('DESK-118 Stark - Vendor security review: Fri 8 Jan to Wed 13 Jan. Promised Wed 13 Jan, no working days to spare.');
    // Only for a sure date that lands on the promise: the others keep their plain words.
    expect(recordImpactWords(record.impacts[0])).toBe('DESK-104 Some request: Thu 7 Jan to Fri 8 Jan.');
    expect(recordImpactWords({ ...record.impacts[3], statusAfter: 'uncertain' })).not.toMatch(/to spare/);
    expect(recordImpactWords({ ...record.impacts[3], statusAfter: undefined })).not.toMatch(/to spare/);
    const seen = words((await render(<RecordView record={record} />)).root);
    expect(seen).toContain('Promised Wed 13 Jan, no working days to spare.');
  });

  it("a record saved before dates' sureness was kept never calls a date sure (Astra's third review, 5.3 #3)", async () => {
    const { status: _status, ...rushWithout } = savedRecord().rush!;
    void _status;
    const old = savedRecord({
      rush: rushWithout,
      impacts: savedRecord().impacts.map((impact) => {
        const copy = { ...impact };
        delete copy.statusAfter;
        return copy;
      }),
    } as Partial<DecisionRecord>);
    expect(recordWhyWords(old)?.lines[1]).toBe('Third place planned Acquisition NDA (DESK-119) for Wed 6 Jan (its date is Wed 6 Jan), with no newly missed promises.');
    const screen = await render(<RecordView record={old} />);
    const seen = words(screen.root);
    const badges = elements(screen.root, 'Lozenge').map((badge) => words(badge));
    expect(badges).not.toContain('Still on time');
    expect(badges.filter((text) => text === 'Planned on time')).toHaveLength(4);
    expect(seen).toContain('was planned to finish Wed 6 Jan.');
    expect(seen).toContain("This record is from before Honest Queue kept whether each date could still change, so it doesn't call any date sure.");
    // A record that kept the status has no such line.
    expect(words((await render(<RecordView record={savedRecord()} />)).root)).not.toContain('from before Honest Queue kept');
  });

  it("an offer that was on the table keeps whether the rush request's date there was sure (Astra's third review, 5.3 #3)", () => {
    const considered = savedRecord().considered.map((offer) => (offer.placement.kind === 'top' ? { ...offer, newlyLateCount: 0, rushStatus: 'uncertain' as const } : offer));
    expect(recordWhyWords(savedRecord({ considered }))?.lines[0]).toBe(
      'Putting Acquisition NDA (DESK-119) first would have broken no existing promise, with it finishing Tue 5 Jan, a date that could still change.',
    );
  });

  it("a sample desk's record shows the sample's plan day next to the real approval day (Astra's second review, 3.2)", async () => {
    const frozen = savedRecord({ approvedAt: '2026-12-22T09:00:00.000Z', effectiveDate: '2027-01-04', clock: { mode: 'frozen', today: '2027-01-04', timeZone: 'UTC' } } as Partial<DecisionRecord>);
    const seen = words((await render(<RecordView record={frozen} />)).root);
    expect(seen).toContain('on Tue 22 Dec.');
    expect(seen).toContain('Sample plan dated Mon 4 Jan 2027.');
    expect(words((await render(<RecordView record={savedRecord()} />)).root)).not.toContain('Sample plan dated');
  });

  it('shows on the record view in place of the bare list, and has nothing to say for a reorder', async () => {
    const screen = await render(<RecordView record={savedRecord()} />);
    const seen = words(screen.root);
    expect(seen).toContain('Why third place?');
    expect(seen).toContain('Putting Acquisition NDA (DESK-119) first would have broken one existing promise.');
    expect(seen).not.toContain('Also on the table');
    expect(recordWhyWords(savedRecord({ kind: 'reorder', rush: null, chosen: null, considered: [] }))).toBeNull();
  });

  it('a rush request the reader cannot open stays masked, and no other request is named', async () => {
    const record = savedRecord({
      rush: { requestId: '10119', ...HIDDEN, promisedDate: '2027-01-06', earliestFinish: '2027-01-06', late: false },
      impacts: savedRecord().impacts.map((impact) => ({ ...impact, ...HIDDEN })),
    });
    const why = recordWhyWords(record);
    const text = [why?.title, ...(why?.lines ?? [])].join(' ');
    expect(text).toContain("Putting a request you can't open first would have broken one existing promise.");
    expect(text).not.toMatch(/DESK-|Acquisition|CEO/);
    const screen = await render(<RecordView record={record} />);
    for (const node of elements(screen.root, 'Text')) expect(textOf(node)).not.toMatch(/DESK-119|Acquisition/);
  });

  it('the sample, accepted at third place, gives that record end to end', async () => {
    const { fake, root } = await comparedSample();
    const third = cards(root)[1];
    await click(buttonIn(third.node, 'Choose this offer'));
    const select = elements(root, 'Select').find((node) => node.props.inputId === 'hq-accept-category');
    await act(async () => (select?.props.onChange as (option: unknown) => void)({ value: 'deal-deadline' }));
    const area = elements(root, 'TextArea').find((node) => node.props.id === 'hq-accept-reason');
    await act(async () => (area?.props.onChange as (event: unknown) => void)({ target: { value: LEAD_REASON } }));
    await click(buttonIn(root, 'Accept'));
    const seen = words(root);
    expect(seen).toContain('Accepted and recorded');
    expect(seen).toContain('Why third place?');
    expect(seen).toContain('Putting Acquisition NDA (DESK-119) first would have broken one existing promise.');
    expect(seen).toContain("Third place met Acquisition NDA (DESK-119)'s date with no newly missed promises.");
    expect(seen).toContain('Four other requests still moved.');
    void fake;
  });
});

// ---------------------------------------------------------------- follow-up review (W2-B)

/** A backend that lets a test change any reply before the panel sees it. */
function intercepting(fake: FakeBackend, change: (name: string, payload: unknown, result: unknown) => unknown): Backend {
  const invoke = fake.invoke as (name: string, payload?: unknown) => Promise<unknown>;
  return { invoke: async (name: string, payload?: unknown) => change(name, payload, await invoke(name, payload)) } as unknown as Backend;
}

type PreviewData = { previewId: string; offers: OfferView[]; names: { requests: Record<string, { key: string; title: string }> } };

describe('follow-up: a stale reply that merges the chosen offer', () => {
  it('the card holding the chosen offer still says Chosen, even when it is not the lead offer of that card', async () => {
    const fake = createFakeBackend();
    const rushId = await idOf(fake, SAMPLE.rushKey);
    const globexId = await idOf(fake, SAMPLE.globexKey);
    let real: PreviewData | null = null;
    let fairestId = '';
    const backend = intercepting(fake, (name, payload, result) => {
      if (name === 'compareOffers') {
        const data = (result as { data: PreviewData }).data;
        real = data;
        fairestId = data.offers.find((offer) => offer.placement.kind === 'fairest')?.offerId ?? '';
        // First comparison: the fairest place has its own result, so it is a card of its own.
        return { ...(result as object), data: { ...data, offers: data.offers.map((offer) => (offer.offerId === fairestId ? { ...offer, newlyLate: [globexId] } : offer)) } };
      }
      if (name === 'acceptOffer') {
        const { offerId } = payload as { offerId: string };
        // Now the fairest place gives the same result as "no new missed promises", so the two merge.
        const comparison = { ...(real as PreviewData), previewId: `${(real as PreviewData).previewId}-again` };
        return { ok: false, error: { code: 'STALE', message: '', details: { kind: 'changed', changes: [{ kind: 'desk-changed', fromRevision: 1, toRevision: 2 }], comparison, chosenOfferId: offerId } } };
      }
      return result;
    });
    const root = await openPanel(backend, rushId);
    await click(buttonIn(root, 'Compare offers'));
    const fairestCard = cards(root).find((card) => elements(card.node, 'Lozenge').map(words).includes('Fairest') && !card.title.includes('nobody newly misses'));
    expect(fairestCard, 'a separate fairest card').toBeDefined();
    await click(buttonIn(fairestCard?.node as ReactTestInstance, 'Choose this offer'));
    const select = elements(root, 'Select').find((node) => node.props.inputId === 'hq-accept-category');
    await act(async () => (select?.props.onChange as (option: unknown) => void)({ value: 'deal-deadline' }));
    const area = elements(root, 'TextArea').find((node) => node.props.id === 'hq-accept-reason');
    await act(async () => (area?.props.onChange as (event: unknown) => void)({ target: { value: LEAD_REASON } }));
    await click(buttonIn(root, 'Accept'));

    expect(words(root)).toContain('with your offer still chosen');
    const shown = cards(root);
    expect(shown.map((card) => card.title)).toContain('At place 3: the highest place where nobody newly misses a promise, and the fairest place');
    const marked = shown.filter((card) => elements(card.node, 'Button').some((node) => words(node) === 'Chosen'));
    expect(marked.map((card) => card.title)).toEqual(['At place 3: the highest place where nobody newly misses a promise, and the fairest place']);
  });
});

describe("Astra's third review, 4.3: a stale acceptance's fresh comparison becomes the preview's \"before\"", () => {
  it('a preview after a stale acceptance still names who the fresh recorded comparison made late', async () => {
    const fake = createFakeBackend();
    const rushId = await idOf(fake, SAMPLE.rushKey);
    // The desk moved on to revision 7 between the first comparison and Accept (another lead, or Jira).
    let latest: (PreviewData & { deskRevision: number; whatIf: unknown[] }) | null = null;
    let moved = false;
    const stale = (payload: unknown) => {
      moved = true;
      const comparison = { ...(latest as NonNullable<typeof latest>), previewId: 'fresh', deskRevision: 7 };
      return { ok: false, error: { code: 'STALE', message: '', details: { kind: 'changed', changes: [{ kind: 'desk-changed', fromRevision: 1, toRevision: 7 }], comparison, chosenOfferId: (payload as { offerId: string }).offerId } } };
    };
    const real = intercepting(fake, (name, payload, result) => {
      if (name === 'compareOffers' && (result as { ok: boolean }).ok) {
        const data = (result as { data: PreviewData & { deskRevision: number; whatIf: unknown[] } }).data;
        const shown = moved ? { ...data, deskRevision: 7 } : data;
        if (shown.whatIf.length === 0) latest = shown;
        return { ...(result as object), data: shown };
      }
      return result;
    });
    // Accept never reaches the stand-in: the desk moved on, so nothing is recorded.
    const backend = {
      invoke: (name: string, payload?: unknown) =>
        name === 'acceptOffer' ? Promise.resolve((stale as (payload: unknown) => unknown)(payload)) : (real.invoke as (name: string, payload?: unknown) => Promise<unknown>)(name, payload),
    } as unknown as Backend;
    const root = await openPanel(backend, rushId);
    await click(buttonIn(root, 'Compare offers'));
    await click(buttonIn(cards(root)[1].node, 'Choose this offer'));
    const category = elements(root, 'Select').find((node) => node.props.inputId === 'hq-accept-category');
    await act(async () => (category?.props.onChange as (option: unknown) => void)({ value: 'deal-deadline' }));
    const area = elements(root, 'TextArea').find((node) => node.props.id === 'hq-accept-reason');
    await act(async () => (area?.props.onChange as (event: unknown) => void)({ target: { value: LEAD_REASON } }));
    await click(buttonIn(root, 'Accept'));
    // Now try Maya's day off on Friday: the "before" is the fresh comparison (revision 7), not the first one.
    await click(buttonIn(root, 'Try a calendar change'));
    for (const [inputId, label] of [['hq-whatif-absence', 'Maya, Wed 6 Jan (Day off)'], ['hq-whatif-target', 'Fri 8 Jan']]) {
      const select = elements(root, 'Select').find((node) => node.props.inputId === inputId);
      const option = (select?.props.options as Array<{ label: string }>).find((candidate) => candidate.label === label);
      await act(async () => (select?.props.onChange as (option: unknown) => void)(option));
      await settle();
    }
    await click(buttonIn(root, 'Preview this change'));
    expect(words(columns(root)[0])).toContain('(was Thu 7 Jan, late at this place)');
  });
});

describe('follow-up: "See who still moves" with requests the lead cannot open', () => {
  it('gives each line its own key, even when two hidden requests move between the same dates', async () => {
    const fake = createFakeBackend();
    const rushId = await idOf(fake, SAMPLE.rushKey);
    const backend = intercepting(fake, (name, _payload, result) => {
      if (name !== 'compareOffers') return result;
      const data = (result as { data: PreviewData }).data;
      const hidden = Object.fromEntries(Object.keys(data.names.requests).map((id) => [id, id === rushId ? data.names.requests[id] : HIDDEN]));
      const late = new Set(data.offers.flatMap((offer) => offer.newlyLate));
      const offers = data.offers.map((offer) => {
        const movers = offer.impacts.filter((impact) => !late.has(impact.request));
        if (movers.length < 2) return offer;
        const [a, b] = movers;
        // Two hidden requests that move from the same date to the same date read word for word the same.
        return { ...offer, impacts: offer.impacts.map((impact) => (impact === b ? { ...b, finishBefore: a.finishBefore, finishAfter: a.finishAfter } : impact)) };
      });
      return { ...(result as object), data: { ...data, offers, names: { ...data.names, requests: hidden } } };
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const root = await openPanel(backend, rushId);
      await click(buttonIn(root, 'Compare offers'));
      const column = columns(root).find((node) => buttonIn(node, 'See who still moves') !== undefined);
      expect(column, 'a place where others still move').toBeDefined();
      await click(buttonIn(column as ReactTestInstance, 'See who still moves'));
      const lines = elements(column as ReactTestInstance, 'Text').map(textOf).filter((text) => text.startsWith("A request you can't open would finish"));
      expect(lines.length).toBeGreaterThanOrEqual(2);
      expect(new Set(lines).size).toBeLessThan(lines.length);
      const keyWarnings = errors.mock.calls.filter((call) => String(call[0]).includes('same key'));
      expect(keyWarnings).toEqual([]);
    } finally {
      errors.mockRestore();
    }
  });

  it('the side-by-side names each moved request by its ID, not by its words', async () => {
    const fake = createFakeBackend();
    const preview = await fake.invoke('compareOffers', { requestId: await idOf(fake, SAMPLE.rushKey) });
    if (!preview.ok) throw new Error(preview.error.message);
    const found = sideBySide(preview.data, groupSameOffers(preview.data.offers));
    const third = found[1];
    const ids = third.stillMoving.map((line) => line.request);
    expect(new Set(ids).size).toBe(third.stillMoving.length);
    expect(ids.every((id) => preview.data.offers[1].impacts.some((impact) => impact.request === id))).toBe(true);
  });
});
