/**
 * Get started (jira:adminPage, also the app's "Get started" page): pick or create a space, set up
 * a desk, build the sample desk (T-302). In the development environment the page also shows every
 * state of the front-end kit (T-301, Verify), so it can be checked on the demo site.
 */
import React from 'react';
import ForgeReconciler, { Stack, useProductContext } from '@forge/react';
import { BackendProvider } from '../shared';
import { bridgeBackend } from '../shared/forge';
import { KitGallery } from '../gallery/Gallery';
import { StartScreen } from './StartScreen';

const App = () => {
  const context = useProductContext();
  return (
    <BackendProvider backend={bridgeBackend}>
      <Stack space="space.300">
        <StartScreen />
        {context?.environmentType === 'DEVELOPMENT' && <KitGallery />}
      </Stack>
    </BackendProvider>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
