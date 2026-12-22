/**
 * One component for each state in architecture §9: loading, empty, error, no permission, not
 * configured and setting up, worded per surface. `ResultView` picks the right one for a
 * resolver call, so a screen only writes the part for when its data has arrived.
 *
 * Rovo-off is handled by `rovo.tsx` (the button is hidden). "Graph unavailable" is not built:
 * the Teamwork Graph connector is gated off (architecture ADR-007).
 */
import React, { type ReactNode } from 'react';
import { Box, Button, EmptyState, SectionMessage, SectionMessageAction, Spinner, Stack, Text } from '@forge/react';

/**
 * A live region around a result (wave 2 accessibility pass): a screen reader hears it when it
 * appears. `urgent` (a failure) is an alert, read at once; anything else is a polite status.
 */
export const Announce = ({ urgent = false, children }: { urgent?: boolean; children: React.ReactNode }) => <Box role={urgent ? 'alert' : 'status'}>{children}</Box>;
import { ERROR_MEANINGS, type AppError, type ErrorCode, type SettingUpDetails } from '../../../shared';
import type { Loadable } from './useResolver';

/** The four screens. Each says some states in its own words (architecture §9). */
export type Surface = 'start' | 'desk' | 'request' | 'portal';

export const LOADING_WORDS: Readonly<Record<Surface, string>> = {
  start: 'Loading…',
  desk: 'Loading the desk…',
  request: 'Loading…',
  portal: 'Loading…',
};

/** A spinner with words, for screen readers and for anyone waiting. */
export const Loading = ({ surface, label }: { surface: Surface; label?: string }) => (
  <Stack space="space.100" alignInline="center">
    {/* No label on the spinner: the words below say it, and a label would be read twice. */}
    <Spinner size="medium" />
    <Text>{label ?? LOADING_WORDS[surface]}</Text>
  </Stack>
);

/** What each surface says when it has nothing to show yet (architecture §9, Empty). */
export const EMPTY_WORDS: Readonly<Record<Surface, string>> = {
  start: 'No service space yet: create a sample desk or pick one.',
  desk: "No requests in this desk's queue.",
  request: "This request has no place in the queue yet.",
  portal: 'No promised date yet.',
};

/** Nothing to show yet, and what to do about it. */
export const EmptyMessage = ({
  header,
  description,
  action,
}: {
  header: string;
  description?: string;
  action?: { label: string; onClick: () => void };
}) => (
  <EmptyState
    width="narrow"
    header={header}
    description={description}
    primaryAction={action === undefined ? undefined : <Button appearance="primary" onClick={action.onClick}>{action.label}</Button>}
  />
);

/** What each surface says when the person may not see it (architecture §9). `null`: show nothing. */
export const NO_PERMISSION_WORDS: Readonly<Record<Surface, string | null>> = {
  start: 'Ask a Jira admin to set this up.',
  desk: 'You need to be an agent in this service space to see its desk.',
  request: "You can see this request but you can't change its plan.",
  portal: null,
};

/** What each surface says when the space has no desk yet. `null`: show nothing. */
export const NOT_CONFIGURED_WORDS: Readonly<Record<Surface, string | null>> = {
  start: 'This service space has no desk yet. Set one up below.',
  desk: "This service space doesn't have a desk yet.",
  request: "This service space doesn't have a desk yet.",
  portal: null,
};

/** The one line a customer ever sees for a problem: nothing about any other request. */
export const PORTAL_PROBLEM_WORDS = "This can't be shown right now.";

/** "Setting up" says only that this page tries again by itself (not also "try again in a minute"). */
export const SETTING_UP_WORDS = 'Honest Queue is setting up. This takes 2 to 3 minutes the first time; this page will try again by itself.';

type Appearance = 'error' | 'warning' | 'information';

const TITLES: Readonly<Record<ErrorCode, { title: string; appearance: Appearance }>> = {
  NOT_VISIBLE: { title: "You can't see this", appearance: 'information' },
  NOT_FOUND: { title: 'Not found', appearance: 'information' },
  INCOMPLETE: { title: 'Some inputs are missing', appearance: 'information' },
  STALE: { title: 'This changed since you looked', appearance: 'warning' },
  NO_PERMISSION: { title: 'No access', appearance: 'information' },
  NOT_CONFIGURED: { title: 'Not set up yet', appearance: 'information' },
  SETTING_UP: { title: 'Setting up', appearance: 'information' },
  INVALID_INPUT: { title: "That didn't work", appearance: 'warning' },
  TOO_LARGE: { title: 'Too large', appearance: 'warning' },
  FAILED: { title: 'Something went wrong', appearance: 'error' },
};

