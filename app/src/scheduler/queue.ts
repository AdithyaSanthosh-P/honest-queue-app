import type { QueuedRequest } from '../../shared/scheduler';
import { SchedulerError } from './errors';

/** Where a new request goes in the queue. */
export type QueuePosition = { at: 'first' } | { at: 'last' } | { before: string } | { index: number };

/**
 * Returns a new queue with `request` placed at `position`. Everything else keeps its order.
 * `{ before: id }` puts it just ahead of the request with that id; `{ index }` puts it at
 * that place (0 first), moving the request now there and those below down one.
 */
export function insertRequest(
  queue: readonly QueuedRequest[],
  request: QueuedRequest,
  position: QueuePosition,
): QueuedRequest[] {
  if (queue.some((queued) => queued.id === request.id)) {
    throw new SchedulerError('DUPLICATE_REQUEST', `Request ${request.id} is already in the queue.`, {
      requestId: request.id,
    });
  }
  let index: number;
  if ('at' in position) {
    index = position.at === 'first' ? 0 : queue.length;
  } else if ('before' in position) {
    index = queue.findIndex((queued) => queued.id === position.before);
    if (index === -1) {
      throw new SchedulerError('UNKNOWN_REQUEST', `Request ${position.before} is not in the queue.`, {
        requestId: position.before,
      });
    }
  } else {
    // NaN would otherwise land at the top: `slice(0, NaN)` is empty (review L2-4).
    if (!Number.isFinite(position.index)) {
      throw new SchedulerError('BAD_INPUT', 'A place in the queue must be a number.', { index: position.index });
    }
    index = Math.min(Math.max(Math.trunc(position.index), 0), queue.length);
  }
  return [...queue.slice(0, index), request, ...queue.slice(index)];
}
