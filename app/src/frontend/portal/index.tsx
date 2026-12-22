/** Portal promise (jiraServiceManagement:portalRequestDetailPanel), served by its own portal-resolver function (ping and getPortalPromise only). */
import React from 'react';
import ForgeReconciler from '@forge/react';
import { PortalPage } from './PortalPage';

ForgeReconciler.render(
  <React.StrictMode>
    <PortalPage />
  </React.StrictMode>,
);
