/**
 * The portal promise (plan T-307) against the stand-in services. Verify: "as a customer account;
 * nothing about any other request is in the network response". Here the customer is the stand-in
 * requester (role `requester`, who raised Globex and nothing else); the on-site half of the check
 * waits for T-206's real resolver and a customer account (T-703).
 */
import React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactTestInstance } from 'react-test-renderer';
import {
  REASON_CATEGORIES,
  REASON_CATEGORY_LABELS,
  type Backend,
  type PortalPromise,
  type ReasonCategory,
  type ResolverName,
} from '../../../../shared';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider, PORTAL_PROBLEM_WORDS } from '../../shared';
import { actions, render, settle, words } from '../../shared/test/render';
import { PortalPage, requestKeyOf } from '../PortalPage';
import { PortalScreen } from '../PortalScreen';
import { EXPECTED_NOTE, expectedLine, movedLine, promisedLine, reasonWords, type ShownPromise } from '../words';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));

/** The page reaches the back end through `@forge/bridge`; here that is the stand-in services. */
const bridge = vi.hoisted(() => {
  const state: { context: () => Promise<unknown>; invoke: (name: string, payload?: unknown) => Promise<unknown> } = {
    context: () => Promise.resolve({}),
    invoke: () => Promise.reject(new Error('no back end')),
  };
  return state;
});
vi.mock('@forge/bridge', () => ({
  view: { getContext: () => bridge.context() },
  invoke: (name: string, payload?: unknown) => bridge.invoke(name, payload),
  rovo: { isEnabled: () => Promise.resolve(false), open: () => Promise.resolve() },
}));

const MONDAY = '2027-01-04';
const TUESDAY = '2027-01-05';
const WEDNESDAY = '2027-01-06';
const THURSDAY = '2027-01-07';
const LEAD_REASON = "The CEO's office can't wait.";

// ---------------------------------------------------------------- the words

describe('portal words', () => {
  it('say the promise, the date expected now and how they compare', () => {
    expect(promisedLine(WEDNESDAY)).toBe('Promised by Wed 6 Jan');
    expect(expectedLine({ expected: 'on-time', expectedFinish: TUESDAY })).toBe('Now expected by Tue 5 Jan, on time.');
    expect(expectedLine({ expected: 'late', expectedFinish: THURSDAY })).toBe('Now expected by Thu 7 Jan, later than promised.');
    expect(expectedLine({ expected: 'no-date', expectedFinish: null })).toBe(
      "The team doesn't have an expected finish date for this yet.",
    );
  });

  it('say when the request moved and, if there is one, the kind of reason', () => {
    expect(movedLine({ on: MONDAY, reasonCategory: 'leadership-priority' })).toBe(
      'The team moved your request on Mon 4 Jan because of a leadership priority.',
    );
    expect(movedLine({ on: MONDAY, reasonCategory: null })).toBe('The team moved your request on Mon 4 Jan.');
  });

  it('treat a reason or an expectation they do not know as missing, never guessing or failing (coord review)', () => {
    const unknownReason = 'something-new' as ReasonCategory;
    expect(() => movedLine({ on: MONDAY, reasonCategory: unknownReason })).not.toThrow();
    expect(movedLine({ on: MONDAY, reasonCategory: unknownReason })).toBe('The team moved your request on Mon 4 Jan.');
    const unknownExpected = 'maybe' as ShownPromise['expected'];
    expect(expectedLine({ expected: unknownExpected, expectedFinish: THURSDAY })).toBe(
      "The team doesn't have an expected finish date for this yet.",
    );
  });

  it('read every reason category as part of a sentence', () => {
    for (const category of REASON_CATEGORIES) {
      const inSentence = reasonWords(category) ?? '';
      expect(inSentence.toLowerCase()).toBe(REASON_CATEGORY_LABELS[category].toLowerCase());
      expect(inSentence).toMatch(/^(a|an|another) [a-z]/);
    }
  });
});

// ---------------------------------------------------------------- the screen

async function idOf(fake: FakeBackend, key: string): Promise<string> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  const row = [...desk.data.requests, ...desk.data.unplaced].find((candidate) => candidate.key === key);
  if (!row) throw new Error(`no request ${key}`);
  return row.requestId;
}

