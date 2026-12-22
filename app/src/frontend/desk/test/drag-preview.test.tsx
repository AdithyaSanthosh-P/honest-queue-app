/**
 * The live drag preview on the desk page (wave 2, C), against the stand-in services and a fake
 * event bus standing in for `events` in `@forge/bridge`, so the test can play the Frame's side.
 * The table stays the default (with its keyboard Move buttons); "Drag with live preview" shows
 * the Frame, sends it the queue and the plan input, and saves a dropped order with
 * reorderRequests. A drop for another revision or another queue is ignored.
 * Verify: `npm test -- drag-preview`.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import type { Backend, ResolverName } from '../../../../shared';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { DRAG_EVENTS, type DragData } from '../../../frame/drag-preview/messages';
import { moveItem, previewOrder } from '../../../frame/drag-preview/preview';
// Loaded up front, so the page's two dynamic imports at once always get the stand-in below, never the real bridge.
import '@forge/bridge';
import { BackendProvider } from '../../shared';
import { elements, render, settle, words } from '../../shared/test/render';
import { DeskScreen } from '../DeskScreen';

const bus = vi.hoisted(() => {
  const listeners = new Map<string, Array<(payload: unknown) => void>>();
  const sent: Array<{ event: string; payload: unknown }> = [];
  return {
    listeners,
    sent,
    /** As the page or the Frame emits: every listener for that name hears it. */
    async emit(event: string, payload?: unknown) {
      sent.push({ event, payload });
      for (const listener of listeners.get(event) ?? []) listener(payload);
    },
    async on(event: string, callback: (payload: unknown) => void) {
      listeners.set(event, [...(listeners.get(event) ?? []), callback]);
      return { unsubscribe: () => listeners.set(event, (listeners.get(event) ?? []).filter((candidate) => candidate !== callback)) };
    },
    reset() {
      listeners.clear();
      sent.length = 0;
    },
  };
});

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: () => Promise.resolve({}) }, invoke: () => Promise.reject(new Error('no bridge')), events: { emit: bus.emit, on: bus.on } }));

function recording(fake: FakeBackend) {
  const calls: Array<{ name: ResolverName; payload: unknown }> = [];
  const invoke = fake.invoke as (name: ResolverName, payload?: unknown) => Promise<unknown>;
  const backend = {
    invoke: (name: ResolverName, payload?: unknown) => {
      calls.push({ name, payload });
      return invoke(name, payload);
    },
  } as unknown as Backend;
  return { backend, calls };
}

async function openDesk(backend: Backend): Promise<ReactTestInstance> {
  const screen = await render(
    <BackendProvider backend={backend}>
      <DeskScreen projectId={SAMPLE.projectId} rovoEnabled={false} openRovo={() => undefined} />
    </BackendProvider>,
  );
  await settle();
  await settle();
  return screen.root;
}

const queueTables = (root: ReactTestInstance) => elements(root, 'DynamicTable').filter((node) => node.props.label === "Requests in this desk's queue, in order");

/** A move of one row by one place that moves someone's date but makes nobody newly late. */
function quietMove(data: DragData): string[] {
  const ids = data.rows.map((row) => row.requestId);
  for (let index = 0; index + 1 < ids.length; index += 1) {
    const order = moveItem(ids, index, index + 1);
    const preview = previewOrder(data.input, order);
    if (preview.impacts.length > 0 && preview.newlyLate.size === 0) return order;
  }
  throw new Error('no quiet move on this desk');
}

const buttons = (root: ReactTestInstance, label: string) => elements(root, 'Button').filter((candidate) => words(candidate) === label);

async function press(root: ReactTestInstance, label: string): Promise<void> {
  const found = buttons(root, label);
  expect(found.length, `button "${label}"`).toBeGreaterThan(0);
  await act(async () => (found[0].props.onClick as () => void)());
  await settle();
  await settle();
}

/** The Frame says it is ready; answers the data the page sent back. */
async function frameReady(): Promise<DragData> {
  // The page loads the bridge only when the preview is on: wait for it to be listening, then for its answer.
  await vi.waitFor(() => expect(bus.listeners.get(DRAG_EVENTS.ready)?.length ?? 0).toBeGreaterThan(0));
  await act(async () => bus.emit(DRAG_EVENTS.ready, {}));
  await settle();
  let data: { payload: unknown } | undefined;
  await vi.waitFor(() => {
    data = [...bus.sent].reverse().find((entry) => entry.event === DRAG_EVENTS.data);
    expect(data).toBeDefined();
  });
  return (data as { payload: unknown }).payload as DragData;
}

