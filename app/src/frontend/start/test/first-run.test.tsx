/**
 * The first-run checklist on Get started (design pass): five steps through the sample desk's story,
 * each ticked from real state (the server's `tour`), with a button that goes straight to the page
 * for that step. Every step can be finished (final review: the old dashboard step never could), and
 * the tour refreshes the moment the sample is built on this page. Verify: `npm test -- first-run`.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider } from '../../shared';
import { elements, render, settle, words } from '../../shared/test/render';
import { nextWords, StartScreen } from '../StartScreen';
import { checklistSteps } from '../checklist';
import { loadDemoDesk } from '../../../../eval/lib/demo-desk';
import { compareOffers } from '../../../scheduler/offers';

const navigation = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));
vi.mock('@forge/bridge', () => ({
  view: { getContext: () => Promise.resolve({ environmentId: 'env-under-test' }) },
  invoke: () => Promise.reject(new Error('no bridge')),
  router: { navigate: async (target: unknown) => void navigation.calls.push(target) },
}));

/** The sample's rush request as the stand-in titles it. */
const RUSH_TITLE = 'RUSH: CEO office - Acquisition NDA';

async function open(fake: FakeBackend): Promise<ReactTestInstance> {
  const screen = await render(
    <BackendProvider backend={fake}>
      <StartScreen />
    </BackendProvider>,
  );
  await settle();
  await settle();
  return screen.root;
}

/** Each step's badge and words, in order: the rows of the section under "Try it in five steps". */
const steps = (root: ReactTestInstance) => {
  const heading = elements(root, 'Heading').find((node) => words(node) === 'Try it in five steps');
  if (!heading || !heading.parent) return [];
  return elements(heading.parent, 'Inline')
    .filter((row) => elements(row, 'Lozenge').length === 1 && row.parent !== null)
    .map((row) => ({ badge: words(elements(row, 'Lozenge')[0]), text: words(row.parent as ReactTestInstance) }));
};

async function press(root: ReactTestInstance, label: string): Promise<void> {
  const button = elements(root, 'Button').find((node) => words(node) === label);
  expect(button, `button "${label}"`).toBeDefined();
  await act(async () => (button?.props.onClick as () => void)());
  await settle();
}

async function seed(fake: FakeBackend): Promise<void> {
  for (let call = 0; call < 20; call += 1) {
    const result = await fake.invoke('seedSampleDesk', { runId: 'run-1', space: { kind: 'create' } });
    if (!result.ok) throw new Error(result.error.message);
    if (result.data.done) return;
  }
  throw new Error('the sample desk was not finished');
}

async function idOf(fake: FakeBackend, key: string): Promise<string> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  const row = [...desk.data.requests, ...desk.data.unplaced].find((candidate) => candidate.key === key);
  if (!row) throw new Error(`no request ${key}`);
  return row.requestId;
}

describe('step 4 names the card that is on screen (Astra second review, 5.2)', () => {
  it('says "Choose place 3, marked Fairest", the merged card\'s place and its badge', () => {
    const step = checklistSteps({ sampleDone: true, tour: { projectKey: 'HQSA', rushKey: 'HQSA-1', movedKey: null, compared: true, accepted: 'no', message: 'none' } })[3];
    expect(step.detail).toMatch(/^Choose place 3, marked Fairest,/);
    expect(step.detail).not.toMatch(/headed/);
  });

  it('place 3 is where the fairest place lands on both sample desks, merged with the highest place where nobody newly misses a promise', () => {
    for (const name of ['demo-desk', 'it-desk'] as const) {
      const { baseline, rush } = loadDemoDesk(name);
      const { offers } = compareOffers(baseline, rush, [{ placement: { kind: 'no-new-missed-promises' } }, { placement: { kind: 'fairest' } }] as never) as unknown as {
        offers: Array<{ position: number | null }>;
      };
      expect(offers.map((offer) => offer.position), name).toEqual([2, 2]);
    }
  });
});

