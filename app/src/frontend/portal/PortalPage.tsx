/**
 * The portal panel as it runs on a site (jiraServiceManagement:portalRequestDetailPanel, plan
 * T-307). The panel's context names the request (`request.key`, docs/research.md §1); the promise
 * comes from `getPortalPromise`, which the server checks against the customer who opened it.
 *
 * `index.tsx` mounts this page.
 */
import React, { useEffect, useState } from 'react';
import { Stack, Text } from '@forge/react';
import { view } from '@forge/bridge';
import { BackendProvider, Loading, PORTAL_PROBLEM_WORDS } from '../shared';
import { bridgeBackend } from '../shared/forge';
import { PortalScreen } from './PortalScreen';
import { SlotSection } from './SlotSection';

/** The request's key from the panel's context, or `null` when the context has none. */
export function requestKeyOf(context: { extension?: unknown }): string | null {
  const request = (context.extension as { request?: { key?: unknown } } | undefined)?.request;
  const key = request?.key;
  return typeof key === 'string' && key.trim() !== '' ? key : null;
}

export const PortalPage = () => {
  const [requestKey, setRequestKey] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    view
      .getContext()
      .then((context) => setRequestKey(requestKeyOf(context)))
      .catch(() => setRequestKey(null));
  }, []);
  if (requestKey === undefined) return <Loading surface="portal" />;
  // A customer gets the same one line for every problem (architecture §9).
  if (requestKey === null) return <Text>{PORTAL_PROBLEM_WORDS}</Text>;
  return (
    <BackendProvider backend={bridgeBackend}>
      <Stack space="space.200">
        <PortalScreen requestKey={requestKey} />
        {/* Wave 2, E: only the request's reporter sees anything here. */}
        <SlotSection requestKey={requestKey} />
      </Stack>
    </BackendProvider>
  );
};
