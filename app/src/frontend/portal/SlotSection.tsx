/**
 * "Pick a date that keeps everyone's promise" (wave 2, E), in the customer portal, under the
 * promise. Only the request's reporter is offered dates; for anyone else, and whenever there is
 * nothing to pick (not on a desk, done, or a problem), this section shows nothing at all, so the
 * panel looks the same as before. The customer picks; a desk lead confirms; nothing moves until then.
 */
import React, { useState } from 'react';
import { Button, Heading, Inline, Stack, Text } from '@forge/react';
import { formatDay, SLOT_WORDS, type SlotOffers } from '../../../shared';
import { Announce, useBackend, useResolver } from '../shared';

export const SlotSection = ({ requestKey }: { requestKey: string }) => {
  const backend = useBackend();
  const { state } = useResolver('getSlotOffers', { requestKey });
  /** The newest answer after a pick: wins over the first load. */
  const [latest, setLatest] = useState<SlotOffers | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const shown: SlotOffers | null = latest ?? (state.status === 'ok' ? state.data : null);
  // Not the requester, not set up, or any problem: show nothing (the promise above stays as it was).
  if (shown === null) return null;

  if (shown.state === 'picked') {
    // Announced as soon as it appears (accessibility pass).
    return (
      <Announce>
        <Text>{shown.status === 'confirmed' ? SLOT_WORDS.confirmed(formatDay(shown.date)) : SLOT_WORDS.picked(formatDay(shown.date))}</Text>
      </Announce>
    );
  }
  if (shown.state === 'none') {
    const line = SLOT_WORDS.none[shown.reason] ?? '';
    return line === '' ? null : <Text color="color.text.subtle">{line}</Text>;
  }

  const pick = async (token: string) => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await backend.invoke('pickSlot', { requestKey, token });
      if (result.ok) {
        setLatest({ state: 'picked', date: result.data.date, status: 'pending' });
      } else if (result.error.code === 'STALE' && result.error.details !== undefined) {
        setNotice(SLOT_WORDS.stale);
        setLatest(result.error.details as SlotOffers);
      } else {
        setNotice(result.error.message);
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack space="space.100">
      <Heading size="small">{SLOT_WORDS.heading}</Heading>
      {notice !== null && (
        <Announce>
          <Text>{notice}</Text>
        </Announce>
      )}
      <Text>{SLOT_WORDS.intro}</Text>
      <Inline space="space.100">
        {shown.offers.map((offer) => (
          <Button key={offer.token} isDisabled={busy} onClick={() => void pick(offer.token)}>
            {formatDay(offer.date)}
          </Button>
        ))}
      </Inline>
      <Text size="small" color="color.text.subtle">
        {SLOT_WORDS.expires}
      </Text>
    </Stack>
  );
};
