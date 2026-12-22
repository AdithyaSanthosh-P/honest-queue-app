/**
 * "How Honest Queue decides" (design pass): a short explainer in plain words, one press away on the
 * queue page and in the compare offers section. The ranking words match the scheduler's `fairer`
 * (src/scheduler/offers.ts): sure misses, then other requests newly late, then misses that depend on
 * a step with no size, then working days late, then the higher place (Astra's third review, 8.2).
 */
import React, { useState } from 'react';
import { Button, SectionMessage, Stack, Text } from '@forge/react';

export const HOW_IT_DECIDES = [
  'Every date comes from fixed rules, not from AI: each request’s review steps and their sizes, who can do each step, who is out, holidays, and the order of the queue. The same inputs always give the same dates.',
  'A reviewer works on one step a day, and whoever starts a step keeps it until it is done.',
  'Newly late: a request that would finish by its promised date today, but would miss it after the change.',
  'The fairest place: the places in the queue are compared by fixed rules. It picks the one with the fewest promises sure to be missed (the rush request’s own included), then the fewest other requests newly late, then the fewest that could be missed because a step has no size yet, then the fewest working days late, then the higher place. On a very large desk the search stops after 6 seconds and says how many places it checked.',
  'AI only suggests: review steps read from a request, and a draft message to a customer. A desk lead confirms every step, every decision and every message before it counts.',
  'A date on the queue, in this request’s plan or under an offer can be opened to see the days behind it.',
] as const;

export const HowItDecides = () => {
  const [open, setOpen] = useState(false);
  if (!open) {
    return (
      <Button appearance="subtle" onClick={() => setOpen(true)}>
        How Honest Queue decides
      </Button>
    );
  }
  return (
    <SectionMessage appearance="discovery" title="How Honest Queue decides">
      <Stack space="space.100">
        {HOW_IT_DECIDES.map((line) => (
          <Text key={line}>{line}</Text>
        ))}
        <Button appearance="subtle" onClick={() => setOpen(false)}>
          Close
        </Button>
      </Stack>
    </SectionMessage>
  );
};
