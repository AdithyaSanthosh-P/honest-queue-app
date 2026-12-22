/**
 * Stands in for `@forge/bridge` in a test that says `vi.mock('@forge/bridge')` with no factory.
 *
 * It is a file, not an inline factory, because the drag preview loads the bridge twice at the same
 * moment. Vitest hands the second of two simultaneous dynamic imports the REAL module when the mock
 * is a factory, which then fails for want of a Jira page. A file is loaded like any other module.
 */
type Listener = (payload: unknown) => void;

const listeners = new Map<string, Listener[]>();
const sent: Array<{ event: string; payload: unknown }> = [];

/** The event bus between the page and the Frame, for a test to play either side. */
export const bus = {
  listeners,
  sent,
  /** As the page or the Frame emits: every listener for that name hears it. */
  async emit(event: string, payload?: unknown) {
    sent.push({ event, payload });
    for (const listener of listeners.get(event) ?? []) listener(payload);
  },
  async on(event: string, callback: Listener) {
    listeners.set(event, [...(listeners.get(event) ?? []), callback]);
    return { unsubscribe: () => listeners.set(event, (listeners.get(event) ?? []).filter((candidate) => candidate !== callback)) };
  },
  reset() {
    listeners.clear();
    sent.length = 0;
  },
};

export const events = { emit: bus.emit, on: bus.on };
export const view = { getContext: () => Promise.resolve({}) };
export const invoke = () => Promise.reject(new Error('no bridge'));
