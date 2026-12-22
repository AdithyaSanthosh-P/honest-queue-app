/**
 * Wave 2, E: "Pick a date that keeps everyone's promise", the customer's half in the portal, and the
 * desk lead's half on the request panel, against the stand-in services.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import { SLOT_WORDS, type Backend, type ResolverName } from '../../../../shared';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider } from '../../shared';
import { elements, render, settle, words } from '../../shared/test/render';

/** The buttons on screen, by their words; pressing one runs inside act. */
const actions = (root: ReactTestInstance) =>
  elements(root, 'Button').map((node) => ({ label: words(node), click: () => act(async () => (node.props.onClick as () => void)()) }));
import { SlotSection } from '../SlotSection';
import { SlotPickSection } from '../../request/SlotPickSection';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));

async function show(backend: Backend, node: React.ReactElement): Promise<ReactTestInstance> {
  const renderer = await render(<BackendProvider backend={backend}>{node}</BackendProvider>);
  await settle();
  return renderer.root;
}

const answering = (result: unknown) => ({ invoke: () => Promise.resolve(result) }) as unknown as Backend;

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

async function globexId(fake: FakeBackend): Promise<string> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  return [...desk.data.requests, ...desk.data.unplaced].find((row) => row.key === SAMPLE.globexKey)!.requestId;
}

describe('the customer picks a date (portal)', () => {
  it('shows the requester the heading, a few dates as buttons, and a line saying they hold for 15 minutes', async () => {
    const root = await show(createFakeBackend({ role: 'requester' }), <SlotSection requestKey={SAMPLE.globexKey} />);
    const seen = words(root);
    expect(seen).toContain(SLOT_WORDS.heading);
    expect(seen).toContain(SLOT_WORDS.intro);
    expect(seen).toContain(SLOT_WORDS.expires);
    expect(actions(root).map((action) => action.label)).toEqual(['Wed 6 Jan', 'Fri 8 Jan']);
  });

  it('picking a date says the desk will confirm it, with one call for this request and that date only', async () => {
    const { backend, calls } = recording(createFakeBackend({ role: 'requester' }));
    const root = await show(backend, <SlotSection requestKey={SAMPLE.globexKey} />);
    await actions(root).find((action) => action.label === 'Fri 8 Jan')!.click();
    await settle();
    expect(words(root)).toContain('You picked Fri 8 Jan. The desk will confirm it.');
    // Accessibility pass: the confirmation is announced as soon as it appears.
    expect(elements(root, 'Box').some((node) => node.props.role === 'status' && words(node).includes('You picked Fri 8 Jan.'))).toBe(true);
    expect(actions(root)).toEqual([]);
    expect(calls).toEqual([
      { name: 'getSlotOffers', payload: { requestKey: SAMPLE.globexKey } },
      { name: 'pickSlot', payload: { requestKey: SAMPLE.globexKey, token: 'slot-token-fri' } },
    ]);
  });

  it('a date that is gone says so and shows the dates that work now', async () => {
    let call = 0;
    const backend = {
      invoke: (name: ResolverName) => {
        call += 1;
        if (name === 'getSlotOffers') {
          return Promise.resolve({ ok: true, data: { state: 'offers', offers: [{ token: 't1', date: '2027-01-05' }], expiresAt: '2027-01-04T09:15:00.000Z' } });
        }
        return Promise.resolve({
          ok: false,
          error: { code: 'STALE', message: SLOT_WORDS.stale, details: { state: 'offers', offers: [{ token: 't2', date: '2027-01-07' }], expiresAt: '2027-01-04T09:30:00.000Z' } },
        });
      },
    } as unknown as Backend;
    const root = await show(backend, <SlotSection requestKey="DESK-9" />);
    await actions(root)[0].click();
    await settle();
    expect(words(root)).toContain(SLOT_WORDS.stale);
    expect(actions(root).map((action) => action.label)).toEqual(['Thu 7 Jan']);
    expect(call).toBe(2);
  });

  it('shows nothing at all to someone who is not the requester, or when the request is not on a desk', async () => {
    for (const reply of [
      { ok: false, error: { code: 'NOT_VISIBLE', message: 'x' } },
      { ok: true, data: { state: 'none', reason: 'not-on-desk' } },
      { ok: true, data: { state: 'none', reason: 'done' } },
    ]) {
      const root = await show(answering(reply), <SlotSection requestKey="DESK-9" />);
      expect(words(root).trim()).toBe('');
    }
  });

  it('says plainly why there are no dates yet', async () => {
    const root = await show(answering({ ok: true, data: { state: 'none', reason: 'none-safe' } }), <SlotSection requestKey="DESK-9" />);
    expect(words(root)).toContain(SLOT_WORDS.none['none-safe']);
    expect(actions(root)).toEqual([]);
  });

  it('a pick already made shows as waiting or confirmed', async () => {
    let root = await show(answering({ ok: true, data: { state: 'picked', date: '2027-01-06', status: 'pending' } }), <SlotSection requestKey="DESK-9" />);
    expect(words(root)).toContain('You picked Wed 6 Jan. The desk will confirm it.');
    root = await show(answering({ ok: true, data: { state: 'picked', date: '2027-01-06', status: 'confirmed' } }), <SlotSection requestKey="DESK-9" />);
    expect(words(root)).toContain('The desk confirmed Wed 6 Jan.');
  });
});

