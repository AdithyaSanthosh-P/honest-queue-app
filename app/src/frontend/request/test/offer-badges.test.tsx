/**
 * The compare card's badges (coord's design pass, after F): each offer says at a glance whether
 * anyone newly misses a promise, the fairest place is marked, and each newly late request is
 * badged in words, not only by the card's colour. Verify: `npm test -- offer-badges`.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import type { OfferView } from '../../../../shared/offers';
import { BackendProvider } from '../../shared';
import { elements, render, settle, words } from '../../shared/test/render';
import { RequestScreen } from '../RequestScreen';
import { offerBadges } from '../words';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: () => Promise.resolve({}) }, invoke: () => Promise.reject(new Error('no bridge')) }));

async function idOf(fake: FakeBackend, key: string): Promise<string> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  const row = [...desk.data.requests, ...desk.data.unplaced].find((candidate) => candidate.key === key);
  if (!row) throw new Error(`no request ${key}`);
  return row.requestId;
}

const offer = (overrides: Partial<OfferView>) => ({ outcome: 'placed', newlyLate: [], placement: { kind: 'top' }, ...overrides }) as OfferView;

describe('offer badges', () => {
  it('say how many existing promises are missed, mark the fairest place, and say when an offer is not possible', () => {
    expect(offerBadges(offer({}))).toEqual([{ text: '0 existing promises newly missed', appearance: 'success' }]);
    expect(offerBadges(offer({ newlyLate: ['1'] }))).toEqual([{ text: '1 existing promise newly missed', appearance: 'removed' }]);
    expect(offerBadges(offer({ newlyLate: ['1', '2'] }))).toEqual([{ text: '2 existing promises newly missed', appearance: 'removed' }]);
    expect(offerBadges(offer({ placement: { kind: 'fairest' } as never }))).toEqual([
      { text: 'Fairest', appearance: 'new' },
      { text: '0 existing promises newly missed', appearance: 'success' },
    ]);
    expect(offerBadges(offer({ outcome: 'deferred' as never }))).toEqual([{ text: 'Not taken now', appearance: 'default' }]);
    expect(offerBadges(offer({ outcome: 'not-possible' as never }))).toEqual([{ text: 'Not possible', appearance: 'default' }]);
  });

  it("keep the rush request's own deadline apart from everyone else's promises (final review, 3)", () => {
    const rush = (earliestFinish: string | null, promisedDate: string | null, late: boolean, status = 'firm') => ({ requestId: '10119', earliestFinish, promisedDate, status, late }) as never;
    // On time for its own date: a second, separate badge says so, by the request's short name.
    expect(offerBadges(offer({ rush: rush('2027-01-06', '2027-01-06', false) }), 'CEO office - Acquisition NDA')).toEqual([
      { text: '0 existing promises newly missed', appearance: 'success' },
      { text: 'Acquisition NDA meets Wed 6 Jan', appearance: 'success' },
    ]);
    // Late for its own date: green for everyone else, but not for the rush.
    expect(offerBadges(offer({ rush: rush('2027-01-07', '2027-01-06', true) }), 'CEO office - Acquisition NDA')).toEqual([
      { text: '0 existing promises newly missed', appearance: 'success' },
      { text: 'Acquisition NDA misses Wed 6 Jan', appearance: 'removed' },
    ]);
    // A long title, or none: "This request".
    expect(offerBadges(offer({ rush: rush('2027-01-07', '2027-01-06', true) }), 'Security - Urgent patch for the VPN gateway (critical vulnerability)')[1]).toEqual({
      text: 'This request misses Wed 6 Jan',
      appearance: 'removed',
    });
    // A date that could still change gets no green "meets" badge (Astra's second review, 5.3).
    expect(offerBadges(offer({ rush: rush('2027-01-06', '2027-01-06', false, 'uncertain') }), 'CEO office - Acquisition NDA')).toEqual([
      { text: '0 existing promises newly missed', appearance: 'success' },
      { text: 'Acquisition NDA could still miss Wed 6 Jan', appearance: 'default' },
    ]);
    // No deadline of its own, or no date yet: no rush badge.
    expect(offerBadges(offer({ rush: rush('2027-01-07', null, false) }), 'NDA')).toHaveLength(1);
    expect(offerBadges(offer({ rush: rush(null, '2027-01-06', false) }), 'NDA')).toHaveLength(1);
  });

  it('show on every offer card, and on each newly late request inside it', async () => {
    const fake = createFakeBackend();
    const screen = await render(
      <BackendProvider backend={fake}>
        <RequestScreen requestId={await idOf(fake, SAMPLE.rushKey)} />
      </BackendProvider>,
    );
    await settle();
    const compare = elements(screen.root, 'Button').find((node) => words(node) === 'Compare offers') as ReactTestInstance;
    await act(async () => (compare.props.onClick as () => void)());
    await settle();
    await settle();
    const cards = elements(screen.root, 'SectionMessage').filter((node) => elements(node, 'Button').some((button) => ['Choose this offer', 'Chosen'].includes(words(button))));
    expect(cards.length).toBeGreaterThan(1);
    for (const card of cards) expect(elements(card, 'Lozenge').length, String(card.props.title)).toBeGreaterThan(0);
    const top = cards[0];
    const badges = elements(top, 'Lozenge').map(words);
    expect(badges).toContain('1 existing promise newly missed');
    // At the top the NDA itself is on time: its own badge says so, apart from Globex's broken promise.
    expect(badges).toContain('Acquisition NDA meets Wed 6 Jan');
    // Globex is newly late at the top: its line carries a badge too.
    expect(badges.filter((text) => text === 'Newly late')).toHaveLength(1);
  });
});
