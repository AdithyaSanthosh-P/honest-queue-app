/**
 * How the handlers reach the services (plan T-501).
 *
 * `src/handlers/resolvers.ts` defines one Forge resolver per name in `RESOLVERS`.
 * Each one finds who is calling, checks access, then calls the service for that
 * name. The services (lane L4, `src/services/**`) fill in a `ServiceTable`; a name
 * with no service yet answers `FAILED` with "not built yet", never stand-in data.
 *
 * Nothing here imports from `@forge/*`: the caller is plain data the handler copies
 * out of the platform's context.
 */
import type { Access, RequestOf, ResolverName, ResultOf } from './resolvers';
import type { Result } from './result';

/** Who is calling, as the platform told the handler. Never taken from the payload. */
export interface Caller {
  /** The signed-in Atlassian account. Every resolver needs one; without it the call is refused. */
  accountId: string;
  /**
   * `licensed`, `unlicensed` or `customer` (a portal customer), as Forge reports it.
   * `anonymous` callers never get this far. Source: Forge resolver reference, `context`.
   */
  accountType: 'licensed' | 'unlicensed' | 'customer' | 'unknown';
  /**
   * The module's context as Forge sent it (`context.extension`): the issue or project
   * the screen is on, or the portal request. Services that take an ID in the payload
   * check it against this where it applies (the portal panel's request key, for one).
   */
  extension: unknown;
}

/** One service: the checked payload and the caller in, the envelope out. */
export type ResolverService<K extends ResolverName> = (request: RequestOf<K>, caller: Caller) => Promise<ResultOf<K>>;

/** The services built so far, by resolver name. */
export type ServiceTable = { [K in ResolverName]?: ResolverService<K> };

/**
 * Checks that `caller` may call `name`, whose rule is `access`, with `request`.
 * Answers `ok(undefined)` to let the call through, or the error to send back
 * (`NO_PERMISSION`, `NOT_VISIBLE`, `NOT_CONFIGURED`, `SETTING_UP`).
 */
export type AccessCheck = (
  access: Access,
  name: ResolverName,
  request: unknown,
  caller: Caller,
) => Promise<Result<undefined>>;

/** What the resolver handler is built from. */
export interface Wiring {
  services: ServiceTable;
  /**
   * The access service. Leave it out and only `anyone` resolvers are let through:
   * the handler fails closed until lane L4's access rules exist.
   */
  access?: AccessCheck;
}
