/**
 * The scheduler: plain code that turns a desk's recorded inputs into dates.
 * Its types live in `shared/scheduler.ts`. Nothing here imports from `@forge/*`.
 */
import type { Scheduler } from '../../shared/scheduler';
import { explain } from './explain';
import { compareOffers, firstPlaceWithNoNewMissedPromises, impactsBetween } from './offers';
import { rollForward } from './roll-forward';
import { schedule } from './schedule';

export { DEFAULT_POLICY } from '../../shared/scheduler';
export { DEFAULT_HORIZON_DAYS, resolvePolicy } from './engine';
export { insertRequest, type QueuePosition } from './queue';
export { SchedulerError } from './errors';
export { compareOffers, firstPlaceWithNoNewMissedPromises, explain, impactsBetween, rollForward, schedule };

/** The five functions of the contract in one object, interchangeable with the stand-in in `shared/fakes`. */
export const scheduler: Scheduler = { schedule, compareOffers, firstPlaceWithNoNewMissedPromises, rollForward, explain };
