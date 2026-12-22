/**
 * The customer's picked date (wave 2, E), on the request panel, for a desk lead. The customer picked
 * one of the dates that keep everyone's promise; the lead confirms it (Honest Queue checks again,
 * places or moves the request only if it must, and sets the promised date) or declines it (the
 * customer can pick again). Shows nothing when there is no pick.
 */
import React, { useState } from 'react';
import { Button, Heading, Inline, Stack, Text } from '@forge/react';
import { formatDay, type RequestId, type SlotPickView } from '../../../shared';
import { useBackend, useResolver } from '../shared';

export const SLOT_PICK_WORDS = {
  heading: 'The customer picked a date',
  picked: (date: string) => `The customer picked ${date}, from the dates that keep everyone's promise.`,
  safe: "It still keeps everyone's promise.",
  unsafe: "This date would now make someone else's request late. Decline it, and the customer can pick again.",
  moves: 'Confirming moves this request up the queue to finish by then. Nobody else becomes late.',
  promiseOnly: 'It already finishes by then, so confirming only sets its promised date.',
  confirmed: (date: string) => `Confirmed: ${date} is now its promised date.`,
  declined: 'Declined. The customer can pick another date.',
  confirming: 'This date is being confirmed right now. Look again in a moment.',
} as const;

export const SlotPickSection = ({ requestId }: { requestId: RequestId }) => {
  const backend = useBackend();
  const { state } = useResolver('getSlotPick', { requestId });
  const [latest, setLatest] = useState<SlotPickView | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const view = latest ?? (state.status === 'ok' ? state.data : null);
  if (view === null || view.state === 'none') return null;
  const day = formatDay(view.date);
  if (view.state === 'confirmed') return <Text>{SLOT_PICK_WORDS.confirmed(day)}</Text>;
  if (view.state === 'declined') return <Text>{SLOT_PICK_WORDS.declined}</Text>;

  const decide = async (decision: 'confirm' | 'decline') => {
    setBusy(true);
    setNotice(null);
    try {
      const result = await backend.invoke('decideSlotPick', { requestId, decision, expectedRevision: view.deskRevision, pickId: view.pickId });
      if (result.ok) setLatest(result.data);
      else {
        setNotice(result.error.message);
        if (result.error.code === 'STALE' && result.error.details !== undefined) setLatest(result.error.details as SlotPickView);
      }
    } finally {
      setBusy(false);
    }
  };

  // Being confirmed right now (`stillSafe: null`), by another lead or in another tab: never called
  // safe, nothing to press until it settles (Astra's third review, 3.2). A confirm cut off midway
  // lapses after a minute, and the pick then comes back with its buttons.
  if (view.stillSafe === null) {
    return (
      <Stack space="space.100">
        <Heading size="small">{SLOT_PICK_WORDS.heading}</Heading>
        <Text>{SLOT_PICK_WORDS.picked(day)}</Text>
        {notice !== null && <Text>{notice}</Text>}
        <Text>{SLOT_PICK_WORDS.confirming}</Text>
      </Stack>
    );
  }

  return (
    <Stack space="space.100">
      <Heading size="small">{SLOT_PICK_WORDS.heading}</Heading>
      <Text>{SLOT_PICK_WORDS.picked(day)}</Text>
      {notice !== null && <Text>{notice}</Text>}
      <Text>{view.stillSafe === true ? SLOT_PICK_WORDS.safe : SLOT_PICK_WORDS.unsafe}</Text>
      {view.stillSafe === true && view.moves !== null && <Text color="color.text.subtle">{view.moves ? SLOT_PICK_WORDS.moves : SLOT_PICK_WORDS.promiseOnly}</Text>}
      <Inline space="space.100">
        {view.stillSafe === true && (
          <Button appearance="primary" isDisabled={busy} onClick={() => void decide('confirm')}>
            {`Confirm ${day}`}
          </Button>
        )}
        <Button isDisabled={busy} onClick={() => void decide('decline')}>
          Decline
        </Button>
      </Inline>
    </Stack>
  );
};
