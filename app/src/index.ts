/**
 * Every function the manifest names is exported from here
 * (`handler: index.<name>`). Each lives in `handlers/`.
 */
export { handler, portalHandler } from './handlers/resolvers';
export { actCompareOffers, actExplainDate, actGetDecision, actListDesk, actPromiseStats, actProposeSteps, actSaveCustomerDraft } from './handlers/actions';
export { onDaily, onInstalled, onIssueEvent } from './handlers/triggers';
export { mirrorConsumer } from './handlers/consumer';
export { automationCheckImpact } from './handlers/automation';
