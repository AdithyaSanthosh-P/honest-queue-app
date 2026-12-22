/**
 * One request's date, opened up (plan T-304): its ordered steps, who may do each, every wait in
 * plain words, and each working day. Opened from the desk view and the day grid (in a modal, so
 * it shows where the lead is looking), and from the request panel with a compared offer
 * (`preview`), so a lead sees why a date would move.
 */
import React from 'react';
import { Button, Heading, Inline, Modal, ModalBody, ModalFooter, ModalTransition, SectionMessage, SectionMessageAction, Stack, Text } from '@forge/react';
import type { DateExplanation, RequestId } from '../../../shared';
import { ClockBanner, FinishDate, finishWords, ResultView, useResolver, type DateFacts, type Surface } from '../shared';
import { dayLines, stepSummary, uncertainWords } from './words';

/** When what the server answers is newer than the queue on screen (review). */
export const CHANGED_WORDS = 'This desk changed since you opened it, so this may not match the queue.';

/** Says the desk moved on since the page loaded, with "Show the latest". */
export const ChangedNotice = ({ onShowLatest }: { onShowLatest?: () => void }) => (
  <SectionMessage
    appearance="warning"
    actions={onShowLatest === undefined ? undefined : <SectionMessageAction onClick={onShowLatest}>Show the latest</SectionMessageAction>}
  >
    {CHANGED_WORDS}
  </SectionMessage>
);

/** The heading: "Why DESK-102 finishes Thu 7 Jan" or "Why DESK-110 has no date yet". */
export function explanationTitle(data: DateExplanation): string {
  const { explanation, names } = data;
  const key = names.requests[explanation.id]?.key || 'this request';
  if (explanation.status === 'done') return `${key} is done`;
  if (explanation.finish === null) return `Why ${key} has no date yet`;
  return `Why ${key} finishes ${finishWords(factsOf(data))}`;
}

function factsOf({ explanation }: DateExplanation): DateFacts {
  return {
    status: explanation.status,
    finish: explanation.finish,
    promisedDate: explanation.promisedDate,
    late: explanation.late,
    missing: explanation.missing,
  };
}

export interface ExplanationOptions {
  onClose?: () => void;
  /** The desk revision on screen; a newer answer says the desk changed (review). */
  expectedRevision?: number;
  onShowLatest?: () => void;
  /** Off where the page already shows the sample-desk banner (review). */
  showClock?: boolean;
}

export const ExplanationView = ({
  data,
  onClose,
  expectedRevision,
  onShowLatest,
  showClock = true,
}: { data: DateExplanation } & ExplanationOptions) => {
  const { explanation, names } = data;
  const uncertain = uncertainWords(explanation.uncertainBecause, names);
  return (
    <Stack space="space.150">
      <Inline spread="space-between" alignBlock="center">
        <Heading as="h3" size="small">
          {explanationTitle(data)}
        </Heading>
        {onClose !== undefined && (
          <Button appearance="subtle" onClick={onClose}>
            Close
          </Button>
        )}
      </Inline>
      {expectedRevision !== undefined && data.deskRevision !== expectedRevision && <ChangedNotice onShowLatest={onShowLatest} />}
      {showClock && <ClockBanner clock={data.clock} />}
      <FinishDate facts={factsOf(data)} />
      {uncertain !== '' && <Text>{uncertain}</Text>}
      {explanation.steps.map((step, index) => (
        <Stack key={`step-${index}`} space="space.050">
          <Text weight="semibold">{`Step ${index + 1}. ${stepSummary(step, names, explanation.status)}`}</Text>
          {dayLines(step, names).map((line) => (
            <Text key={line} size="small" color="color.text.subtle">
              {line}
            </Text>
          ))}
        </Stack>
      ))}
      <Text size="small" color="color.text.subtle">
        {data.basis}
      </Text>
    </Stack>
  );
};

/** Asks for one request's explanation and shows it, with every state the kit knows. */
export const DateExplanationView = ({
  requestId,
  preview,
  surface = 'desk',
  ...options
}: {
  requestId: RequestId;
  /** A compared offer: explain the date as it would be under that offer. */
  preview?: { previewId: string; offerId: string };
  surface?: Surface;
} & ExplanationOptions) => {
  const { state, reload } = useResolver('explainDate', preview === undefined ? { requestId } : { requestId, preview });
  return (
    <Stack space="space.100">
      <ResultView state={state} surface={surface} onRetry={reload}>
        {(data) => <ExplanationView data={data} {...options} />}
      </ResultView>
      {/* While it loads or after a problem, the explanation's own Close isn't there: offer one here. */}
      {state.status !== 'ok' && options.onClose !== undefined && (
        <Button appearance="subtle" onClick={options.onClose}>
          Close
        </Button>
      )}
    </Stack>
  );
};

/** The explanation over the page, so it opens where the lead pressed (review): Close in the footer. */
export const ExplanationModal = ({
  requestId,
  onClose,
  ...options
}: { requestId: RequestId | null; onClose: () => void } & Omit<ExplanationOptions, 'onClose'>) => (
  <ModalTransition>
    {requestId !== null && (
      <Modal onClose={onClose} width="large" label="Why this date">
        <ModalBody>
          <DateExplanationView requestId={requestId} {...options} />
        </ModalBody>
        <ModalFooter>
          <Button appearance="primary" onClick={onClose}>
            Close
          </Button>
        </ModalFooter>
      </Modal>
    )}
  </ModalTransition>
);
