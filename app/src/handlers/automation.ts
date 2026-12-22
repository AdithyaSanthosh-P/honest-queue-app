/**
 * The function behind the Automation action "Honest Queue: check promise impact" (wave 2, J).
 * Never throws: Automation shows only a generic message for a thrown error, so every failure becomes
 * `{ errors }` with plain words for the rule's audit log. Logs name the kind of error only, no inputs.
 */
import type { CheckImpactReply } from '../../shared/automation';
import { checkImpact, type AutomationContext, type AutomationDeps, type CheckImpactPayload } from '../services/automation/service';
import { classifySqlError } from '../store/sql';

const SETTING_UP = 'Honest Queue is setting up; try again in 2 to 3 minutes.';
const TRY_LATER = 'Honest Queue could not check this just now. Try the rule again in a few minutes.';

export function checkImpactHandler(deps: () => Promise<AutomationDeps>) {
  return async (payload: CheckImpactPayload, context: AutomationContext): Promise<CheckImpactReply> => {
    try {
      return await checkImpact(await deps(), payload ?? {}, context ?? {});
    } catch (thrown) {
      if (classifySqlError(thrown).kind === 'no-table') return { errors: [{ message: SETTING_UP }] };
      console.error('[automation] check-promise-impact failed:', thrown instanceof Error ? thrown.name : typeof thrown);
      return { errors: [{ message: TRY_LATER }] };
    }
  };
}

async function liveDeps(): Promise<AutomationDeps> {
  const [{ forgeTransport, jiraClient }, { forgeRunner }, { sqlTables }] = await Promise.all([import('../jira/client'), import('../store/sql'), import('../store/tables')]);
  return { tables: sqlTables(await forgeRunner()), jira: jiraClient(await forgeTransport()), now: () => new Date().toISOString() };
}

export const automationCheckImpact = checkImpactHandler(liveDeps);
