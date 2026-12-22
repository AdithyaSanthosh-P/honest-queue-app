/**
 * The design pass on what a judge sees in the first minute (coord, wave 2): Get started says the
 * three steps and where to go next; the desk page opens with a status line and the rush request
 * waiting for a place above the queue, with the one thing to do about it; the record marks each
 * moved request newly late or still on time; the portal marks the promise on time or late.
 * Verify: `npm test -- first-minute`.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ReactTestInstance } from 'react-test-renderer';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider } from '..';
import { DeskScreen } from '../../desk/DeskScreen';
import { deskStatus } from '../../desk/status';
import { PortalScreen } from '../../portal/PortalScreen';
import { RequestScreen } from '../../request/RequestScreen';
import { StartScreen } from '../../start/StartScreen';
import { elements, render, settle, words } from './render';

vi.mock('@forge/react', () => import('./forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: () => Promise.resolve({}) }, invoke: () => Promise.reject(new Error('no bridge')) }));

async function open(fake: FakeBackend, screen: React.ReactElement): Promise<ReactTestInstance> {
  const rendered = await render(<BackendProvider backend={fake}>{screen}</BackendProvider>);
  await settle();
  await settle();
  return rendered.root;
}

const lozenges = (root: ReactTestInstance) => elements(root, 'Lozenge').map((node) => ({ text: words(node), appearance: node.props.appearance as string }));

async function idOf(fake: FakeBackend, key: string): Promise<string> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  const row = [...desk.data.requests, ...desk.data.unplaced].find((candidate) => candidate.key === key);
  if (!row) throw new Error(`no request ${key}`);
  return row.requestId;
}

async function acceptRushAtTop(fake: FakeBackend): Promise<void> {
  const preview = await fake.invoke('compareOffers', { requestId: await idOf(fake, SAMPLE.rushKey), placements: [{ kind: 'top' }] });
  if (!preview.ok) throw new Error(preview.error.message);
  const accepted = await fake.invoke('acceptOffer', {
    previewId: preview.data.previewId,
    offerId: preview.data.offers[0].offerId,
    position: 0,
    reason: "The CEO's office can't wait.",
    reasonCategory: 'leadership-priority',
    retryId: 'retry-first-minute',
  });
  if (!accepted.ok) throw new Error(accepted.error.message);
}

describe('Get started', () => {
  it('says the steps of the story before the sample exists (now the five-step checklist)', async () => {
    const root = await open(createFakeBackend({ role: 'admin' }), <StartScreen />);
    const text = words(root);
    expect(text).toMatch(/Try it in five steps/);
    expect(text).toMatch(/1\. Create the sample desk/);
    expect(text).toMatch(/3\. Compare offers on the CEO office request/);
  });
});

describe('the desk page', () => {
  it('opens with a status line: how many in the queue, how many late, how many waiting for a place', async () => {
    const fake = createFakeBackend();
    const root = await open(fake, <DeskScreen projectId={SAMPLE.projectId} rovoEnabled={false} openRovo={() => undefined} />);
    expect(lozenges(root)).toEqual(
      expect.arrayContaining([
        { text: '18 in the queue', appearance: 'default' },
        { text: 'None late', appearance: 'success' },
        { text: '2 waiting for a place', appearance: 'moved' },
      ]),
    );
  });

  it('shows the request waiting for a place above the queue, with the one thing to do', async () => {
    const fake = createFakeBackend();
    const root = await open(fake, <DeskScreen projectId={SAMPLE.projectId} rovoEnabled={false} openRovo={() => undefined} />);
    const stack = elements(root, 'Stack')[0];
    const order = (stack.children as ReactTestInstance[]).filter((child) => typeof child !== 'string').map((child) => words(child));
    const waiting = order.findIndex((text) => text.startsWith('Waiting for a place'));
    const table = (stack.children as ReactTestInstance[]).findIndex((child) => typeof child !== 'string' && (child.type as unknown) === 'DynamicTable');
    expect(waiting).toBeGreaterThanOrEqual(0);
    expect(waiting).toBeLessThan(table);
    expect(words(root)).toMatch(/Open it and press Compare offers to see whose promise would slip at each place/);
  });

  it('counts late and dateless requests, and says when the queue is empty', () => {
    const row = (late: boolean | null, earliestFinish: string | null) => ({ late, earliestFinish }) as never;
    expect(deskStatus({ requests: [row(true, '2027-01-07'), row(false, '2027-01-05'), row(null, null)], unplaced: [] } as never)).toEqual([
      { text: '3 in the queue', appearance: 'default' },
      { text: '1 late', appearance: 'removed' },
      { text: '1 without a date', appearance: 'moved' },
    ]);
    expect(deskStatus({ requests: [], unplaced: [] } as never)).toEqual([{ text: 'Nothing in the queue yet', appearance: 'default' }]);
  });
});

describe('the record on the request panel', () => {
  it('marks each moved request newly late or still on time', async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const root = await open(fake, <RequestScreen requestId={await idOf(fake, SAMPLE.globexKey)} />);
    expect(lozenges(root).map((entry) => entry.text)).toContain('Newly late');
  });
});

describe('the portal', () => {
  it('marks the promise on time, and later than promised after the rush is taken', async () => {
    const fake = createFakeBackend({ role: 'requester' });
    const before = await open(fake, <PortalScreen requestKey={SAMPLE.globexKey} />);
    expect(lozenges(before)).toEqual([{ text: 'On time', appearance: 'success' }]);
    fake.control.setRole('lead');
    await acceptRushAtTop(fake);
    fake.control.setRole('requester');
    const after = await open(fake, <PortalScreen requestKey={SAMPLE.globexKey} />);
    expect(lozenges(after)).toEqual([{ text: 'Later than promised', appearance: 'moved' }]);
  });
});

describe('an empty queue', () => {
  it('an empty queue says where requests come from', async () => {
    const { DeskBody } = await import('../../desk/DeskScreen');
    const fake = createFakeBackend();
    const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
    if (!desk.ok) throw new Error(desk.error.message);
    const empty = { ...desk.data, requests: [], unplaced: [] };
    const root = await open(fake, <DeskBody initial={empty} reload={() => undefined} rovoEnabled={false} openRovo={() => undefined} />);
    const table = elements(root, 'DynamicTable')[0];
    const emptyView = table.props.emptyView as { props: { header: string; description?: string } };
    expect(emptyView.props.description).toMatch(/open requests in this service space appear here/i);
  });
});

