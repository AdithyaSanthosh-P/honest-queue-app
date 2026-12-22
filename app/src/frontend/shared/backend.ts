/**
 * The envelope client: how a screen reaches the resolvers.
 *
 * Screens depend on `Backend` (from `shared/resolvers.ts`), never on `@forge/bridge` directly. On
 * a site, `forge.ts` builds one from the bridge's `invoke`; in tests and the gallery, the stand-in
 * from `shared/fakes` is used instead. This file imports nothing from Forge.
 */
import { isResult, type Backend, type Err, type AppError } from '../../../shared';

/** The shape of `invoke` from `@forge/bridge`: a resolver name and its payload. */
export type InvokeFunction = (functionKey: string, payload?: Record<string, unknown>) => Promise<unknown>;

/** What a screen shows when the back end can't be reached or answers in an unexpected shape. */
export const UNREACHABLE_MESSAGE = "Honest Queue couldn't be reached. Check your connection and try again.";
export const UNREADABLE_MESSAGE = 'Honest Queue sent an answer this page could not read. Try again.';

function failed(message: string): Err<AppError<'FAILED'>> {
  return { ok: false, error: { code: 'FAILED', message } };
}

/**
 * Wraps a bridge `invoke` so every call resolves to the result envelope: a resolver that throws,
 * a network that fails or an answer that isn't an envelope all become a `FAILED` error with
 * plain words, so a screen only ever handles `{ ok, data }` or `{ ok, error }`.
 */
export function createBridgeBackend(invoke: InvokeFunction): Backend {
  const call = async (name: string, payload?: unknown): Promise<unknown> => {
    let answer: unknown;
    try {
      answer = await invoke(name, payload as Record<string, unknown> | undefined);
    } catch {
      return failed(UNREACHABLE_MESSAGE);
    }
    return isResult(answer) ? answer : failed(UNREADABLE_MESSAGE);
  };
  return { invoke: call } as unknown as Backend;
}
