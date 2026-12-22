/**
 * The request panel (plan T-306, jira:issuePanel): the request's date and why, its steps and any
 * proposal, "Compare offers" and accept for a request waiting for a place, and every decision
 * that involved it. A desk lead can act; any other agent sees the same, read-only.
 */
import React, { useState } from 'react';
import { Button, Heading, SectionMessage, Stack, Text } from '@forge/react';
import type { DecisionRecord, RequestId, RequestPanelView } from '../../../shared';
import { Announce, AskRovoButton, ClockBanner, EMPTY_WORDS, FinishDate, NO_PERMISSION_WORDS, ResultView, rowDateFacts, useResolver } from '../shared';
import { DateExplanationView } from '../grid/DateExplanation';
import { CompareSection, type Settled } from './CompareSection';
import { MessageSection } from './MessageSection';
import { SlotPickSection } from './SlotPickSection';
import { RecordView } from './RecordView';
import { StepsSection } from './StepsSection';

export const RequestBody = ({
  panel,
  reload,
  rovoEnabled = false,
  openRovo = () => undefined,
}: {
  panel: RequestPanelView;
  reload: () => void;
  /** Shown only when Rovo is on for the site (architecture §9: the button is hidden otherwise). */
  rovoEnabled?: boolean;
  openRovo?: (prompt: string) => unknown;
}) => {
  const [explaining, setExplaining] = useState(false);
  const [decided, setDecided] = useState<DecisionRecord | null>(null);
  /** An accept that ended without a new decision; kept while the panel reloads (review). */
  const [settled, setSettled] = useState<Settled | null>(null);
  const request = panel.request;
  const canAct = panel.viewer.canAct;
  // The newest decision that touched this request, when it moved it: its customer can be told (wave 2, B).
  const newest = panel.decisions[0];
  const messageFor = request !== null && newest !== undefined && newest.impacts.some((impact) => impact.requestId === request.requestId) ? newest : null;
  return (
    <Stack space="space.200">
      <ClockBanner clock={panel.desk.clock} />
      {request !== null && (
        <AskRovoButton enabled={rovoEnabled} open={() => openRovo(`Explain when ${request.key} will finish, and what a rush request would do to it.`)} />
      )}
      {request !== null && (
        <Heading as="h2" size="small">
          {`${request.key} ${request.title}`}
        </Heading>
      )}
      {!canAct && <Text color="color.text.subtle">{NO_PERMISSION_WORDS.request}</Text>}
      {decided !== null && (
        <Announce><SectionMessage appearance="success" title="Accepted and recorded">
          <Text>
            {decided.impacts.length === 0
              ? 'Nothing else moved.'
              : `The record is being copied to the ${decided.impacts.length === 1 ? 'request' : `${decided.impacts.length} requests`} it moved, with an internal note on each.`}
          </Text>
        </SectionMessage></Announce>
      )}

      {settled?.kind === 'already-decided' && (
        <SectionMessage
          appearance="information"
          title={
            settled.decision.approvedBy.accountId === panel.viewer.accountId
              ? 'You already decided this, so nothing new was saved'
              : 'Another lead decided this first, so nothing new was saved'
          }
        >
          <RecordView record={settled.decision} />
        </SectionMessage>
      )}
      {settled?.kind === 'unavailable' && (
        <SectionMessage appearance="information" title="This request left the queue, so nothing was saved">
          <Text>It may have been resolved or no longer matches the desk's queue. There is nothing to compare now.</Text>
        </SectionMessage>
      )}

      {panel.membership === 'outside' && <Text>This request isn't in this desk's queue, so it has no date here.</Text>}
      {panel.membership === 'done' && <Text>This request is resolved.</Text>}
      {panel.membership === 'placed' && request !== null && (
        <Stack space="space.100">
          <FinishDate facts={rowDateFacts(request)} />
          {explaining ? (
            <DateExplanationView key={`${request.requestId}-${panel.desk.revision}`} requestId={request.requestId} surface="request" showClock={false} onClose={() => setExplaining(false)} />
          ) : (
            <Button appearance="subtle" onClick={() => setExplaining(true)}>
              Why this date?
            </Button>
          )}
        </Stack>
      )}
      {panel.membership === 'unplaced' && request !== null && (
        <Stack space="space.100">
          <Text>{EMPTY_WORDS.request}</Text>
          {canAct ? (
            <CompareSection
              requestId={request.requestId}
              rushKey={request.key}
              onAccepted={(decision) => {
                setSettled(null);
                setDecided(decision);
                reload();
              }}
              onSettled={(outcome) => {
                setSettled(outcome);
                reload();
              }}
            />
          ) : (
            <Text color="color.text.subtle">Only a desk lead can compare offers and choose its place.</Text>
          )}
        </Stack>
      )}

      {panel.membership !== 'outside' && request !== null && (
        <Stack space="space.100">
          <Heading as="h3" size="small">
            Review steps
          </Heading>
          <StepsSection panel={panel} onChanged={reload} />
        </Stack>
      )}

      {canAct && request !== null && <SlotPickSection requestId={request.requestId} />}
      {canAct && request !== null && messageFor !== null && (
        <MessageSection key={messageFor.decisionId} requestId={request.requestId} decisionId={messageFor.decisionId} rovoEnabled={rovoEnabled} openRovo={openRovo} />
      )}

      {panel.decisions.length > 0 && (
        <Stack space="space.150">
          <Heading as="h3" size="small">
            {panel.decisions.length === 1 ? 'Decision' : 'Decisions, newest first'}
          </Heading>
          {panel.decisions.map((record) => (
            <RecordView key={record.decisionId} record={record} />
          ))}
        </Stack>
      )}
    </Stack>
  );
};

/** The whole panel for one request: loading, every §9 state, then the panel. */
export const RequestScreen = ({
  requestId,
  rovoEnabled = false,
  openRovo,
}: {
  requestId: RequestId;
  rovoEnabled?: boolean;
  openRovo?: (prompt: string) => unknown;
}) => {
  const { state, reload } = useResolver('getRequestPanel', { requestId });
  return (
    <ResultView state={state} surface="request" onRetry={reload}>
      {(panel) => <RequestBody panel={panel} reload={reload} rovoEnabled={rovoEnabled} openRovo={openRovo} />}
    </ResultView>
  );
};