describe('the first-run checklist', () => {
  it('lists the five steps of the story, the first one next, before the sample exists', async () => {
    const root = await open(createFakeBackend({ role: 'admin' }));
    const shown = steps(root);
    expect(shown.map((step) => step.badge)).toEqual(['Next', 'To do', 'To do', 'To do', 'To do']);
    expect(shown.map((step) => step.text)).toEqual([
      expect.stringMatching(/Create the sample desk/),
      expect.stringMatching(/Open the queue/),
      expect.stringMatching(/Compare offers on the CEO office request/),
      expect.stringMatching(/Accept the fairest place/),
      expect.stringMatching(/Draft a note to a customer whose request moved/),
    ]);
  });

  it('ticks each step from what really happened, and each button goes straight to its page', async () => {
    navigation.calls.length = 0;
    const fake = createFakeBackend({ role: 'admin' });
    await seed(fake);
    let root = await open(fake);
    expect(steps(root).map((step) => step.badge)).toEqual(['Done', 'Next', 'To do', 'To do', 'To do']);
    await press(root, 'Open the queue');
    await vi.waitFor(() => expect(navigation.calls.at(-1)).toBe(`/jira/servicedesk/projects/${SAMPLE.projectKey}/queues/apps/fd1487dd-d25e-4426-9c83-0f8f9d0b618a/env-under-test`));

    // Offers compared on the rush, then the fairest place accepted.
    const rushId = await idOf(fake, SAMPLE.rushKey);
    const preview = await fake.invoke('compareOffers', { requestId: rushId, placements: [{ kind: 'fairest' }] });
    if (!preview.ok) throw new Error(preview.error.message);
    root = await open(fake);
    expect(steps(root).map((step) => step.badge)).toEqual(['Done', 'Done', 'Done', 'Next', 'To do']);
    await press(root, `Open ${RUSH_TITLE}`);
    await vi.waitFor(() => expect(navigation.calls.at(-1)).toEqual({ target: 'issue', issueKey: SAMPLE.rushKey }));
    const offer = preview.data.offers[0];
    const accepted = await fake.invoke('acceptOffer', {
      previewId: preview.data.previewId,
      offerId: offer.offerId,
      position: offer.position,
      reason: 'The deal signs on Wednesday.',
      reasonCategory: 'deal-deadline',
      retryId: 'retry-first-run',
    });
    if (!accepted.ok) throw new Error(accepted.error.message);
    root = await open(fake);
    const afterAccept = steps(root);
    expect(afterAccept.map((step) => step.badge)).toEqual(['Done', 'Done', 'Done', 'Done', 'Next']);
    expect(afterAccept[3].text).toMatch(/at the fairest place/);
    // The ready banner follows the accepted state: no "press Compare offers" on a rush that has a
    // place (it has no such button any more), and its first button goes to the moved request
    // (Astra's third review, 4.2).
    const ready = elements(root, 'SectionMessage').find((node) => node.props.title === 'The sample desk is ready') as ReactTestInstance;
    expect(words(ready)).not.toMatch(/Compare offers/);
    expect(words(ready)).toContain('Next: open the request the decision moved and draft a note to its customer.');
    const readyButtons = elements(ready, 'Button');
    expect(readyButtons.map(words)).toEqual(['Open the moved request', 'Open the queue']);
    expect(readyButtons.map((node) => node.props.appearance)).toEqual(['primary', 'default']);

    // A note drafted to the customer of the first request the decision moved.
    const first = accepted.data.decision.impacts[0];
    expect(first).toBeDefined();
    await press(root, 'Open the moved request');
    await vi.waitFor(() => expect(navigation.calls.at(-1)).toEqual({ target: 'issue', issueKey: first.key }));
    const decisionId = accepted.data.decision.decisionId;
    const message = await fake.invoke('getCustomerMessage', { requestId: first.requestId, decisionId });
    if (!message.ok) throw new Error(message.error.message);
    await fake.invoke('saveCustomerMessage', { requestId: first.requestId, decisionId, text: message.data.template });
    root = await open(fake);
    expect(steps(root)[4]).toMatchObject({ badge: 'Done', text: expect.stringMatching(/drafted/) });
    // Every step done: nothing is left waiting for something that can never happen.
    expect(steps(root).map((step) => step.badge)).toEqual(['Done', 'Done', 'Done', 'Done', 'Done']);
  });

  it('the ready banner\'s next action follows the story: compare, then the moved request\'s note, then done (Astra\'s third review, 4.2)', () => {
    const tour = { projectKey: 'DESK', rushKey: 'DESK-119', rushTitle: 'CEO office - Acquisition NDA', movedKey: null, compared: false, accepted: 'no' as const, message: 'none' as const };
    expect(nextWords(tour)).toBe('Next: open the queue, then open "CEO office - Acquisition NDA" and press Compare offers.');
    expect(nextWords({ ...tour, compared: true })).toBe('Next: open "CEO office - Acquisition NDA" and accept place 3, marked Fairest, or another offer.');
    const decided = { ...tour, compared: true, accepted: 'fairest' as const, movedKey: 'DESK-102' };
    expect(nextWords(decided)).toBe('Next: open the request the decision moved and draft a note to its customer.');
    expect(nextWords({ ...decided, accepted: 'other' })).toBe('Next: open the request the decision moved and draft a note to its customer.');
    expect(nextWords({ ...decided, message: 'drafted' })).toBe('Next: open the request the decision moved, read the note to its customer and send it when you are happy with it.');
    expect(nextWords({ ...decided, message: 'sent' })).toBe('All five steps are done. The record is on both requests, and the customer has your note.');
    for (const state of [decided, { ...decided, message: 'drafted' as const }, { ...decided, message: 'sent' as const }]) expect(nextWords(state)).not.toMatch(/Compare offers/);
  });

  it('every step can be finished: with the whole story done, no step is left "Next" or "To do"', () => {
    const tour = { projectKey: 'DESK', rushKey: 'DESK-119', movedKey: 'DESK-102', compared: true, accepted: 'fairest' as const, message: 'sent' as const };
    expect(checklistSteps({ sampleDone: true, tour }).map((step) => step.state)).toEqual(['done', 'done', 'done', 'done', 'done']);
  });

  it('states the setup time honestly, as the guide does: a few minutes the first time, not "about a minute"', () => {
    const [create] = checklistSteps({ sampleDone: false, tour: null });
    expect(create.detail).toMatch(/^A few minutes the first time/);
    expect(create.detail).not.toMatch(/about a minute/i);
  });

  it('names the rush request by its real title, not "the request marked RUSH"', () => {
    const tour = { projectKey: 'DESK', rushKey: 'DESK-119', rushTitle: 'CEO office - Acquisition NDA', movedKey: null, compared: false, accepted: 'no' as const, message: 'none' as const };
    const listed = checklistSteps({ sampleDone: true, tour });
    expect(listed[2].title).toBe('3. Compare offers on "CEO office - Acquisition NDA"');
    expect(listed[2].link).toEqual({ label: 'Open CEO office - Acquisition NDA', to: { target: 'issue', issueKey: 'DESK-119' } });
    // Before the title is known, the plain name the guide uses.
    expect(checklistSteps({ sampleDone: false, tour: null })[2].title).toBe('3. Compare offers on the CEO office request');
  });

  it('never names the CEO office request on a desk whose rush is something else: a built sample without a title says "the rush request"', () => {
    const tour = { projectKey: 'DESK', rushKey: 'DESK-20', rushTitle: null, movedKey: null, compared: false, accepted: 'no' as const, message: 'none' as const };
    const listed = checklistSteps({ sampleDone: true, tour });
    expect(listed[2].title).toBe('3. Compare offers on the rush request');
    expect(listed[2].link).toEqual({ label: 'Open the rush request', to: { target: 'issue', issueKey: 'DESK-20' } });
    expect(nextWords(tour)).toBe('Next: open the queue, then open the rush request and press Compare offers.');
  });

  it('refreshes the moment the sample is built on this page: the next step is ticked, with buttons to the queue and the rush request', async () => {
    navigation.calls.length = 0;
    const root = await open(createFakeBackend({ role: 'admin', noDesk: true }));
    await press(root, 'Create sample desk');
    for (let i = 0; i < 5; i += 1) await settle();
    expect(steps(root).map((step) => step.badge)).toEqual(['Done', 'Next', 'To do', 'To do', 'To do']);
    const text = words(root);
    expect(text).not.toMatch(/marked RUSH/);
    expect(text).toContain(`Next: open the queue, then open "${RUSH_TITLE}" and press Compare offers.`);
    // The one next action in the ready message itself, the same as the checklist's next step, with a
    // direct button to the rush request beside it.
    const ready = elements(root, 'SectionMessage').find((node) => node.props.title === 'The sample desk is ready') as ReactTestInstance;
    expect(ready).toBeDefined();
    const buttons = elements(ready, 'Button');
    expect(buttons.map(words)).toEqual(['Open the queue', `Open ${RUSH_TITLE}`]);
    expect(buttons.map((node) => node.props.appearance)).toEqual(['primary', 'default']);
    await act(async () => (buttons[0].props.onClick as () => void)());
    await vi.waitFor(() => expect(navigation.calls.at(-1)).toBe(`/jira/servicedesk/projects/${SAMPLE.projectKey}/queues/apps/fd1487dd-d25e-4426-9c83-0f8f9d0b618a/env-under-test`));
    await act(async () => (buttons[1].props.onClick as () => void)());
    await vi.waitFor(() => expect(navigation.calls.at(-1)).toEqual({ target: 'issue', issueKey: SAMPLE.rushKey }));
  });

  it('says the plain truth when the lead chose another offer, and when the note was sent', () => {
    const tour = { projectKey: 'DESK', rushKey: 'DESK-119', movedKey: 'DESK-102', compared: true, accepted: 'other' as const, message: 'none' as const };
    const listed = checklistSteps({ sampleDone: true, tour });
    expect(listed[3]).toMatchObject({ state: 'done', detail: expect.stringMatching(/another offer/) });
    expect(listed[4].state).toBe('next');
    expect(checklistSteps({ sampleDone: true, tour: { ...tour, message: 'sent' } })[4]).toMatchObject({ state: 'done', detail: expect.stringMatching(/Sent/) });
  });
});
