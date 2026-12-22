/**
 * The live drag preview's pure parts (wave 2, C). No DOM, no `@forge/*`: the Frame's page and the
 * tests both use them.
 *
 *  - `previewOrder`: what a new queue order would do to every date. It calls `impactsBetween`, the
 *    same scheduler function the server uses to record a reorder, so the preview and the saved
 *    record can never disagree. Fixed rules; no AI.
 *  - `rowLabel`: the words on a row, so "newly late" is said, not only shown in red.
 *  - `moveItem`, `keyMove`: a drag, or Alt with an arrow key, moves one row.
 *  - `modeFor`: live while dragging up to `LIVE_ROW_LIMIT` rows and while a preview stays under
 *    `LIVE_BUDGET_MS`; otherwise the preview is worked out once, after the drop.
 */
import { formatDay } from '../../../shared/dates';
import type { DeskInput, Impact, RequestId } from '../../../shared/scheduler';
import { impactsBetween } from '../../scheduler';

export const LIVE_ROW_LIMIT = 50;
export const LIVE_BUDGET_MS = 300;

/** The desk with its queue in `order`. Every request must appear exactly once. */
export function reordered(input: DeskInput, order: readonly RequestId[]): DeskInput {
  const byId = new Map(input.requests.map((request) => [request.id, request]));
  if (order.length !== input.requests.length || new Set(order).size !== order.length || order.some((id) => !byId.has(id))) {
    throw new Error('The order must name every request in the queue exactly once.');
  }
  return { ...input, requests: order.map((id) => byId.get(id) as DeskInput['requests'][number]) };
}

export interface Preview {
  impacts: Impact[];
  newlyLate: Set<RequestId>;
  byRequest: Map<RequestId, Impact>;
  /** How long it took, for the switch to "preview after drop". */
  ms: number;
}

const clock = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

/** What `order` would do to every date, against the queue as it is now. */
export function previewOrder(input: DeskInput, order: readonly RequestId[]): Preview {
  const started = clock();
  const { impacts, newlyLate } = impactsBetween(input, reordered(input, order));
  return { impacts, newlyLate: new Set(newlyLate), byRequest: new Map(impacts.map((impact) => [impact.request, impact])), ms: clock() - started };
}

export type Tone = 'danger' | 'warning' | 'success';

/** The words on one row for its impact; `null` when the order doesn't move it. */
export function rowLabel(impact: Pick<Impact, 'newlyLate' | 'workingDaysLater' | 'finishAfter'> | undefined): { text: string; tone: Tone } | null {
  if (impact === undefined) return null;
  if (impact.finishAfter === null) return { text: 'No date in this order', tone: 'warning' };
  const day = formatDay(impact.finishAfter);
  if (impact.newlyLate) return { text: `Newly late: ${day}`, tone: 'danger' };
  if (impact.workingDaysLater > 0) return { text: `${impact.workingDaysLater} working ${impact.workingDaysLater === 1 ? 'day' : 'days'} later: ${day}`, tone: 'warning' };
  return { text: `Earlier: ${day}`, tone: 'success' };
}

/** The order with the row at `from` moved to `to`. Out-of-range places change nothing. */
export function moveItem<T>(order: readonly T[], from: number, to: number): T[] {
  if (from < 0 || from >= order.length || to < 0 || to >= order.length || from === to) return [...order];
  const next = [...order];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** Alt with an arrow key moves the focused row one place, and the focus with it. */
export function keyMove<T>(order: readonly T[], index: number, key: { key: string; altKey: boolean }): { order: T[]; focus: number } | null {
  if (!key.altKey) return null;
  const to = key.key === 'ArrowUp' ? index - 1 : key.key === 'ArrowDown' ? index + 1 : null;
  if (to === null || to < 0 || to >= order.length) return null;
  return { order: moveItem(order, index, to), focus: to };
}

export type PreviewMode = 'live' | 'after-drop';

/** Live while it is quick enough; otherwise once, after the drop. */
export function modeFor(rows: number, lastMs: number | null): PreviewMode {
  if (rows > LIVE_ROW_LIMIT) return 'after-drop';
  if (lastMs !== null && lastMs >= LIVE_BUDGET_MS) return 'after-drop';
  return 'live';
}
