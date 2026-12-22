import { useCallback, useEffect, useRef, useState } from 'react';
import type { ErrorOf, RequestOf, ResolverName, ResponseOf, ResultOf, SettingUpDetails } from '../../../shared';
import { UNREACHABLE_MESSAGE } from './backend';
import { useBackend } from './BackendContext';

/** Where one resolver call stands. */
export type Loadable<T, E> = { status: 'loading' } | { status: 'ok'; data: T } | { status: 'error'; error: E };

/** How long to wait between "setting up" retries when the server gives no usable wait. */
const DEFAULT_SETUP_WAIT_SECONDS = 5;
/** The longest one "setting up" wait may be, whatever the server suggests. */
const MAX_SETUP_WAIT_MS = 30_000;
/** After this long still setting up, stop trying by itself and offer "Try again". */
const SETUP_GIVE_UP_MS = 3 * 60_000;
/**
 * How long this page must have seen setup pending before a "stuck" answer counts (demo site, 14 Dec).
 * After every deploy that adds a migration, the server dates the setup from the first migration
 * ever run, so it says "stuck" for the few seconds before the new one runs.
 */
export const SETUP_STUCK_GRACE_MS = 3 * 60_000;

export const SETUP_TOO_LONG_MESSAGE = 'Honest Queue is taking longer than usual to set up. Try again in a few minutes.';

/** The wait the server suggested, in milliseconds; 5 seconds when it isn't a usable number. */
function setupWaitMs(details: unknown): number {
  const raw = (details as { retryAfterSeconds?: unknown } | undefined)?.retryAfterSeconds;
  const seconds = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SETUP_WAIT_SECONDS;
  return Math.min(seconds * 1000, MAX_SETUP_WAIT_MS);
}

/**
 * Calls a resolver when the screen opens, and again when the payload changes or `reload()` is
 * called. While the app is still setting up (`SETTING_UP`), it tries again by itself after the
 * wait the server suggests, for up to three minutes, then offers "Try again". A call that is
 * overtaken by a newer one is ignored; a call that throws ends as `FAILED`.
 *
 * What is on screen stays there while it asks again: the data on a reload of the same payload,
 * the "setting up" message on an automatic retry. Only a first load or a new payload shows loading.
 */
export function useResolver<K extends ResolverName>(
  name: K,
  payload?: RequestOf<K>,
): { state: Loadable<ResponseOf<K>, ErrorOf<K>>; reload: () => void } {
  const backend = useBackend();
  const [request, setRequest] = useState({ attempt: 0, automatic: false });
  const [state, setState] = useState<Loadable<ResponseOf<K>, ErrorOf<K>>>({ status: 'loading' });
  const payloadKey = JSON.stringify(payload ?? null);
  /** The payload the state on screen belongs to. */
  const shownFor = useRef<string | null>(null);
  /** When the current run of "setting up" answers began. */
  const setupSince = useRef<number | null>(null);
  const reload = useCallback(() => {
    setupSince.current = null;
    setRequest((previous) => ({ attempt: previous.attempt + 1, automatic: false }));
  }, []);

  useEffect(() => {
    let current = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setState((previous) => {
      const samePayload = shownFor.current === payloadKey;
      if (samePayload && (request.automatic || previous.status === 'ok')) return previous;
      return { status: 'loading' };
    });
    const failed = (message: string): Loadable<ResponseOf<K>, ErrorOf<K>> => ({
      status: 'error',
      error: { code: 'FAILED', message } as ErrorOf<K>,
    });
    const invoke = backend.invoke as (name: K, payload?: unknown) => Promise<ResultOf<K>>;
    invoke(name, payloadKey === 'null' ? undefined : JSON.parse(payloadKey))
      .then((result) => {
        if (!current) return;
        shownFor.current = payloadKey;
        if (result.ok) {
          setupSince.current = null;
          setState({ status: 'ok', data: result.data as ResponseOf<K> });
          return;
        }
        if (result.error.code !== 'SETTING_UP') {
          setupSince.current = null;
          setState({ status: 'error', error: result.error as ErrorOf<K> });
          return;
        }
        const now = Date.now();
        if (setupSince.current === null) setupSince.current = now;
        const pendingMs = now - setupSince.current;
        const details = result.error.details as SettingUpDetails | undefined;
        const progress = details?.progress;
        // A setup pending over 15 minutes won't finish by polling: show it, with how far it got, and
        // leave trying again to the person (coord). No automatic calls, no give-up message over it.
        // Only once this page has seen it pending for the grace: right after a deploy the server
        // says "stuck" for a few seconds (demo site, 14 Dec).
        if (progress?.stuck === true && pendingMs >= SETUP_STUCK_GRACE_MS) {
          setupSince.current = null;
          setState({ status: 'error', error: result.error as ErrorOf<K> });
          return;
        }
        if (pendingMs >= SETUP_GIVE_UP_MS) {
          setState(failed(SETUP_TOO_LONG_MESSAGE));
          return;
        }
        // Within the grace a "stuck" answer reads as plain "setting up", and is asked again.
        const shown = progress?.stuck === true ? { ...result.error, details: { ...details, progress: { ...progress, stuck: false } } } : result.error;
        setState({ status: 'error', error: shown as ErrorOf<K> });
        timer = setTimeout(
          () => setRequest((previous) => ({ attempt: previous.attempt + 1, automatic: true })),
          setupWaitMs(result.error.details),
        );
      })
      .catch(() => {
        if (!current) return;
        shownFor.current = payloadKey;
        setState(failed(UNREACHABLE_MESSAGE));
      });
    return () => {
      current = false;
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [backend, name, payloadKey, request]);

  return { state, reload };
}
