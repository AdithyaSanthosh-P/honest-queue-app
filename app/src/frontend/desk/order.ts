/**
 * The queue's new order after a row is dragged. Pure, so it is tested without a screen.
 */
import type { RequestId } from '../../../shared';

/** What the table reports when a drop completes (DynamicTable's `onRankEnd`). */
export interface RankDrop {
  sourceIndex: number;
  destination?: { index: number };
}

/**
 * The order after moving the row at `sourceIndex` to `destination.index`; `null` when the drop
 * changes nothing (dropped outside the table, or back in its own place) or the indexes are wrong.
 */
export function moveRow(order: readonly RequestId[], drop: RankDrop): RequestId[] | null {
  const from = drop.sourceIndex;
  const to = drop.destination?.index;
  if (to === undefined || from === to) return null;
  if (!Number.isInteger(from) || !Number.isInteger(to)) return null;
  if (from < 0 || from >= order.length || to < 0 || to >= order.length) return null;
  const next = [...order];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}
