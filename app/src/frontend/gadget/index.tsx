/**
 * The promise dashboard gadget's view (jira:dashboardGadget, wave 2 D): the desk saved in the
 * gadget's configuration (`extension.gadgetConfiguration`, Forge's extension context for gadgets).
 */
import React from 'react';
import ForgeReconciler, { useProductContext } from '@forge/react';
import { BackendProvider, Loading } from '../shared';
import { bridgeBackend } from '../shared/forge';
import { deskOfConfig, GadgetView } from './GadgetScreens';

const GadgetPage = () => {
  const context = useProductContext();
  if (context === undefined) return <Loading surface="desk" />;
  const configuration = (context.extension as { gadgetConfiguration?: unknown } | undefined)?.gadgetConfiguration;
  return (
    <BackendProvider backend={bridgeBackend}>
      <GadgetView deskId={deskOfConfig(configuration)} />
    </BackendProvider>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <GadgetPage />
  </React.StrictMode>,
);