/** Errors worth trying again: the problem may well be gone on the next try. */
const RETRYABLE: ReadonlySet<ErrorCode> = new Set<ErrorCode>(['FAILED', 'SETTING_UP', 'STALE', 'NOT_FOUND']);

/**
 * A resolver's error, shown the way §9 says for this surface. Uses the server's own message (it
 * is plain words), and the shared meaning when there is none. On the portal, only one plain line,
 * and nothing at all when the customer may not see it.
 */
export const ErrorState = ({
  error,
  surface,
  onRetry,
  onSetUp,
}: {
  error: AppError;
  surface: Surface;
  onRetry?: () => void;
  /** For "not configured" on the desk: go to Get started. */
  onSetUp?: () => void;
}) => {
  if (surface === 'portal') {
    if (error.code === 'NO_PERMISSION' || error.code === 'NOT_CONFIGURED' || error.code === 'NOT_VISIBLE' || error.code === 'NOT_FOUND') {
      return null;
    }
    return <Text>{PORTAL_PROBLEM_WORDS}</Text>;
  }
  // A storage setup pending over 15 minutes: on the admin page, how far it got and a way to start it
  // again (coord). Pressing it asks again, which queues the setup once more.
  const progress = (error.details as SettingUpDetails | undefined)?.progress;
  if (error.code === 'SETTING_UP' && surface === 'start' && progress?.stuck === true) {
    return (
      <SectionMessage
        appearance="warning"
        title="Setup is taking longer than it should"
        actions={onRetry === undefined ? undefined : <SectionMessageAction onClick={onRetry}>Try setup again</SectionMessageAction>}
      >
        {`Setup: ${progress.done} of ${progress.total} steps done. Honest Queue keeps trying by itself; you can also start it again now.`}
      </SectionMessage>
    );
  }
  if (error.code === 'NO_PERMISSION') {
    // The server says what was refused (seeing the desk, or changing it); the screen's own line is only a fallback.
    return (
      <SectionMessage appearance="information">
        {error.message || NO_PERMISSION_WORDS[surface] || ERROR_MEANINGS.NO_PERMISSION}
      </SectionMessage>
    );
  }
  if (error.code === 'NOT_CONFIGURED') {
    const words = NOT_CONFIGURED_WORDS[surface] ?? ERROR_MEANINGS.NOT_CONFIGURED;
    return (
      <EmptyMessage
        header={words}
        description={surface === 'start' ? undefined : 'An admin can set one up from Apps, Honest Queue, Get started.'}
        action={onSetUp === undefined ? undefined : { label: 'Set up this desk', onClick: onSetUp }}
      />
    );
  }
  const { title, appearance } = TITLES[error.code];
  const message = error.code === 'SETTING_UP' ? SETTING_UP_WORDS : error.message || ERROR_MEANINGS[error.code];
  const canRetry = onRetry !== undefined && RETRYABLE.has(error.code);
  return (
    <Announce urgent={appearance === 'error'}>
      <SectionMessage
        appearance={appearance}
        title={title}
        actions={canRetry ? <SectionMessageAction onClick={onRetry}>Try again</SectionMessageAction> : undefined}
      >
        {message}
      </SectionMessage>
    </Announce>
  );
};

/**
 * Shows the right state for one resolver call: loading, then the error state or `children` with
 * the data. A screen writes only its "ready" part.
 */
export function ResultView<T, E extends AppError>({
  state,
  surface,
  onRetry,
  onSetUp,
  children,
}: {
  state: Loadable<T, E>;
  surface: Surface;
  onRetry?: () => void;
  onSetUp?: () => void;
  children: (data: T) => ReactNode;
}) {
  if (state.status === 'loading') return <Loading surface={surface} />;
  if (state.status === 'error') return <ErrorState error={state.error} surface={surface} onRetry={onRetry} onSetUp={onSetUp} />;
  return <>{children(state.data)}</>;
}
