/**
 * The desk page as it runs on a site (jiraServiceManagement:queuePage, plan T-303). The page's
 * context names the service space (`project.id`; there is no queue ID, docs/research.md §1);
 * everything else comes from the resolvers through the front-end kit.
 *
 * Three tabs: the queue, the promise dashboard (wave 2, D), and the desk's settings (there is no separate settings module, so they live
 * here). `index.tsx` mounts this page.
 */
import React, { useEffect, useState } from 'react';
import { SectionMessage, Tab, TabList, TabPanel, Tabs } from '@forge/react';
import { view } from '@forge/bridge';
import { Announce, BackendProvider, Loading, ResultView, useResolver, useRovoEnabled } from '../shared';
import { DashboardScreen } from '../dashboard/DashboardScreen';
import { SettingsScreen } from '../settings/SettingsScreen';
import { bridgeBackend, openRovo, rovoIsEnabled } from '../shared/forge';
import { DeskScreen } from './DeskScreen';

/** The service space's ID from the page context, or `null` when the context has none. */
export function projectIdOf(context: { extension?: unknown }): string | null {
  const project = (context.extension as { project?: { id?: unknown } } | undefined)?.project;
  const id = project?.id;
  if (typeof id === 'string' && id !== '') return id;
  if (typeof id === 'number') return String(id);
  return null;
}

export const DeskPage = () => {
  const [projectId, setProjectId] = useState<string | null | undefined>(undefined);
  const rovoEnabled = useRovoEnabled(rovoIsEnabled);
  useEffect(() => {
    view
      .getContext()
      .then((context) => setProjectId(projectIdOf(context)))
      .catch(() => setProjectId(null));
  }, []);
  if (projectId === undefined) return <Loading surface="desk" />;
  if (projectId === null) {
    return <Announce urgent><SectionMessage appearance="error">This page could not tell which service space it is in. Reload the page.</SectionMessage></Announce>;
  }
  return (
    <BackendProvider backend={bridgeBackend}>
      <DeskTabs projectId={projectId} rovoEnabled={rovoEnabled} />
    </BackendProvider>
  );
};

/** The dashboard tab (wave 2, D): finds the space's desk, then shows its promise dashboard. */
const DeskDashboardTab = ({ projectId }: { projectId: string }) => {
  const { state, reload } = useResolver('getDesk', { projectId });
  return (
    <ResultView state={state} surface="desk" onRetry={reload}>
      {(desk) => <DashboardScreen deskId={desk.desk.deskId} />}
    </ResultView>
  );
};

/** The settings tab: finds the space's desk, then shows its settings. */
const DeskSettingsTab = ({ projectId }: { projectId: string }) => {
  const { state, reload } = useResolver('getDesk', { projectId });
  return (
    <ResultView state={state} surface="desk" onRetry={reload}>
      {(desk) => <SettingsScreen deskId={desk.desk.deskId} />}
    </ResultView>
  );
};

export const DeskTabs = ({ projectId, rovoEnabled }: { projectId: string; rovoEnabled: boolean }) => (
  <Tabs id="hq-desk-tabs">
    <TabList>
      <Tab>Queue</Tab>
      <Tab>Dashboard</Tab>
      <Tab>Settings</Tab>
    </TabList>
    <TabPanel>
      <DeskScreen projectId={projectId} rovoEnabled={rovoEnabled} openRovo={openRovo} />
    </TabPanel>
    <TabPanel>
      <DeskDashboardTab projectId={projectId} />
    </TabPanel>
    <TabPanel>
      <DeskSettingsTab projectId={projectId} />
    </TabPanel>
  </Tabs>
);