describe('drag with live preview', () => {
  it('the table stays the default, with its keyboard Move buttons; the preview is one press away for a lead', async () => {
    bus.reset();
    const root = await openDesk(createFakeBackend());
    expect(queueTables(root)).toHaveLength(1);
    expect(elements(root, 'Frame')).toHaveLength(0);
    expect(buttons(root, 'Drag with live preview')).toHaveLength(1);
    await press(root, 'Drag with live preview');
    expect(elements(root, 'Frame').map((node) => node.props.resource)).toEqual(['drag-preview']);
    expect(queueTables(root)).toHaveLength(0);
    await press(root, 'Back to the table');
    expect(queueTables(root)).toHaveLength(1);
  });

  it('the Frame takes the page width and keeps sizing its own height (found on site 14 Dec: dates cut off)', async () => {
    bus.reset();
    const root = await openDesk(createFakeBackend());
    await press(root, 'Drag with live preview');
    const [frame] = elements(root, 'Frame');
    // Left to size itself, the Frame grew as wide as its widest row and the dates fell off the page.
    expect(frame.props.width).toBe('100%');
    // Height is still sized by the content, so the whole queue shows without a scroll box.
    expect(frame.props.height).toBeUndefined();
    await press(root, 'Back to the table');
    expect(queueTables(root)).toHaveLength(1);
  });

  it('is not offered to an agent who is not a lead', async () => {
    bus.reset();
    const root = await openDesk(createFakeBackend({ role: 'agent' }));
    expect(buttons(root, 'Drag with live preview')).toHaveLength(0);
  });

  it('sends the Frame the queue as the page shows it and the plan input, with no names', async () => {
    bus.reset();
    const fake = createFakeBackend();
    const root = await openDesk(fake);
    await press(root, 'Drag with live preview');
    const data = await frameReady();
    const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
    if (!desk.ok) throw new Error(desk.error.message);
    expect(data.deskId).toBe(desk.data.desk.deskId);
    expect(data.revision).toBe(desk.data.desk.revision);
    expect(data.rows.map((row) => row.key)).toEqual(desk.data.requests.map((row) => row.key));
    expect(data.input.requests.map((request) => request.id)).toEqual(desk.data.requests.map((row) => row.requestId));
    expect(data.input.reviewers.every((reviewer) => reviewer.name === '')).toBe(true);
    expect(data.input.teams.every((team) => team.name === '')).toBe(true);
  });

  it('a dropped order is saved with reorderRequests, then the Frame gets the new queue', async () => {
    bus.reset();
    const fake = createFakeBackend();
    const { backend, calls } = recording(fake);
    const root = await openDesk(backend);
    await press(root, 'Drag with live preview');
    const data = await frameReady();
    const order = quietMove(data);
    await act(async () => bus.emit(DRAG_EVENTS.drop, { deskId: data.deskId, revision: data.revision, order }));
    await settle();
    await settle();
    await vi.waitFor(() => expect(calls.filter((entry) => entry.name === 'reorderRequests')).toHaveLength(1));
    await vi.waitFor(() => expect(([...bus.sent].reverse().find((entry) => entry.event === DRAG_EVENTS.data)?.payload as DragData).revision).toBeGreaterThan(data.revision));
    await settle();
    const saves = calls.filter((entry) => entry.name === 'reorderRequests');
    expect(saves).toHaveLength(1);
    expect(saves[0].payload).toMatchObject({ deskId: data.deskId, expectedRevision: data.revision, order });
    expect(words(root)).toMatch(/Saved/);
    const after = [...bus.sent].reverse().find((entry) => entry.event === DRAG_EVENTS.data)?.payload as DragData;
    expect(after.revision).toBeGreaterThan(data.revision);
    expect(after.rows.map((row) => row.requestId)).toEqual(order);
  });

  it('a drop for another revision, another desk or another queue is ignored', async () => {
    bus.reset();
    const fake = createFakeBackend();
    const { backend, calls } = recording(fake);
    const root = await openDesk(backend);
    await press(root, 'Drag with live preview');
    const data = await frameReady();
    const ids = data.rows.map((row) => row.requestId);
    const order = [ids[1], ids[0], ...ids.slice(2)];
    for (const drop of [
      { deskId: data.deskId, revision: data.revision - 1, order },
      { deskId: 'desk-other', revision: data.revision, order },
      { deskId: data.deskId, revision: data.revision, order: order.slice(1) },
      { deskId: data.deskId, revision: data.revision, order: ids },
    ]) {
      await act(async () => bus.emit(DRAG_EVENTS.drop, drop));
      await settle();
    }
    expect(calls.filter((entry) => entry.name === 'reorderRequests')).toHaveLength(0);
    expect(words(root)).not.toMatch(/Saved/);
  });

  it('stops listening once the preview is closed', async () => {
    bus.reset();
    const fake = createFakeBackend();
    const { backend, calls } = recording(fake);
    const root = await openDesk(backend);
    await press(root, 'Drag with live preview');
    const data = await frameReady();
    await press(root, 'Back to the table');
    const ids = data.rows.map((row) => row.requestId);
    await act(async () => bus.emit(DRAG_EVENTS.drop, { deskId: data.deskId, revision: data.revision, order: [ids[1], ids[0], ...ids.slice(2)] }));
    await settle();
    expect(calls.filter((entry) => entry.name === 'reorderRequests')).toHaveLength(0);
  });

  it('a drop that makes someone newly late asks for a reason first, and the Frame is put back to the saved queue', async () => {
    bus.reset();
    const fake = createFakeBackend();
    const root = await openDesk(fake);
    await press(root, 'Drag with live preview');
    const data = await frameReady();
    const ids = data.rows.map((row) => row.requestId);
    let order: string[] | null = null;
    for (let from = ids.length - 1; from > 0 && order === null; from -= 1) {
      const candidate = moveItem(ids, from, 0);
      if (previewOrder(data.input, candidate).newlyLate.size > 0) order = candidate;
    }
    if (order === null) throw new Error('no move on this desk makes anyone newly late');
    const before = bus.sent.filter((entry) => entry.event === DRAG_EVENTS.data).length;
    await act(async () => bus.emit(DRAG_EVENTS.drop, { deskId: data.deskId, revision: data.revision, order }));
    await settle();
    await settle();
    expect(words(root)).toMatch(/miss/);
    expect(buttons(root, 'Keep this order')).toHaveLength(1);
    const resent = bus.sent.filter((entry) => entry.event === DRAG_EVENTS.data);
    expect(resent.length).toBeGreaterThan(before);
    expect((resent[resent.length - 1].payload as DragData).rows.map((row) => row.requestId)).toEqual(ids);
  });
});

