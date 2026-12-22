/**
 * The only file in the kit that touches `@forge/bridge`. Screens import from here on a site;
 * tests and the gallery use the stand-in services instead, so they never load the bridge.
 */
import { invoke, rovo } from '@forge/bridge';
import { ROVO_AGENT_KEY, ROVO_AGENT_NAME } from '../../../shared';
import { createBridgeBackend, type InvokeFunction } from './backend';

/** The real back end: every resolver, answering with the result envelope. */
export const bridgeBackend = createBridgeBackend(invoke as InvokeFunction);

/** Whether Rovo is on for this site. */
export const rovoIsEnabled = (): Promise<boolean> => rovo.isEnabled();

/** Opens a Rovo chat with the app's agent, with a first question already typed. */
export function openRovo(prompt: string): Promise<unknown> {
  return rovo.open({ type: 'forge', agentKey: ROVO_AGENT_KEY, agentName: ROVO_AGENT_NAME, prompt });
}
