/**
 * "How Honest Queue decides" (design pass): a short explainer, reachable from the queue page and
 * from the compare offers section, in plain words: fixed rules decide every date, what "newly late"
 * means, how the fairest place is ranked, and that a desk lead confirms everything.
 * Verify: `npm test -- how-it-decides`.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider } from '..';
import { DeskScreen } from '../../desk/DeskScreen';
import { RequestScreen } from '../../request/RequestScreen';
import { elements, render, settle, words } from './render';

vi.mock('@forge/react', () => import('./forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: () => Promise.resolve({}) }, invoke: () => Promise.reject(new Error('no bridge')) }));

async function open(fake: FakeBackend, screen: React.ReactElement): Promise<ReactTestInstance> {
  const rendered = await render(<BackendProvider backend={fake}>{screen}</BackendProvider>);
  await settle();
  await settle();
  return rendered.root;
}

async function press(root: ReactTestInstance, label: string): Promise<void> {
  const button = elements(root, 'Button').find((node) => words(node) === label);
  expect(button, `button "${label}"`).toBeDefined();
  await act(async () => (button?.props.onClick as () => void)());
  await settle();
}

const explainer = (root: ReactTestInstance) => elements(root, 'SectionMessage').find((node) => node.props.title === 'How Honest Queue decides');

describe('How Honest Queue decides', () => {
  it('opens from the queue page and says, in plain words, how dates and the fairest place are worked out', async () => {
    const root = await open(createFakeBackend(), <DeskScreen projectId={SAMPLE.projectId} rovoEnabled={false} openRovo={() => undefined} />);
    expect(explainer(root)).toBeUndefined();
    await press(root, 'How Honest Queue decides');
    const box = explainer(root);
    expect(box).toBeDefined();
    const text = words(box as ReactTestInstance);
    expect(text).toMatch(/fixed rules/);
    expect(text).toMatch(/not from AI/);
    expect(text).toMatch(/same inputs always give the same dates/i);
    expect(text).toMatch(/Newly late/);
    expect(text).toMatch(/fewest promises sure to be missed/);
    expect(text).toMatch(/higher place/);
    expect(text).toMatch(/desk lead confirms/);
    await press(root, 'Close');
    expect(explainer(root)).toBeUndefined();
  });

  it("gives the scheduler's whole ranking, in its order, and claims no more than it does (Astra's third review, 8.2)", async () => {
    const { HOW_IT_DECIDES } = await import('../HowItDecides');
    const ranking = HOW_IT_DECIDES.find((line) => line.startsWith('The fairest place')) ?? '';
    const order = ['fewest promises sure to be missed', 'fewest other requests newly late', 'fewest that could be missed because a step has no size yet', 'fewest working days late', 'higher place'];
    const at = order.map((part) => ranking.indexOf(part));
    expect(at.every((index) => index >= 0), ranking).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // The scan stops after 6 seconds on a very large desk, and not every date opens to its days.
    expect(HOW_IT_DECIDES.join(' ')).not.toMatch(/every place in the queue is tried|Any date can be opened/);
  });

  it('is one press away from the compare offers section too', async () => {
    const fake = createFakeBackend();
    const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
    if (!desk.ok) throw new Error(desk.error.message);
    const rush = desk.data.unplaced.find((row) => row.key === SAMPLE.rushKey);
    if (!rush) throw new Error('no rush');
    const root = await open(fake, <RequestScreen requestId={rush.requestId} />);
    await press(root, 'How Honest Queue decides');
    expect(explainer(root)).toBeDefined();
  });
});
