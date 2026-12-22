/**
 * The promise dashboard as a Jira dashboard gadget (wave 2, D). The view shows one desk's dashboard,
 * compact; the edit view lets the person pick which of their desks it shows, from the desks they can
 * see as an agent (`listMyDesks`). The gadget keeps only the desk's ID in its configuration.
 */
import React, { useState } from 'react';
import { Button, Inline, Label, SectionMessage, Select, Stack, Text } from '@forge/react';
import type { DeskId } from '../../../shared';
import { DashboardView } from '../dashboard/DashboardScreen';
import { ResultView, useResolver } from '../shared';

/** What the gadget saves: the desk it shows. */
export interface GadgetConfig {
  deskId: DeskId;
}

/** Reads the saved desk out of the gadget's configuration, or `null` when none is saved yet. */
export function deskOfConfig(configuration: unknown): DeskId | null {
  const deskId = (configuration as { deskId?: unknown } | null | undefined)?.deskId;
  return typeof deskId === 'string' && deskId !== '' ? deskId : null;
}

const DeskDashboard = ({ deskId }: { deskId: DeskId }) => {
  const { state, reload } = useResolver('getDashboard', { deskId });
  return (
    <ResultView state={state} surface="desk" onRetry={reload}>
      {(board) => <DashboardView board={board} compact />}
    </ResultView>
  );
};

export const GadgetView = ({ deskId }: { deskId: DeskId | null }) =>
  deskId === null ? (
    <SectionMessage appearance="information" title="No desk picked yet">
      <Text>Pick a desk: choose Edit on this gadget, then the desk to show.</Text>
    </SectionMessage>
  ) : (
    <DeskDashboard deskId={deskId} />
  );

export const GadgetEdit = ({ current, onSave }: { current: DeskId | null; onSave: (config: GadgetConfig) => Promise<void> }) => {
  const { state, reload } = useResolver('listMyDesks');
  const [picked, setPicked] = useState<DeskId | null>(current);
  const [saving, setSaving] = useState(false);
  return (
    <ResultView state={state} surface="desk" onRetry={reload}>
      {(desks) => {
        if (desks.length === 0) return <Text>You're not an agent of any service space with an Honest Queue desk.</Text>;
        const options = desks.map((desk) => ({ label: desk.isSample ? `${desk.projectKey} (sample desk)` : desk.projectKey, value: desk.deskId }));
        return (
          <Stack space="space.150">
            <Stack space="space.050">
              <Label labelFor="hq-gadget-desk">Desk</Label>
              <Select
                inputId="hq-gadget-desk"
                options={options}
                value={options.find((option) => option.value === picked) ?? null}
                onChange={(option: { value: string } | null) => setPicked(option === null ? null : option.value)}
              />
              <Text size="small" color="color.text.subtle">
                The service spaces where you are an agent and a desk is set up.
              </Text>
            </Stack>
            <Inline space="space.100">
              <Button
                appearance="primary"
                isDisabled={picked === null || saving}
                onClick={async () => {
                  if (picked === null) return;
                  setSaving(true);
                  try {
                    await onSave({ deskId: picked });
                  } finally {
                    setSaving(false);
                  }
                }}
              >
                Save
              </Button>
            </Inline>
          </Stack>
        );
      }}
    </ResultView>
  );
};