/** As the lead: take the rush request at the top, which moves Globex from Tuesday to Thursday. */
async function acceptRushAtTop(fake: FakeBackend): Promise<void> {
  const compared = await fake.invoke('compareOffers', { requestId: await idOf(fake, SAMPLE.rushKey) });
  if (!compared.ok) throw new Error(compared.error.message);
  const offer = compared.data.offers[0];
  const accepted = await fake.invoke('acceptOffer', {
    previewId: compared.data.previewId,
    offerId: offer.offerId,
    position: offer.position,
    reason: LEAD_REASON,
    reasonCategory: 'leadership-priority',
    retryId: 'retry-1',
  });
  if (!accepted.ok) throw new Error(accepted.error.message);
}

/** Records every call the screen makes, on its way to the stand-in. */
function recording(backend: Backend): { backend: Backend; calls: Array<{ name: ResolverName; payload: unknown }> } {
  const calls: Array<{ name: ResolverName; payload: unknown }> = [];
  const invoke = backend.invoke as (name: ResolverName, payload?: unknown) => Promise<unknown>;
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

/** A back end that answers every call with this result. */
const answering = (result: unknown) => ({ invoke: () => Promise.resolve(result) }) as unknown as Backend;

async function showPortal(backend: Backend, requestKey: string = SAMPLE.globexKey): Promise<ReactTestInstance> {
  const renderer = await render(
    <BackendProvider backend={backend}>
      <PortalScreen requestKey={requestKey} />
    </BackendProvider>,
  );
  await settle();
  return renderer.root;
}

describe('the portal promise', () => {
  it('shows the requester their promise and the date expected now, and nothing moved yet', async () => {
    const root = await showPortal(createFakeBackend({ role: 'requester' }));
    const seen = words(root);
    expect(seen).toContain('Promised by Wed 6 Jan');
    expect(seen).toContain('Now expected by Tue 5 Jan, on time.');
    expect(seen).toContain(EXPECTED_NOTE);
    expect(seen).not.toContain('moved');
    expect(actions(root)).toEqual([]);
  });

  it('after a rush request moves it: when, the new date and the kind of reason, and nothing else', async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
    if (!desk.ok) throw new Error(desk.error.message);
    const others = [...desk.data.requests, ...desk.data.unplaced].filter((row) => row.key !== SAMPLE.globexKey);
    expect(others.map((row) => row.key)).toContain(SAMPLE.rushKey);
    fake.control.setRole('requester');
    const { backend, calls } = recording(fake);
    const seen = words(await showPortal(backend));
    expect(seen).toContain('Promised by Wed 6 Jan');
    expect(seen).toContain('Now expected by Thu 7 Jan, later than promised.');
    expect(seen).toContain('The team moved your request on Mon 4 Jan because of a leadership priority.');

    // One call, for this request only.
    expect(calls).toEqual([{ name: 'getPortalPromise', payload: { requestKey: SAMPLE.globexKey } }]);
    // Nothing on screen names the rush request, any other request or the lead's own words.
    for (const row of others) {
      expect(seen).not.toContain(row.key);
      expect(seen).not.toContain(row.title);
    }
    expect(seen).not.toContain(LEAD_REASON);
  });

  it("Verify: the reply carries only this request's customer-safe fields, nothing about any other request", async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    // Everything a customer must never see, read as the lead first.
    const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
    const settings = await fake.invoke('getDeskSettings', { deskId: SAMPLE.deskId });
    if (!desk.ok || !settings.ok) throw new Error('could not read the desk');
    const globex = desk.data.requests.find((row) => row.key === SAMPLE.globexKey);
    if (!globex) throw new Error('no Globex row');
    const otherRequests = [...desk.data.requests, ...desk.data.unplaced].filter((row) => row.key !== SAMPLE.globexKey);
    const people = settings.data.teams.flatMap((team) => team.reviewers.map((reviewer) => reviewer.displayName));
    expect(otherRequests.length).toBeGreaterThan(3);
    expect(people.length).toBeGreaterThan(0);

    fake.control.setRole('requester');
    const reply = await fake.invoke('getPortalPromise', { requestKey: SAMPLE.globexKey });
    if (!reply.ok) throw new Error(reply.error.message);
    const promise = reply.data;
    // Only the fields the contract allows, and they are about this request.
    expect(Object.keys(promise).sort()).toEqual(['expected', 'expectedFinish', 'moved', 'promisedDate', 'state']);
    if (promise.state !== 'promised' || promise.moved === null) throw new Error('expected a moved promise');
    expect(Object.keys(promise.moved).sort()).toEqual(['on', 'reasonCategory']);
    expect(promise.promisedDate).toBe(globex.promisedDate);

    const sent = JSON.stringify(reply);
    for (const row of otherRequests) {
      expect(sent).not.toContain(row.key);
      expect(sent).not.toContain(`"${row.requestId}"`);
      expect(sent).not.toContain(row.title);
    }
    for (const name of people) expect(sent).not.toContain(name);
    expect(sent).not.toContain(LEAD_REASON);
    expect(sent).not.toContain(globex.title);
  });

  it('shows only the fields it knows, even if a reply carried more', async () => {
    const leaky: PortalPromise & Record<string, unknown> = {
      state: 'promised',
      promisedDate: WEDNESDAY,
      expectedFinish: THURSDAY,
      expected: 'late',
      moved: { on: MONDAY, reasonCategory: 'incident' },
      rushKey: 'DESK-999',
      rushSummary: 'Acme master services agreement',
      reason: 'Secret words from the lead',
      reviewer: 'Maya Patel',
    };
    const seen = words(await showPortal(answering({ ok: true, data: leaky })));
    expect(seen).toContain('because of an urgent incident.');
    for (const text of ['DESK-999', 'Acme', 'Secret', 'Maya']) expect(seen).not.toContain(text);
  });

  it('with no promised date: "No promised date yet."', async () => {
    const fake = createFakeBackend();
    fake.control.changePromiseInJira(await idOf(fake, SAMPLE.globexKey), null);
    await fake.invoke('syncDesk', { deskId: SAMPLE.deskId });
    fake.control.setRole('requester');
    expect(words(await showPortal(fake))).toBe('No promised date yet.');
  });

  it('when no date is expected now, it says so and adds no note about the expected date', async () => {
    // Answered directly: the sample desk has no promised request without a date.
    const promise: PortalPromise = { state: 'promised', promisedDate: WEDNESDAY, expectedFinish: null, expected: 'no-date', moved: null };
    const seen = words(await showPortal(answering({ ok: true, data: promise })));
    expect(seen).toContain("The team doesn't have an expected finish date for this yet.");
    expect(seen).not.toContain(EXPECTED_NOTE);
  });

  it("shows nothing on someone else's request, or to anyone who isn't its requester", async () => {
    expect(words(await showPortal(createFakeBackend({ role: 'requester' }), SAMPLE.rushKey))).toBe('');
    expect(words(await showPortal(createFakeBackend({ role: 'requester' }), 'DESK-404'))).toBe('');
    expect(words(await showPortal(createFakeBackend({ role: 'agent' })))).toBe('');
    const hidden = createFakeBackend();
    hidden.control.hideRequest(await idOf(hidden, SAMPLE.globexKey));
    hidden.control.setRole('requester');
    expect(words(await showPortal(hidden))).toBe('');
  });

  it('shows nothing when the space is not set up, and one plain line for any problem, with no buttons', async () => {
    const notSetUp = createFakeBackend({ role: 'requester' });
    notSetUp.control.failNext('getPortalPromise', 'NOT_CONFIGURED');
    expect(words(await showPortal(notSetUp))).toBe('');
    for (const code of ['FAILED', 'TOO_LARGE', 'INVALID_INPUT'] as const) {
      const fake = createFakeBackend({ role: 'requester' });
      fake.control.failNext('getPortalPromise', code);
      const root = await showPortal(fake);
      expect(words(root)).toBe(PORTAL_PROBLEM_WORDS);
      expect(actions(root)).toEqual([]);
    }
  });
});

