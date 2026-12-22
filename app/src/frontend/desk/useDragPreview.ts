/**
 * The desk page's side of the live drag preview (wave 2, C). While the preview is on, it fetches
 * the queue's plan input (`getPlanInput`: IDs, steps and the calendar, no names), sends the Frame
 * the queue as the page shows it, and saves an order the Frame drops with the page's own reorder,
 * which goes through `reorderRequests` (STALE-checked, with the reason form when someone newly
 * misses a promise). After every save attempt, whatever its outcome, the Frame gets the queue as it
 * stands, so it never shows an order that wasn't saved.
 *
 * `@forge/bridge` is loaded only when the preview is switched on: the rest of the page never needs it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { DeskView, RequestId } from '../../../shared';
import type { DeskInput } from '../../../shared/scheduler';
import { DRAG_EVENTS, readDrop, type DragData } from '../../frame/drag-preview/messages';
import { useBackend } from '../shared';

type Subscription = { unsubscribe: () => void };
type FrameEvents = {
  emit: (event: string, payload?: unknown) => Promise<void>;
  on: (event: string, callback: (payload?: unknown) => unknown) => Promise<Subscription>;
};

const frameEvents = async (): Promise<FrameEvents> => (await import('@forge/bridge')).events as FrameEvents;

export type DragPreviewState =
  | { kind: 'off' }
  | { kind: 'loading' }
  /** The desk moved on since this page loaded: show the latest first. */
  | { kind: 'out-of-step' }
  | { kind: 'failed'; message: string }
  | { kind: 'ready' };

export function useDragPreview({
  enabled,
  view,
  onDrop,
}: {
  enabled: boolean;
  view: DeskView;
  /** Saves the order; resolves once the attempt is over, whatever its outcome. */
  onDrop: (order: RequestId[]) => Promise<unknown> | unknown;
}): DragPreviewState {
  const backend = useBackend();
  const deskId = view.desk.deskId;
  const revision = view.desk.revision;
  const [plan, setPlan] = useState<{ revision: number; input: DeskInput } | { failed: string } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let current = true;
    backend
      .invoke('getPlanInput', { deskId })
      .then((result) => {
        if (!current) return;
        setPlan(result.ok ? { revision: result.data.deskRevision, input: result.data.input } : { failed: result.error.message || "The preview couldn't be loaded." });
      })
      .catch(() => current && setPlan({ failed: "The preview couldn't be loaded." }));
    return () => {
      current = false;
    };
  }, [backend, enabled, deskId, revision]);

  const payload = useMemo<DragData | null>(() => {
    if (plan === null || 'failed' in plan || plan.revision !== revision) return null;
    return {
      deskId,
      revision,
      rows: (view.requests || []).map((row) => ({
        requestId: row.requestId,
        key: row.key,
        title: row.title,
        earliestFinish: row.earliestFinish,
        promisedDate: row.promisedDate,
        late: row.late,
      })),
      input: plan.input,
    };
  }, [plan, deskId, revision, view.requests]);

  const latest = useRef<DragData | null>(payload);
  latest.current = payload;
  const dropRef = useRef(onDrop);
  dropRef.current = onDrop;

  const send = useCallback(async () => {
    if (latest.current === null) return;
    await (await frameEvents()).emit(DRAG_EVENTS.data, latest.current);
  }, []);

  useEffect(() => {
    if (enabled && payload !== null) void send();
  }, [enabled, payload, send]);

  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const subscriptions: Array<Promise<Subscription>> = [];
    void frameEvents().then((events) => {
      if (!live) return;
      subscriptions.push(events.on(DRAG_EVENTS.ready, () => void send()));
      subscriptions.push(
        events.on(DRAG_EVENTS.drop, (raw) => {
          const shown = latest.current;
          if (!live || shown === null) return;
          const order = readDrop(raw, { deskId: shown.deskId, revision: shown.revision, ids: shown.rows.map((row) => row.requestId) });
          if (order === null) return;
          void Promise.resolve(dropRef.current(order)).finally(() => void send());
        }),
      );
    });
    return () => {
      live = false;
      for (const subscription of subscriptions) void subscription.then((each) => each.unsubscribe());
    };
  }, [enabled, send]);

  if (!enabled) return { kind: 'off' };
  if (plan !== null && 'failed' in plan) return { kind: 'failed', message: plan.failed };
  if (plan !== null && plan.revision > revision) return { kind: 'out-of-step' };
  return payload === null ? { kind: 'loading' } : { kind: 'ready' };
}
