/**
 * The Jira Automation action (wave 2, J): "Honest Queue: check promise impact".
 *
 * Declared with the `action` module and listed in an `automation:actionProvider`, so only Automation
 * shows it (Forge manifest reference, "Action" for Automation). It is NOT one of the Rovo or MCP
 * tools in `actions.ts`: the agent and `rovo:mcp` never list it.
 */
import type { IsoDate } from './dates';

export const AUTOMATION_PROVIDER_KEY = 'hq-automation';
export const CHECK_IMPACT_ACTION_KEY = 'check-promise-impact';
export const CHECK_IMPACT_FUNCTION_KEY = 'automation-check-impact';
export const CHECK_IMPACT_CONFIG_RESOURCE = 'automation-config';
export const AUTOMATION_ACTION_KEYS: readonly string[] = [CHECK_IMPACT_ACTION_KEY];

/** The action's one input: the request to weigh, usually the smart value `{{issue.key}}`. */
export interface CheckImpactInputs {
  requestKey: string;
}

/**
 * What later steps of a rule can use as smart values. "Taken now" means at the top of the queue,
 * against the desk as saved, with Jira's due date. Counts and dates only: the output can end up in
 * an email or a chat message, so it never names another request.
 */
export interface CheckImpactOutputs {
  /** How many requests would newly miss their promised date if it were taken now. */
  newlyLate: number;
  /** The highest place (1 first) where nobody newly misses a promise; `null` if there is none. */
  safePlace: number | null;
  /** The fairest place (1 first): fewest sure misses, then possible misses, then days late (F); `null` if none. */
  fairestPlace: number | null;
  /** When it would finish if taken now; `null` if it can't be dated yet. */
  rushFinish: IsoDate | null;
  /** One line in plain words. */
  summary: string;
}

/** What the action answers: the outputs, or errors that stop the rule (shown in its audit log). */
export type CheckImpactReply = CheckImpactOutputs | { errors: Array<{ message: string }> };
