/**
 * The request panel as it runs on a site (jira:issuePanel, plan T-306). The panel's context names
 * the issue (`issue.id`); everything else comes from the resolvers through the front-end kit.
 *
 * `index.tsx` mounts this page.
 */
import React, { useEffect, useState } from 'react';
import { SectionMessage } from '@forge/react';
import { view } from '@forge/bridge';
import { Announce, BackendProvider, Loading, useRovoEnabled } from '../shared';
import { bridgeBackend, openRovo, rovoIsEnabled } from '../shared/forge';
import { RequestScreen } from './RequestScreen';

/** The issue's ID from the panel context, or `null` when the context has none. */
export function issueIdOf(context: { extension?: unknown }): string | null {
  const id = (context.extension as { issue?: { id?: unknown } } | undefined)?.issue?.id;
  if (typeof id === 'string' && id.trim() !== '') return id;
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return null;
}

export const RequestPage = () => {
  const [requestId, setRequestId] = useState<string | null | undefined>(undefined);
  const rovoEnabled = useRovoEnabled(rovoIsEnabled);
  useEffect(() => {
    view
      .getContext()
      .then((context) => setRequestId(issueIdOf(context)))
      .catch(() => setRequestId(null));
  }, []);
  if (requestId === undefined) return <Loading surface="request" />;
  if (requestId === null) {
    return <Announce urgent><SectionMessage appearance="error">This panel could not tell which request it is on. Reload the page.</SectionMessage></Announce>;
  }
  return (
    <BackendProvider backend={bridgeBackend}>
      <RequestScreen requestId={requestId} rovoEnabled={rovoEnabled} openRovo={openRovo} />
    </BackendProvider>
  );
};
