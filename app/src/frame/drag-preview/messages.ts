/**
 * The messages between the queue page (UI Kit) and the drag preview's Frame (wave 2, C). They go
 * through `events` in `@forge/bridge`, which reach every view of this app that listens, so each
 * side reads what arrives strictly: a drop is used only when it is a new order of exactly the queue
 * on screen, for the same desk and revision. The server checks the order again when it is saved.
 * No DOM, no `@forge/*` imports.
 */
import type { IsoDate } from '../../../shared/dates';
import type { DeskInput, RequestId } from '../../../shared/scheduler';

export const DRAG_EVENTS = {
  /** Frame → page: loaded, send the data. */
  ready: 'hq-drag-preview:ready',
  /** Page → Frame: the queue on screen and its plan input. */
  data: 'hq-drag-preview:data',
  /** Frame → page: the lead dropped a new order; save it. */
  drop: 'hq-drag-preview:drop',
} as const;

/** One queue row as the page already shows it. */
export interface DragRow {
  requestId: RequestId;
  key: string;
  title: string;
  earliestFinish: IsoDate | null;
  promisedDate: IsoDate | null;
  late: boolean | null;
}

export interface DragData {
  deskId: string;
  revision: number;
  rows: DragRow[];
  /** From getPlanInput: IDs, steps and the calendar only. */
  input: DeskInput;
}

export interface DragDrop {
  deskId: string;
  revision: number;
  order: RequestId[];
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The data, if it has the shape the Frame needs; otherwise `null`. */
export function readData(payload: unknown): DragData | null {
  if (!isObject(payload) || typeof payload.deskId !== 'string' || typeof payload.revision !== 'number') return null;
  if (!Array.isArray(payload.rows) || !isObject(payload.input) || !Array.isArray((payload.input as { requests?: unknown }).requests)) return null;
  const rowsOk = payload.rows.every((row) => isObject(row) && typeof row.requestId === 'string' && typeof row.key === 'string' && typeof row.title === 'string');
  if (!rowsOk) return null;
  // The rows must be exactly the plan's queue, in order: a preview of anything else would throw (coord's review).
  const planned = (payload.input as { requests: Array<{ id?: unknown }> }).requests.map((request) => request?.id);
  const shown = (payload.rows as Array<{ requestId: string }>).map((row) => row.requestId);
  if (planned.length !== shown.length || planned.some((id, index) => id !== shown[index])) return null;
  return payload as unknown as DragData;
}

/** The dropped order, if it is a new order of exactly this queue, for this desk and revision. */
export function readDrop(payload: unknown, current: { deskId: string; revision: number; ids: readonly RequestId[] }): RequestId[] | null {
  if (!isObject(payload) || payload.deskId !== current.deskId || payload.revision !== current.revision || !Array.isArray(payload.order)) return null;
  const order = payload.order;
  if (order.length !== current.ids.length || !order.every((id) => typeof id === 'string')) return null;
  const known = new Set(current.ids);
  if (new Set(order).size !== order.length || order.some((id) => !known.has(id as string))) return null;
  if (order.every((id, index) => id === current.ids[index])) return null;
  return order as RequestId[];
}
