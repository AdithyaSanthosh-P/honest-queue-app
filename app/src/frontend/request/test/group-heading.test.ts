/**
 * The heading of a card that holds several offers with the same result (final review, 6, A2).
 * Seen on the demo site with Maya's day off moved to Friday: the top of the queue is also the
 * highest place with no new missed promise and the fairest, and the heading has to read as a sentence.
 */
import { describe, expect, it, vi } from 'vitest';
import type { NameDirectory, OfferGroup, OfferView } from '../../../../shared';
import { groupHeading } from '../words';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: () => Promise.resolve({}) }, invoke: () => Promise.reject(new Error('no bridge')) }));

const names = { requests: {}, people: {}, teams: {} } as unknown as NameDirectory;

const offer = (kind: string, position: number): OfferView =>
  ({ offerId: `${kind}-${position}`, position, placement: { kind }, fairest: kind === 'fairest' ? { checked: 19, total: 19 } : undefined }) as unknown as OfferView;

const group = (position: number, kinds: string[]): OfferGroup => {
  const members = kinds.map((kind) => offer(kind, position));
  return { offer: members[0], members } as unknown as OfferGroup;
};

describe('the heading of a merged card', () => {
  it('at the top of the queue reads as one sentence', () => {
    expect(groupHeading(group(0, ['top', 'no-new-missed-promises', 'fairest']), names)).toBe(
      'At the top of the queue, which is also the highest place where nobody newly misses a promise and the fairest place',
    );
  });

  it('lower down, names the place and both reasons', () => {
    expect(groupHeading(group(2, ['no-new-missed-promises', 'fairest']), names)).toBe(
      'At place 3: the highest place where nobody newly misses a promise, and the fairest place',
    );
  });
});
