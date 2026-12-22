/**
 * The request panel (plan T-306) against the stand-in services. Verify: the judge path steps 4
 * and 5 (preview "after Globex": nobody becomes late and the rush finishes a day later; accept
 * the top offer with a reason: a record with your name, the reason and Globex Tuesday to
 * Thursday), and a non-lead agent sees the record read-only.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import type { Backend, ResolverName } from '../../../../shared';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider } from '../../shared';
import { elements, render, settle, words } from '../../shared/test/render';
import { issueIdOf } from '../RequestPage';
import { RequestScreen } from '../RequestScreen';
import { parseDays, rowsProblem } from '../StepsSection';
import { caveatWords, offerCounts, staleChangeWords, stepWords } from '../words';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: () => Promise.resolve({}) }, invoke: () => Promise.reject(new Error('no bridge')) }));

const LEAD_REASON = "The CEO's office needs this NDA before Friday's board meeting.";

async function idOf(fake: FakeBackend, key: string): Promise<string> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  const row = [...desk.data.requests, ...desk.data.unplaced].find((candidate) => candidate.key === key);
  if (!row) throw new Error(`no request ${key}`);
  return row.requestId;
}

/** Records the resolver calls on their way to the stand-in. */
function recording(fake: FakeBackend): { backend: Backend; calls: Array<{ name: ResolverName; payload: unknown }> } {
  const calls: Array<{ name: ResolverName; payload: unknown }> = [];
  const invoke = fake.invoke as (name: ResolverName, payload?: unknown) => Promise<unknown>;
  return {
    calls,
    backend: {
      invoke: (name: ResolverName, payload?: unknown) => {
        calls.push({ name, payload });
        return invoke(name, payload);
      },
    } as unknown as Backend,
  };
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

const buttons = (root: ReactTestInstance, label: string) => elements(root, 'Button').filter((candidate) => words(candidate) === label);

function button(root: ReactTestInstance, label: string, which = 0): ReactTestInstance {
  const found = buttons(root, label);
  expect(found.length, `button "${label}"`).toBeGreaterThan(which);
  return found[which];
}

async function press(root: ReactTestInstance, label: string, which = 0): Promise<void> {
  await act(async () => (button(root, label, which).props.onClick as () => void)());
  await settle();
  await settle();
}

/** The offer cards, each with its title and every word inside. */
function offers(root: ReactTestInstance): Array<{ title: string; text: string; node: ReactTestInstance }> {
  return elements(root, 'SectionMessage')
    .filter((node) => elements(node, 'Button').some((candidate) => ['Choose this offer', 'Chosen'].includes(words(candidate))))
    .map((node) => ({ title: String(node.props.title), text: words(node), node }));
}

async function chooseOffer(root: ReactTestInstance, index: number): Promise<void> {
  const card = offers(root)[index];
  const choose = elements(card.node, 'Button').find((candidate) => words(candidate) === 'Choose this offer');
  await act(async () => (choose?.props.onClick as () => void)());
  await settle();
}

async function fillReason(root: ReactTestInstance, reason: string, category = 'leadership-priority'): Promise<void> {
  const select = elements(root, 'Select').find((node) => node.props.inputId === 'hq-accept-category');
  await act(async () => {
    (select?.props.onChange as (option: unknown) => void)({ value: category });
  });
  const area = elements(root, 'TextArea').find((node) => node.props.id === 'hq-accept-reason');
  await act(async () => {
    (area?.props.onChange as (event: unknown) => void)({ target: { value: reason } });
  });
}

// ---------------------------------------------------------------- words

describe('request panel words', () => {
  it('word steps, counts, caveats and what changed', () => {
    const names = { teams: { legal: 'Legal' }, reviewers: { maya: 'Maya', noor: 'Noor' }, requests: { r1: { key: 'DESK-1', title: 'One' } } };
    const step = { index: 0, team: 'legal', daysTotal: 2, daysRemaining: 2, reviewer: null, owner: null, source: 'manual' as const, citations: [] };
    expect(stepWords(step, names)).toBe('Step 1. Legal, 2 days');
    expect(stepWords({ ...step, daysRemaining: 1, owner: 'noor' }, names)).toBe('Step 1. Legal, 1 of 2 days left, started by Noor');
    expect(stepWords({ ...step, daysTotal: 1, daysRemaining: 1, reviewer: 'maya' }, names)).toBe('Step 1. Legal, 1 day, Maya only');
    expect(stepWords({ ...step, team: null, daysTotal: null, daysRemaining: null }, names)).toBe('Step 1. No team yet, no size yet');
    const offer = { impacts: [{}, {}], newlyLate: ['r1'] } as unknown as Parameters<typeof offerCounts>[0];
    expect(offerCounts(offer)).toBe('Moves 2 requests. 1 would newly miss its promise.');
    expect(offerCounts({ ...offer, impacts: [] })).toBe('Moves nobody.');
    expect(caveatWords({ noDate: ['r1'], uncertain: [] }, names)).toBe('Not covered by this: DESK-1 has no date.');
    expect(caveatWords({ noDate: [], uncertain: [] }, names)).toBe('');
    expect(staleChangeWords({ kind: 'request-left', request: 'r1' }, names)).toBe('DESK-1 left the queue.');
    expect(staleChangeWords({ kind: 'date-moved', from: '2027-01-04', to: '2027-01-05' }, names)).toBe(
      'The plan now starts Tue 5 Jan, not Mon 4 Jan.',
    );
  });

  it('check step rows before saving, and read the panel context', () => {
    expect(parseDays('2')).toBe(2);
    expect(parseDays(' 0 ')).toBe(0);
    expect(parseDays('1.5')).toBeNull();
    expect(parseDays('-1')).toBeNull();
    expect(parseDays('')).toBeNull();
    expect(rowsProblem([{ team: null, days: '1', reviewer: null }])).toBe('Pick a team for step 1.');
    expect(rowsProblem([{ team: 'legal', days: 'two', reviewer: null }])).toBe('Step 1 needs a whole number of days.');
    expect(rowsProblem([{ team: 'legal', days: '2', reviewer: null }])).toBeNull();
    expect(issueIdOf({ extension: { issue: { id: '10119', key: 'DESK-119' } } })).toBe('10119');
    expect(issueIdOf({ extension: { issue: { id: 10119 } } })).toBe('10119');
    expect(issueIdOf({ extension: { issue: { key: 'DESK-119' } } })).toBeNull();
  });
});

// ---------------------------------------------------------------- the judge path

describe('the judge path in the request panel', () => {
  it('Verify step 4: "after Globex" makes nobody late, and the rush finishes a day later than at the top', async () => {
    const fake = createFakeBackend();
    const root = await openPanel(fake, await idOf(fake, SAMPLE.rushKey));
    expect(words(root)).toContain("This request has no place in the queue yet.");
    await press(root, 'Compare offers');
    // Final review, 6, A2: "no new missed promises" and "fairest" land on the same place with the same
    // result on the sample, so they show as one offer giving both reasons.
    const [top, safe, notNow] = offers(root);
    expect(offers(root)).toHaveLength(3);
    expect(top.title).toBe('At the top of the queue');
    // Final review, 4: the name first, so Globex is recognised at a glance, then the key.
    expect(top.text).toContain('Globex - Data sharing agreement (DESK-102) would finish Thu 7 Jan instead of Tue 5 Jan, after its promised Wed 6 Jan.');
    expect(top.text).toContain('1 would newly miss its promise.');
    expect(safe.title).toMatch(/^At place \d+: the highest place where nobody newly misses a promise, and the fairest place$/);
    expect(safe.text).toContain('Nobody newly misses a promise.');
    const finish = (text: string) => /DESK-119 would finish (\w+ \d+ \w+)/.exec(text)?.[1];
    expect(finish(top.text)).toBe('Tue 5 Jan');
    expect(finish(safe.text)).toBe('Wed 6 Jan');
    expect(notNow.title).toBe('Not now');
    expect(notNow.text).toContain('DESK-119 is not taken now and waits for a place.');
    // Accessibility pass: one polite line sums the comparison up, so a screen reader hears who would be newly late.
    const live = elements(root, 'Box').filter((node) => node.props.role === 'status');
    expect(live.map((node) => words(node)).join(' ')).toMatch(/^\d offers compared\. Newly late: At the top of the queue, Globex - Data sharing agreement \(DESK-102\)[.;]/);
    // Wave 2, F: every place is tried and the fairest is offered too, with how it was ranked.
    expect(safe.text).toMatch(/It is also the fairest place: All \d+ places tried/);
  });

  it('a reason typed fast keeps every character, and picking its kind afterwards keeps it (on site, T-701)', async () => {
    const fake = createFakeBackend();
    const rushId = await idOf(fake, SAMPLE.rushKey);
    const { backend, calls } = recording(fake);
    const root = await openPanel(backend, rushId);
    await press(root, 'Compare offers');
    await chooseOffer(root, 0);
    // Every key press arrives before the screen has redrawn: all handlers come from one drawing.
    const area = elements(root, 'TextArea').find((node) => node.props.id === 'hq-accept-reason');
    const select = elements(root, 'Select').find((node) => node.props.inputId === 'hq-accept-category');
    // The box keeps what is typed itself: the app never writes a value back into it.
    expect(area?.props.value).toBeUndefined();
    const typed = 'We have a signed board decision for this deal, so it goes first.';
    const onType = area?.props.onChange as (event: unknown) => void;
    const onKind = select?.props.onChange as (option: unknown) => void;
    await act(async () => {
      for (let end = 1; end <= typed.length; end += 1) onType({ target: { value: typed.slice(0, end) } });
      onKind({ value: 'leadership-priority' });
    });
    await settle();
    await press(root, 'Accept');
    expect(calls.find((call) => call.name === 'acceptOffer')?.payload).toMatchObject({ reason: typed, reasonCategory: 'leadership-priority' });
  });

  it("Verify step 5: the top offer, accepted with a reason, gives a record with the lead's name, the reason and Globex Tuesday to Thursday", async () => {
    const fake = createFakeBackend();
    const rushId = await idOf(fake, SAMPLE.rushKey);
    const { backend, calls } = recording(fake);
    const root = await openPanel(backend, rushId);
    await press(root, 'Compare offers');
    await chooseOffer(root, 0);
    expect(button(root, 'Accept').props.isDisabled).toBe(true);
    await fillReason(root, LEAD_REASON);
    expect(button(root, 'Accept').props.isDisabled).toBe(false);
    await press(root, 'Accept');

    const seen = words(root);
    expect(seen).toContain('Accepted and recorded');
    expect(seen).toContain('Dana Lead took DESK-119 at the top of the queue on Mon 4 Jan.');
    expect(seen).toContain(`Reason (A leadership priority): ${LEAD_REASON}`);
    expect(seen).toContain('DESK-102 Globex - Data sharing agreement: Tue 5 Jan to Thu 7 Jan, after its promised Wed 6 Jan.');
    expect(seen).toContain('Recorded on DESK-102, with an internal note.');
    // The rush request now has a place, so there is nothing more to compare.
    expect(buttons(root, 'Compare offers')).toHaveLength(0);
    const accepts = calls.filter((call) => call.name === 'acceptOffer');
    expect(accepts).toHaveLength(1);
    expect(accepts[0].payload).toMatchObject({
      position: 0,
      reason: LEAD_REASON,
      reasonCategory: 'leadership-priority',
      retryId: expect.any(String),
    });

    // Globex's own panel shows the same record.
    const globex = await openPanel(fake, await idOf(fake, SAMPLE.globexKey));
    expect(words(globex)).toContain('Dana Lead took DESK-119 at the top of the queue on Mon 4 Jan.');
    expect(words(globex)).toContain('Thu 7 Jan');
  });

  it('Verify: an agent who is not a lead sees the record read-only, with no buttons that change anything', async () => {
    const fake = createFakeBackend();
    const lead = await openPanel(fake, await idOf(fake, SAMPLE.rushKey));
    await press(lead, 'Compare offers');
    await chooseOffer(lead, 0);
    await fillReason(lead, LEAD_REASON);
    await press(lead, 'Accept');

    fake.control.setRole('agent');
    const root = await openPanel(fake, await idOf(fake, SAMPLE.globexKey));
    const seen = words(root);
    expect(seen).toContain("You can see this request but you can't change its plan.");
    expect(seen).toContain('Dana Lead took DESK-119 at the top of the queue on Mon 4 Jan.');
    const labels = elements(root, 'Button').map((node) => words(node));
    for (const label of ['Compare offers', 'Accept', 'Edit steps', 'Add steps', 'Suggest steps from the text', 'Confirm these steps', 'Reject']) {
      expect(labels).not.toContain(label);
    }
    const rush = await openPanel(fake, await idOf(fake, SAMPLE.rushKey));
    expect(words(rush)).toContain('Dana Lead took DESK-119');

    // Before any decision, the rush request is waiting for a place: still no way to compare or accept.
    const fresh = createFakeBackend({ role: 'agent' });
    const waiting = await openPanel(fresh, await idOf(fresh, SAMPLE.rushKey));
    expect(words(waiting)).toContain('Only a desk lead can compare offers and choose its place.');
    expect(elements(waiting, 'Button').map((node) => words(node))).toEqual([]);
  });
});

// ---------------------------------------------------------------- accept, carefully

describe('accepting an offer', () => {
  it('STALE "changed": nothing is saved; the new trade-off shows with what changed, the offer still chosen and the reason kept', async () => {
    const fake = createFakeBackend();
    const root = await openPanel(fake, await idOf(fake, SAMPLE.rushKey));
    await press(root, 'Compare offers');
    await chooseOffer(root, 0);
    await fillReason(root, LEAD_REASON);
    fake.control.otherLeadReorders();
    await press(root, 'Accept');
    const seen = words(root);
    expect(seen).toContain('This changed since you compared, so nothing was saved');
    expect(seen).toContain('Someone changed the desk since you compared.');
    expect(seen).toContain('with your offer still chosen and your reason kept');
    expect(buttons(root, 'Chosen')).toHaveLength(1);
    const area = elements(root, 'TextArea').find((node) => node.props.id === 'hq-accept-reason');
    expect(area?.props.defaultValue).toBe(LEAD_REASON);
    expect(seen).not.toContain('Accepted and recorded');
    // Accepting again against the new comparison works.
    await press(root, 'Accept');
    expect(words(root)).toContain('Accepted and recorded');
  });

  it('STALE "already decided" shows the other decision; "unavailable" says the request left the queue', async () => {
    const fake = createFakeBackend();
    const rushId = await idOf(fake, SAMPLE.rushKey);
    const first = await openPanel(fake, rushId);
    const second = await openPanel(fake, rushId);
    for (const root of [first, second]) {
      await press(root, 'Compare offers');
      await chooseOffer(root, 0);
      await fillReason(root, LEAD_REASON);
    }
    await press(first, 'Accept');
    await press(second, 'Accept');
    // Both panels belong to the same lead here, so it is their own decision (review).
    expect(words(second)).toContain('You already decided this, so nothing new was saved');
    expect(words(second)).toContain('Dana Lead took DESK-119');

    const other = createFakeBackend();
    const gone = await openPanel(other, await idOf(other, SAMPLE.rushKey));
    await press(gone, 'Compare offers');
    await chooseOffer(gone, 0);
    await fillReason(gone, LEAD_REASON);
    other.control.resolveInJira(await idOf(other, SAMPLE.rushKey));
    await press(gone, 'Accept');
    expect(words(gone)).toContain('This request left the queue, so nothing was saved');
  });

  it('a failure to reach the server keeps the same retry ID, so pressing again records once', async () => {
    const fake = createFakeBackend();
    const { backend, calls } = recording(fake);
    const root = await openPanel(backend, await idOf(fake, SAMPLE.rushKey));
    await press(root, 'Compare offers');
    await chooseOffer(root, 0);
    await fillReason(root, LEAD_REASON);
    fake.control.failNext('acceptOffer', 'FAILED');
    await press(root, 'Accept');
    expect(words(root)).toContain("Couldn't tell whether this was recorded.");
    await press(root, 'Accept');
    const ids = calls.filter((call) => call.name === 'acceptOffer').map((call) => (call.payload as { retryId: string }).retryId);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(words(root)).toContain('Accepted and recorded');
  });

  it('a fast double press sends one accept', async () => {
    const fake = createFakeBackend();
    const { backend, calls } = recording(fake);
    const root = await openPanel(backend, await idOf(fake, SAMPLE.rushKey));
    await press(root, 'Compare offers');
    await chooseOffer(root, 0);
    await fillReason(root, LEAD_REASON);
    const accept = button(root, 'Accept').props.onClick as () => void;
    await act(async () => {
      accept();
      accept();
    });
    await settle();
    expect(calls.filter((call) => call.name === 'acceptOffer')).toHaveLength(1);
  });

  it('a reason over the limit is counted and cannot be sent', async () => {
    const fake = createFakeBackend();
    const root = await openPanel(fake, await idOf(fake, SAMPLE.rushKey));
    await press(root, 'Compare offers');
    await chooseOffer(root, 0);
    await fillReason(root, 'x'.repeat(501));
    expect(words(root)).toContain('501 of 500 characters');
    expect(button(root, 'Accept').props.isDisabled).toBe(true);
  });

  it('"Why?" opens a moved date as it would be under that offer', async () => {
    const fake = createFakeBackend();
    const root = await openPanel(fake, await idOf(fake, SAMPLE.rushKey));
    await press(root, 'Compare offers');
    const top = offers(root)[0];
    const why = elements(top.node, 'Button').find((node) => words(node) === 'Why DESK-102?');
    await act(async () => (why?.props.onClick as () => void)());
    await settle();
    expect(words(root)).toContain('Why DESK-102 finishes Thu 7 Jan');
    expect(words(root)).toContain('Privacy: Maya only. Maya is out Wed 6 Jan. Starts Thu.');
  });

  it('a request with missing inputs says what to fill in before comparing', async () => {
    const fake = createFakeBackend();
    const root = await openPanel(fake, await idOf(fake, SAMPLE.incompleteKey));
    await press(root, 'Compare offers');
    expect(words(root)).toContain('Fill these in before comparing');
    expect(words(root)).toMatch(/No review steps yet\.|has no size\./);
    expect(offers(root)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- steps

describe('review steps in the panel', () => {
  it('suggests steps from the text with the words they came from, and confirming plans the request from them', async () => {
    const fake = createFakeBackend();
    const root = await openPanel(fake, await idOf(fake, SAMPLE.incompleteKey));
    expect(words(root)).toContain('No review steps yet.');
    await press(root, 'Suggest steps from the text');
    const seen = words(root);
    expect(seen).toContain("Steps suggested from the request's text");
    expect(seen).toMatch(/From the description: “.+”/);
    await press(root, 'Confirm these steps');
    expect(words(root)).toContain('Steps confirmed. This request is planned from them now.');
    expect(words(root)).not.toContain("Steps suggested from the request's text");
  });

  it('edits the steps with the desk revision, and a stale save says so and shows the latest', async () => {
    const fake = createFakeBackend();
    const { backend, calls } = recording(fake);
    const id = await idOf(fake, SAMPLE.incompleteKey);
    const root = await openPanel(backend, id);
    await press(root, 'Add steps');
    await press(root, 'Add a step');
    const team = elements(root, 'Select').find((node) => node.props.inputId === 'hq-step-team-0');
    await act(async () => (team?.props.onChange as (option: unknown) => void)({ value: 'team-legal' }));
    expect(words(root)).toContain('Step 1 needs a whole number of days.');
    const days = elements(root, 'Textfield').find((node) => node.props.id === 'hq-step-days-0');
    await act(async () => (days?.props.onChange as (event: unknown) => void)({ target: { value: '2' } }));
    await press(root, 'Save steps');
    expect(words(root)).toContain('Steps saved.');
    expect(words(root)).toContain('Step 1. Legal, 2 days');
    const edit = calls.find((call) => call.name === 'editDesk');
    expect(edit?.payload).toMatchObject({
      edits: [{ kind: 'set-steps', request: id, steps: [{ team: 'team-legal', days: 2, reviewer: null }] }],
      expectedRevision: expect.any(Number),
    });

    // Someone else changes the desk while this panel is open.
    await press(root, 'Edit steps');
    fake.control.otherLeadReorders();
    await press(root, 'Save steps');
    expect(words(root)).toContain('Someone changed this desk while you were editing, so the steps were not saved.');
  });
});

// ---------------------------------------------------------------- states

describe('request panel states', () => {
  it('a failure offers "Try again"; a space without a desk says so', async () => {
    const fake = createFakeBackend();
    fake.control.failNext('getRequestPanel', 'FAILED');
    expect(words(await openPanel(fake, await idOf(fake, SAMPLE.globexKey)))).toContain('Something went wrong');
    const noDesk = createFakeBackend();
    noDesk.control.failNext('getRequestPanel', 'NOT_CONFIGURED');
    expect(words(await openPanel(noDesk, '10102'))).toContain("This service space doesn't have a desk yet.");
  });

  it('a placed request shows its date and opens why', async () => {
    const fake = createFakeBackend();
    const root = await openPanel(fake, await idOf(fake, SAMPLE.globexKey));
    expect(words(root)).toContain('Tue 5 Jan');
    expect(words(root)).toContain('Promised Wed 6 Jan');
    await press(root, 'Why this date?');
    expect(words(root)).toContain('Why DESK-102 finishes Tue 5 Jan');
  });
});

// ---------------------------------------------------------------- coord's review of T-306

/** A back end that answers through the stand-in but lets a test change one reply. */
function intercepting(fake: FakeBackend, change: (name: ResolverName, payload: unknown, result: unknown) => unknown): Backend {
  const invoke = fake.invoke as (name: ResolverName, payload?: unknown) => Promise<unknown>;
  return { invoke: async (name: ResolverName, payload?: unknown) => change(name, payload, await invoke(name, payload)) } as unknown as Backend;
}

const retryIds = (calls: Array<{ name: ResolverName; payload: unknown }>) =>
  calls.filter((call) => call.name === 'acceptOffer').map((call) => (call.payload as { retryId: string }).retryId);

async function decisionCount(fake: FakeBackend): Promise<number> {
  const list = await fake.invoke('listDecisions', { deskId: SAMPLE.deskId });
  if (!list.ok) throw new Error(list.error.message);
  return list.data.length;
}

describe('T-306 review fixes', () => {
  it('1. after accepting "Not now", the offers and the filled form are gone', async () => {
    const fake = createFakeBackend();
    const root = await openPanel(fake, await idOf(fake, SAMPLE.rushKey));
    await press(root, 'Compare offers');
    await chooseOffer(root, 2);
    await fillReason(root, LEAD_REASON);
    await press(root, 'Accept');
    expect(words(root)).toContain('Accepted and recorded');
    expect(buttons(root, 'Accept')).toHaveLength(0);
    expect(buttons(root, 'Chosen')).toHaveLength(0);
    expect(offers(root)).toHaveLength(0);
  });

  it('2. a lost reply is worded as "we couldn\'t tell", and pressing again records once with the same retry ID', async () => {
    const fake = createFakeBackend();
    let dropped = false;
    const calls: Array<{ name: ResolverName; payload: unknown }> = [];
    const backend = intercepting(fake, (name, payload, result) => {
      calls.push({ name, payload });
      if (name === 'acceptOffer' && !dropped) {
        dropped = true; // the server recorded it, but the reply never arrived
        return { ok: false, error: { code: 'FAILED', message: '' } };
      }
      return result;
    });
    const root = await openPanel(backend, await idOf(fake, SAMPLE.rushKey));
    await press(root, 'Compare offers');
    await chooseOffer(root, 0);
    await fillReason(root, LEAD_REASON);
    await press(root, 'Accept');
    expect(words(root)).toContain("Couldn't tell whether this was recorded. Press Accept again; it will be recorded only once.");
    expect(words(root)).not.toContain('Not accepted');
    await press(root, 'Accept');
    const ids = retryIds(calls);
    expect(ids).toHaveLength(2);
    expect(ids[1]).toBe(ids[0]);
    expect(words(root)).toContain('Accepted and recorded');
    expect(await decisionCount(fake)).toBe(1);
  });

  it('2b. your own earlier decision is not called "another lead"', async () => {
    const fake = createFakeBackend();
    const rushId = await idOf(fake, SAMPLE.rushKey);
    const first = await openPanel(fake, rushId);
    const second = await openPanel(fake, rushId);
    for (const root of [first, second]) {
      await press(root, 'Compare offers');
      await chooseOffer(root, 0);
      await fillReason(root, LEAD_REASON);
    }
    await press(first, 'Accept');
    await press(second, 'Accept');
    expect(words(second)).toContain('You already decided this, so nothing new was saved');
    expect(words(second)).not.toContain('Another lead');
  });

  it('5. after "already decided" the panel reloads: it no longer says "place it", and the notice stays', async () => {
    const fake = createFakeBackend();
    const rushId = await idOf(fake, SAMPLE.rushKey);
    const first = await openPanel(fake, rushId);
    const second = await openPanel(fake, rushId);
    for (const root of [first, second]) {
      await press(root, 'Compare offers');
      await chooseOffer(root, 0);
      await fillReason(root, LEAD_REASON);
    }
    await press(first, 'Accept');
    await press(second, 'Accept');
    expect(words(second)).toContain('nothing new was saved');
    expect(words(second)).not.toContain("This request has no place in the queue yet.");
  });

  it('3. a fast double press on "Confirm these steps" confirms once and never says "Not confirmed"', async () => {
    const fake = createFakeBackend();
    const { backend, calls } = recording(fake);
    const root = await openPanel(backend, await idOf(fake, SAMPLE.incompleteKey));
    await press(root, 'Suggest steps from the text');
    const confirm = button(root, 'Confirm these steps').props.onClick as () => void;
    await act(async () => {
      confirm();
      confirm();
    });
    await settle();
    await settle();
    expect(calls.filter((call) => call.name === 'confirmProposal')).toHaveLength(1);
    expect(words(root)).not.toContain('Not confirmed');
    expect(words(root)).toContain('Steps confirmed.');
  });

  it('4. after STALE, an offer that is no longer possible is not kept as chosen', async () => {
    const fake = createFakeBackend();
    let chosenId = '';
    const backend = intercepting(fake, (name, payload, result) => {
      if (name !== 'acceptOffer') return result;
      const { previewId, offerId } = payload as { previewId: string; offerId: string };
      chosenId = offerId;
      return { ok: false, error: { code: 'STALE', message: '', details: { kind: 'changed', changes: [{ kind: 'desk-changed', fromRevision: 1, toRevision: 2 }], comparison: lastPreview(previewId), chosenOfferId: offerId } } };
    });
    let preview: { previewId: string; offers: Array<{ offerId: string }> } | null = null;
    const lastPreview = (previewId: string) => ({
      ...(preview as object),
      previewId: `${previewId}-again`,
      offers: (preview?.offers ?? []).map((offer) => (offer.offerId === chosenId ? { ...offer, outcome: 'not-possible', position: null, rush: null } : offer)),
    });
    const spy = intercepting(fake, async (name, payload, result) => {
      if (name === 'compareOffers') preview = (result as { data: typeof preview }).data;
      return (backend.invoke as (n: ResolverName, p: unknown) => Promise<unknown>)(name, payload).then((r) => (name === 'acceptOffer' ? r : result));
    });
    const root = await openPanel(spy, await idOf(fake, SAMPLE.rushKey));
    await press(root, 'Compare offers');
    await chooseOffer(root, 0);
    await fillReason(root, LEAD_REASON);
    await press(root, 'Accept');
    expect(words(root)).toContain('This changed since you compared, so nothing was saved');
    expect(words(root)).toContain('Choose an offer again.');
    expect(buttons(root, 'Chosen')).toHaveLength(0);
    expect(buttons(root, 'Accept')).toHaveLength(0);
  });

  it('6. an AI suggestion says it came from AI', async () => {
    const fake = createFakeBackend();
    const id = await idOf(fake, SAMPLE.incompleteKey);
    await fake.invoke('proposeSteps', { requestId: id, source: 'parser' });
    const backend = intercepting(fake, (name, _payload, result) => {
      const panel = result as { ok: boolean; data?: { proposal: { source: string } | null } };
      if (name === 'getRequestPanel' && panel.ok && panel.data?.proposal) panel.data.proposal.source = 'ai';
      return result;
    });
    const root = await openPanel(backend, id);
    expect(words(root)).toContain('Steps suggested by AI from the request\'s text. Check each one.');
  });

  it('7a. a definite refusal, then a changed reason, sends a new retry ID; so does accepting after STALE', async () => {
    const fake = createFakeBackend();
    const { backend, calls } = recording(fake);
    const root = await openPanel(backend, await idOf(fake, SAMPLE.rushKey));
    await press(root, 'Compare offers');
    await chooseOffer(root, 0);
    await fillReason(root, LEAD_REASON);
    fake.control.failNext('acceptOffer', 'INVALID_INPUT');
    await press(root, 'Accept');
    await fillReason(root, `${LEAD_REASON} Again.`);
    fake.control.otherLeadReorders();
    await press(root, 'Accept');
    await press(root, 'Accept');
    const ids = retryIds(calls);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
    expect(words(root)).toContain('Accepted and recorded');
  });

  it('7b. an agent who is not a lead sees a pending proposal but no Confirm, Change first or Reject', async () => {
    const fake = createFakeBackend();
    const id = await idOf(fake, SAMPLE.incompleteKey);
    await fake.invoke('proposeSteps', { requestId: id, source: 'parser' });
    fake.control.setRole('agent');
    const root = await openPanel(fake, id);
    expect(words(root)).toContain("Steps suggested from the request's text");
    const labels = elements(root, 'Button').map((node) => words(node));
    for (const label of ['Confirm these steps', 'Change first', 'Reject', 'Edit steps', 'Add steps']) expect(labels).not.toContain(label);
  });

  it('nits: a failed copy reads "Not copied"; Why and Remove buttons name what they are for; a padded reason counts trimmed', async () => {
    const fake = createFakeBackend();
    fake.control.failMirror(await idOf(fake, SAMPLE.globexKey));
    const root = await openPanel(fake, await idOf(fake, SAMPLE.rushKey));
    await press(root, 'Compare offers');
    expect(buttons(root, 'Why DESK-102?').length).toBeGreaterThan(0);
    await chooseOffer(root, 0);
    await fillReason(root, `   ${'x'.repeat(500)}   `);
    expect(button(root, 'Accept').props.isDisabled).toBe(false);
    await press(root, 'Accept');
    expect(elements(root, 'Lozenge').map((node) => words(node))).toContain('Not copied yet');
    expect(words(root)).not.toContain('..');

    const steps = await openPanel(fake, await idOf(fake, SAMPLE.incompleteKey));
    await press(steps, 'Add steps');
    await press(steps, 'Add a step');
    expect(buttons(steps, 'Remove step 1')).toHaveLength(1);
  });
});

describe('request panel states per architecture §9 (T-704)', () => {
  it('while loading, it says so', async () => {
    const never = { invoke: () => new Promise(() => undefined) } as unknown as Backend;
    const screen = await render(
      <BackendProvider backend={never}>
        <RequestScreen requestId="10119" />
      </BackendProvider>,
    );
    expect(words(screen.root)).toContain('Loading…');
  });

  it('"Ask Rovo" shows only when Rovo is on, and opens the agent about this request', async () => {
    const fake = createFakeBackend();
    const rushId = await idOf(fake, SAMPLE.rushKey);
    const prompts: string[] = [];
    const on = await render(
      <BackendProvider backend={fake}>
        <RequestScreen requestId={rushId} rovoEnabled openRovo={(prompt) => void prompts.push(prompt)} />
      </BackendProvider>,
    );
    await settle();
    await act(async () => (button(on.root, 'Ask Rovo').props.onClick as () => void)());
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(/^Explain when DESK-119 will finish/);
    const off = await openPanel(fake, rushId);
    expect(buttons(off, 'Ask Rovo')).toHaveLength(0);
  });
});

describe('final review R-D: one desk-time-zone day for moments', () => {
  it('20:00 UTC on 4 Jan is 5 Jan in India, and 4 Jan in UTC', async () => {
    const { dayIn } = await import('../words');
    expect(dayIn('2027-01-04T20:00:00.000Z', 'Asia/Kolkata')).toBe('Tue 5 Jan');
    expect(dayIn('2027-01-04T20:00:00.000Z', 'UTC')).toBe('Mon 4 Jan');
    expect(dayIn('2027-01-04T20:00:00.000Z', undefined)).toBe('Mon 4 Jan');
    expect(dayIn('2027-01-04T20:00:00.000Z', 'Not/AZone')).toBe('Mon 4 Jan');
  });
});
