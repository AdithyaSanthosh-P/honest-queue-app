/**
 * The promise dashboard gadget's edit view (jira:dashboardGadget `edit`, wave 2 D): pick the desk, then
 * `view.submit` saves it as the gadget's configuration (Forge's submit API for gadget edit views).
 */
import React from 'react';
import ForgeReconciler, { useProductContext } from '@forge/react';
import { view } from '@forge/bridge';
import { BackendProvider, Loading } from '../shared';
import { bridgeBackend } from '../shared/forge';
import { deskOfConfig, GadgetEdit } from './GadgetScreens';

const GadgetEditPage = () => {
  const context = useProductContext();
  if (context === undefined) return <Loading surface="desk" />;
  const configuration = (context.extension as { gadgetConfiguration?: unknown } | undefined)?.gadgetConfiguration;
  return (
    <BackendProvider backend={bridgeBackend}>
      <GadgetEdit current={deskOfConfig(configuration)} onSave={async (config) => view.submit(config)} />
    </BackendProvider>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <GadgetEditPage />
  </React.StrictMode>,
);