describe('portal states per architecture §9 (T-704)', () => {
  it('while loading, it says so and nothing else', async () => {
    const never = { invoke: () => new Promise(() => undefined) } as unknown as Backend;
    const screen = await render(
      <BackendProvider backend={never}>
        <PortalScreen requestKey={SAMPLE.globexKey} />
      </BackendProvider>,
    );
    expect(words(screen.root)).toBe('Loading…');
  });

  it('while the app is setting up, a customer sees the one plain line, never how the app works inside', async () => {
    const fake = createFakeBackend({ role: 'requester' });
    fake.control.failNext('getPortalPromise', 'SETTING_UP');
    const root = await showPortal(fake);
    expect(words(root)).toBe(PORTAL_PROBLEM_WORDS);
    expect(words(root)).not.toMatch(/setting up/i);
  });
});

// ---------------------------------------------------------------- the page on a site

describe('the portal page', () => {
  beforeEach(() => {
    bridge.context = () => Promise.resolve({});
    bridge.invoke = () => Promise.reject(new Error('no back end'));
  });

  it('reads the request key from the panel context, and nothing else', () => {
    expect(requestKeyOf({ extension: { request: { key: 'DESK-102', typeId: '7' }, portal: { id: 2 } } })).toBe('DESK-102');
    expect(requestKeyOf({ extension: { request: { key: '  ' } } })).toBeNull();
    expect(requestKeyOf({ extension: { request: { key: 102 } } })).toBeNull();
    expect(requestKeyOf({ extension: { issue: { key: 'DESK-102' } } })).toBeNull();
    expect(requestKeyOf({})).toBeNull();
  });

  it('asks for the promise of the request it is open on, through the bridge', async () => {
    const fake = createFakeBackend({ role: 'requester' });
    const asked: unknown[] = [];
    bridge.context = () => Promise.resolve({ extension: { request: { key: SAMPLE.globexKey } } });
    bridge.invoke = (name, payload) => {
      asked.push({ name, payload });
      return fake.invoke(name as 'getPortalPromise', payload as { requestKey: string });
    };
    const renderer = await render(<PortalPage />);
    await settle();
    await settle();
    expect(words(renderer.root)).toContain('Promised by Wed 6 Jan');
    // The promise, and (wave 2, E) the dates the requester may pick: both for this request only.
    expect(asked).toEqual([
      { name: 'getPortalPromise', payload: { requestKey: SAMPLE.globexKey } },
      { name: 'getSlotOffers', payload: { requestKey: SAMPLE.globexKey } },
    ]);
  });

  it('says one plain line when it cannot tell which request it is on, or the back end is out of reach', async () => {
    bridge.context = () => Promise.resolve({ extension: {} });
    const noKey = await render(<PortalPage />);
    await settle();
    expect(words(noKey.root)).toBe(PORTAL_PROBLEM_WORDS);

    bridge.context = () => Promise.reject(new Error('no context'));
    const noContext = await render(<PortalPage />);
    await settle();
    expect(words(noContext.root)).toBe(PORTAL_PROBLEM_WORDS);

    bridge.context = () => Promise.resolve({ extension: { request: { key: SAMPLE.globexKey } } });
    const unreachable = await render(<PortalPage />);
    await settle();
    await settle();
    expect(words(unreachable.root)).toBe(PORTAL_PROBLEM_WORDS);
  });
});

describe('final review R-D: the portal never sounds surer than the plan', () => {
  it('(#7) a date the plan is not sure of shows no "On time" badge and says the team needs more information', async () => {
    const { PromiseView } = await import('../PortalScreen');
    const promise = { state: 'promised', promisedDate: '2027-01-06', expectedFinish: '2027-01-05', expected: 'needs-info', moved: null } as unknown as ShownPromise;
    const screen = await render(<PromiseView promise={promise} />);
    const text = words(screen.root);
    expect(text).not.toContain('On time');
    expect(text).not.toContain('on time');
    expect(text).toContain('The team needs more information before it can give you a firm date.');
  });

  it('on the sample desk, says first that its dates are pinned to one day', async () => {
    const { PromiseView } = await import('../PortalScreen');
    const promise = { state: 'promised', promisedDate: '2027-01-06', expectedFinish: '2027-01-05', expected: 'on-time', moved: null, sample: true } as unknown as ShownPromise;
    const screen = await render(<PromiseView promise={promise} />);
    expect(words(screen.root)).toMatch(/sample request on a practice desk/);
  });
});
