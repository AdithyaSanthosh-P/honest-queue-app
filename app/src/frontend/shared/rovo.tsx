import React, { useEffect, useState } from 'react';
import { Button, Stack, Text } from '@forge/react';

/**
 * Whether Rovo is on for this site. Starts `false` and stays `false` on any failure, so the
 * "Ask Rovo" button only ever appears when Rovo is known to be on (architecture §9, Rovo off).
 */
export function useRovoEnabled(isEnabled: () => Promise<boolean>): boolean {
  const [enabled, setEnabled] = useState(false);
  useEffect(() => {
    let current = true;
    isEnabled()
      .then((on) => {
        if (current) setEnabled(on === true);
      })
      .catch(() => {
        if (current) setEnabled(false);
      });
    return () => {
      current = false;
    };
  }, [isEnabled]);
  return enabled;
}

export const ROVO_DID_NOT_OPEN = "Rovo didn't open. Try again, or use Rovo from the top of Jira.";

/**
 * "Ask Rovo", shown only when Rovo is on. `open` starts a chat with the app's agent; if it fails,
 * a plain line says so instead of nothing happening.
 */
export const AskRovoButton = ({ enabled, open }: { enabled: boolean; open: () => unknown }) => {
  const [failed, setFailed] = useState(false);
  if (!enabled) return null;
  const onClick = async () => {
    setFailed(false);
    try {
      await open();
    } catch {
      setFailed(true);
    }
  };
  return (
    <Stack space="space.050">
      <Button appearance="rovo" onClick={() => void onClick()}>
        Ask Rovo
      </Button>
      {failed && <Text color="color.text.subtle">{ROVO_DID_NOT_OPEN}</Text>}
    </Stack>
  );
};