describe("the desk lead confirms the customer's date (request panel)", () => {
  async function picked(): Promise<{ fake: FakeBackend; requestId: string }> {
    const fake = createFakeBackend({ role: 'requester' });
    const offers = await fake.invoke('getSlotOffers', { requestKey: SAMPLE.globexKey });
    if (!offers.ok || offers.data.state !== 'offers') throw new Error('no offers');
    await fake.invoke('pickSlot', { requestKey: SAMPLE.globexKey, token: offers.data.offers[0].token });
    fake.control.setRole('lead');
    return { fake, requestId: await globexId(fake) };
  }

  it('shows nothing when the customer has not picked', async () => {
    const fake = createFakeBackend();
    const root = await show(fake, <SlotPickSection requestId={await globexId(fake)} />);
    expect(words(root).trim()).toBe('');
  });

  it("shows the customer's date, that it still keeps everyone's promise, and Confirm and Decline", async () => {
    const { fake, requestId } = await picked();
    const root = await show(fake, <SlotPickSection requestId={requestId} />);
    const seen = words(root);
    expect(seen).toContain('The customer picked Wed 6 Jan');
    expect(seen).toContain("It still keeps everyone's promise.");
    expect(actions(root).map((action) => action.label)).toEqual(['Confirm Wed 6 Jan', 'Decline']);
  });

  it('Confirm says it is confirmed and leaves no buttons', async () => {
    const { fake, requestId } = await picked();
    const root = await show(fake, <SlotPickSection requestId={requestId} />);
    await actions(root)[0].click();
    await settle();
    expect(words(root)).toContain('Confirmed: Wed 6 Jan is now its promised date.');
    expect(actions(root)).toEqual([]);
  });

  it('Confirm and Decline name the pick shown, so a tab left open never acts on a later pick (second final review, 5.3)', async () => {
    for (const index of [0, 1]) {
      const { fake, requestId } = await picked();
      const shown = await fake.invoke('getSlotPick', { requestId });
      if (!shown.ok || shown.data.state !== 'pending') throw new Error('no pending pick');
      const { backend, calls } = recording(fake);
      const root = await show(backend, <SlotPickSection requestId={requestId} />);
      await actions(root)[index].click();
      await settle();
      expect(calls.find((call) => call.name === 'decideSlotPick')?.payload).toMatchObject({ pickId: shown.data.pickId, expectedRevision: shown.data.deskRevision });
    }
  });

  it('Decline says the customer can pick again', async () => {
    const { fake, requestId } = await picked();
    const root = await show(fake, <SlotPickSection requestId={requestId} />);
    await actions(root)[1].click();
    await settle();
    expect(words(root)).toContain('Declined. The customer can pick another date.');
  });

  it('a date that is no longer safe says so and offers only Decline', async () => {
    const backend = answering({ ok: true, data: { state: 'pending', date: '2027-01-06', pickedAt: '2027-01-04T09:05:00.000Z', stillSafe: false, moves: null, deskRevision: 3, pickId: 'pick-a' } });
    const root = await show(backend, <SlotPickSection requestId="1009" />);
    expect(words(root)).toContain("This date would now make someone else's request late.");
    expect(actions(root).map((action) => action.label)).toEqual(['Decline']);
  });

  it("a date being confirmed right now is never called safe, and offers nothing to press (Astra's third review, 3.2)", async () => {
    const backend = answering({ ok: true, data: { state: 'pending', date: '2027-01-06', pickedAt: '2027-01-04T09:05:00.000Z', stillSafe: null, moves: null, deskRevision: 3, pickId: 'pick-a' } });
    const root = await show(backend, <SlotPickSection requestId="1009" />);
    expect(words(root)).not.toContain("It still keeps everyone's promise.");
    expect(words(root)).toContain('This date is being confirmed right now. Look again in a moment.');
    expect(words(root)).not.toContain('Another lead');
    expect(actions(root)).toEqual([]);
  });
});
