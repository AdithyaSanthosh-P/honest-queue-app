import Resolver from '@forge/resolver';
import {
  err,
  isResult,
  ok,
  RESOLVER_NAMES,
  RESOLVERS,
  type Caller,
  type ResolverName,
  type ResolverService,
  type Result,
  type ServiceTable,
  type Wiring,
} from '../../shared';
import { liveAccessCheck, liveVisibility, withMaskedDashboard, withMaskedExplanations, withMaskedOfferAnswers } from '../services/access';
import { liveDeskServices } from '../services/desk/service';
import { liveOffersServices } from '../services/offers/service';
import { liveDecisionsServices } from '../services/decisions/service';
import { liveSampleServices } from '../services/sample/service';
import { liveIntakeServices } from '../services/intake/service';
import { liveMessagesServices } from '../services/messages/service';
import { liveDashboardServices } from '../services/dashboard/service';
import { liveSlotsServices } from '../services/slots/service';
import { livePreviewServices } from '../services/preview/service';

/**
 * One Forge resolver per name in `shared/resolvers.ts` (plan T-501).
 *
 * Every call goes the same way: find the caller in the platform's context (never in the
 * payload), check the payload is an object, check access, then hand over to the service.
 * A service that throws, or answers something that isn't the envelope, answers `FAILED`
 * and the reason goes to the logs only.
 */

/** Built in: the placeholder screens and the deploy check use it. */
const BUILT_IN: ServiceTable = {
  ping: async () => ok({ message: 'Honest Queue is installed.' }),
};

/**
 * The live wiring. Lane L4's services join here as they merge. A name with no service
 * still answers "not built yet". Both builders load the platform on first use only.
 * - T-203: the access check for every resolver.
 * - T-204: the nine desk resolvers.
 * - T-205: compare, accept and explain.
 * - T-206: decisions and the portal's promise.
 * - T-207: suggested steps a lead confirms or rejects (wired after coord accepted its fixes, 13 Dec).
 * - T-208: Get started and the sample desk.
 * - Wave 2, B: the message to a customer whose request moved.
 * - Wave 2, C: the queue's plan input for the live drag preview.
 * - Wave 2, E: the customer picks a date that keeps everyone's promise; a lead confirms it.
 */
export const LIVE: Wiring = {
  services: { ...liveDeskServices(), ...withMaskedOfferAnswers(withMaskedExplanations(liveOffersServices(), liveVisibility), liveVisibility), ...liveDecisionsServices(), ...liveIntakeServices(), ...liveSampleServices(), ...liveMessagesServices(), ...withMaskedDashboard(liveDashboardServices(), liveVisibility), ...liveSlotsServices(), ...livePreviewServices(), ...BUILT_IN },
  access: liveAccessCheck,
};

interface ForgeRequest {
  payload?: unknown;
  context?: { accountId?: unknown; accountType?: unknown; extension?: unknown };
}

const ACCOUNT_TYPES = ['licensed', 'unlicensed', 'customer'] as const;

/** The caller, or `null` when nobody is signed in. */
export function callerFrom(context: ForgeRequest['context']): Caller | null {
  const accountId = context?.accountId;
  if (typeof accountId !== 'string' || accountId === '') return null;
  const rawType = context?.accountType;
  if (rawType === 'anonymous') return null;
  const accountType = (ACCOUNT_TYPES as readonly unknown[]).includes(rawType)
    ? (rawType as Caller['accountType'])
    : 'unknown';
  return { accountId, accountType, extension: context?.extension ?? null };
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Used when no access service is wired: refuses everything that isn't `anyone`. */
const failClosed = async (access: string): Promise<Result<undefined>> =>
  access === 'anyone' ? ok(undefined) : err('NO_PERMISSION');

/** Runs one resolver call. Exported for tests; the platform reaches it through `handler`. */
export async function dispatch(name: ResolverName, request: ForgeRequest, wiring: Wiring): Promise<Result<unknown>> {
  const started = Date.now();
  const result = await run(name, request, wiring);
  // One line per call, for timings on a site (T-802): the name, how long, and the answer's code.
  // Never the payload or the reply.
  console.log(`[resolver] ${name} ${Date.now() - started} ms ${result.ok ? 'ok' : result.error.code}`);
  return result;
}

async function run(name: ResolverName, request: ForgeRequest, wiring: Wiring): Promise<Result<unknown>> {
  try {
    const caller = callerFrom(request.context);
    if (!caller) return err('NO_PERMISSION', 'Sign in to use Honest Queue.');

    const payload = request.payload ?? {};
    if (!isPlainObject(payload)) return err('INVALID_INPUT');

    // `anyone` means any signed-in user, already checked above: no need to reach Jira or storage.
    const access = RESOLVERS[name];
    // A portal customer may only ever ask for their own request's promise, whatever the access
    // service would say (a second lock behind the portal's own function, review B2).
    if (caller.accountType === 'customer' && name !== 'ping' && access !== 'requester') return err('NO_PERMISSION');
    if (access !== 'anyone') {
      const allowed = wiring.access ? await wiring.access(access, name, payload, caller) : await failClosed(access);
      if (!isResult(allowed)) throw new Error('access check gave no envelope');
      if (!allowed.ok) return allowed;
    }

    const service = wiring.services[name] as ResolverService<ResolverName> | undefined;
    if (!service) return err('FAILED', `This part of Honest Queue isn't built yet (${name}).`);

    const result: unknown = await service(payload as never, caller);
    if (!isResult(result)) throw new Error('service gave no envelope');
    return result;
  } catch (error) {
    // The name and the kind of error only: no payload, no request text in the logs.
    console.error(`[resolver] ${name} failed:`, error instanceof Error ? error.name : typeof error);
    return err('FAILED');
  }
}

/**
 * The only names the portal panel's function registers. Customers can open that panel, so
 * every other resolver must not exist there at all (security review B2), not just be refused.
 */
export const PORTAL_RESOLVERS = ['ping', 'getPortalPromise', 'getSlotOffers', 'pickSlot'] as const satisfies readonly ResolverName[];

/** A Forge resolver with the given names defined on it (all of them by default). */
export function buildResolver(wiring: Wiring, names: readonly ResolverName[] = RESOLVER_NAMES): Resolver {
  const resolver = new Resolver();
  for (const name of names) {
    resolver.define(name, (request: ForgeRequest) => dispatch(name, request, wiring));
  }
  return resolver;
}

/** Function `resolver`: the agent and admin screens. */
export const handler = buildResolver(LIVE).getDefinitions();

/** Function `portal-resolver`: the customer portal panel: `ping`, `getPortalPromise`, and picking a date (wave 2, E). */
export const portalHandler = buildResolver(LIVE, PORTAL_RESOLVERS).getDefinitions();
