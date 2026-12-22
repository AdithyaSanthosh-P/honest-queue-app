/**
 * The requester's promise in the customer portal (plan T-307, architecture §9 "Portal promise").
 *
 * One resolver call, `getPortalPromise` with this request's key and nothing else. The server
 * answers only for the request's own reporter or participant, with customer-safe fields; this
 * screen reads only the fields it shows, so anything else in a reply never reaches the page.
 *
 *  - No promised date: "No promised date yet."
 *  - A promise: the promised date, the date expected now and whether that is on time, and, if an
 *    approved decision moved the request, the day and the kind of reason. "On time" only for a date
 *    the plan is sure of; otherwise the team needs more information (final review #7).
 *  - On the sample desk, a notice first: its dates are pinned to one day.
 *  - A problem: "We can't show this right now." No permission, not visible or not set up: nothing.
 */
import React from 'react';
import { Inline, Lozenge, SectionMessage, Stack, Text } from '@forge/react';
import { EMPTY_WORDS, ResultView, useResolver } from '../shared';
import { EXPECTED_NOTE, expectedLine, movedLine, promisedLine, SAMPLE_WORDS, type ShownPromise } from './words';

export const PromiseView = ({ promise }: { promise: ShownPromise }) => (
  <Stack space="space.100">
    {promise.sample === true && (
      <SectionMessage appearance="information">
        <Text>{SAMPLE_WORDS}</Text>
      </SectionMessage>
    )}
    <Inline space="space.100" alignBlock="center">
      <Text weight="semibold">{promisedLine(promise.promisedDate)}</Text>
      {promise.expectedFinish !== null && promise.expected === 'on-time' && <Lozenge appearance="success">On time</Lozenge>}
      {promise.expectedFinish !== null && promise.expected === 'late' && <Lozenge appearance="moved">Later than promised</Lozenge>}
    </Inline>
    <Text>{expectedLine(promise)}</Text>
    {promise.moved !== null && <Text>{movedLine(promise.moved)}</Text>}
    {(promise.expected === 'on-time' || promise.expected === 'late') && promise.expectedFinish !== null && (
      <Text size="small" color="color.text.subtle">
        {EXPECTED_NOTE}
      </Text>
    )}
  </Stack>
);

export const PortalScreen = ({ requestKey }: { requestKey: string }) => {
  // No "Try again" on the portal: a customer gets one plain line (§9). "Setting up" retries by itself.
  const { state } = useResolver('getPortalPromise', { requestKey });
  return (
    <ResultView state={state} surface="portal">
      {(promise) => (promise.state === 'promised' ? <PromiseView promise={promise} /> : <Text>{EMPTY_WORDS.portal}</Text>)}
    </ResultView>
  );
};
