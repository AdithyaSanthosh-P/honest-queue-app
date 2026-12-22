/**
 * Coord's React review of T-301 (b9e0ea8): each finding has a test here that failed before its fix.
 */
import React, { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react-test-renderer';
import { ERROR_MEANINGS, type Backend } from '../../../../shared';
import { createFakeBackend, SAMPLE } from '../../../../shared/fakes';
import * as kit from '..';
import { AskRovoButton, BackendProvider, dateBadges, ErrorState, finishWords, Loading, noDateReason, ResultView, useResolver } from '..';
import { actions, elements, render, settle, words } from './render';

vi.mock('@forge/react', () => import('./forge-react-stub'));

afterEach(() => {
  vi.useRealTimers();
});

/** A back end whose every call is answered by `answer`, counting the calls. */
function scripted(answer: (call: number) => Promise<unknown>): { backend: Backend; calls: () => number } {
  let count = 0;
  const backend = {
    invoke: () => {
      count += 1;
      return answer(count);
    },
  } as unknown as Backend;
  return { backend, calls: () => count };
}

/** Moves fake time in 30-second steps, one `act` each, so every automatic retry renders. */
async function pass(ms: number): Promise<void> {
  for (let left = ms; left > 0; left -= 30_000) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(Math.min(30_000, left));
    });
  }
}

const settingUp = (details: unknown) => Promise.resolve({ ok: false, error: { code: 'SETTING_UP', message: '', details } });

let reloadFromTest: () => void = () => undefined;
const Ping = () => {
  const { state, reload } = useResolver('ping');
  useEffect(() => {
    reloadFromTest = reload;
  }, [reload]);
  return (
    <ResultView state={state} surface="desk" onRetry={reload}>
      {(data: { message: string }) => <>{data.message}</>}
    </ResultView>
  );
};

/** The same, on a chosen surface: the stuck-setup banner shows only on the admin page ("start"). */
const PingOn = ({ surface }: { surface: 'desk' | 'start' }) => {
  const { state, reload } = useResolver('ping');
  return (
    <ResultView state={state} surface={surface} onRetry={reload}>
      {(data: { message: string }) => <>{data.message}</>}
    </ResultView>
  );
};

const mountOn = (backend: Backend, surface: 'desk' | 'start') =>
  render(
    <BackendProvider backend={backend}>
      <PingOn surface={surface} />
    </BackendProvider>,
  );

const mount = (backend: Backend) =>
  render(
    <BackendProvider backend={backend}>
      <Ping />
    </BackendProvider>,
  );

describe('1. no access shows what the server said', () => {
  it("a non-lead agent's refused change says why, not that they can't see the desk", async () => {
    const fake = createFakeBackend({ role: 'agent' });
    const result = await fake.invoke('reorderRequests', { deskId: SAMPLE.deskId, expectedRevision: 0, order: [] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe('NO_PERMISSION');
    const seen = words((await render(<ErrorState error={result.error} surface="desk" />)).root);
    expect(seen).toContain(result.error.message);
    expect(seen).not.toContain('You need to be an agent');
  });

  it("falls back to the screen's own line when the server gave none", async () => {
    const seen = words((await render(<ErrorState error={{ code: 'NO_PERMISSION', message: '' }} surface="desk" />)).root);
    expect(seen).toContain('You need to be an agent');
  });
});

describe('2. "setting up" retries are bounded and quiet', () => {
  it('a wait that is not a number means 5 seconds, not back-to-back calls', async () => {
    vi.useFakeTimers();
    const { backend, calls } = scripted(() => settingUp({ retryAfterSeconds: 'soon' }));
    await mount(backend);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(calls()).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4_000);
    });
    expect(calls()).toBe(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(calls()).toBe(2);
  });

  it('stops after about three minutes and offers "Try again"', async () => {
    vi.useFakeTimers();
    const { backend, calls } = scripted(() => settingUp({ retryAfterSeconds: 30 }));
    const screen = await mount(backend);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    const after = calls();
    expect(after).toBeLessThanOrEqual(8);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    expect(calls()).toBe(after);
    expect(words(screen.root)).toContain('taking longer than usual');
    expect(actions(screen.root).map((action) => action.label)).toEqual(['Try again']);
  });

  it('a setup still stuck after the 3-minute grace stays on screen, with no more automatic calls and no give-up message, until someone presses the button (coord)', async () => {
    vi.useFakeTimers();
    const { backend, calls } = scripted(() => settingUp({ retryAfterSeconds: 30, progress: { done: 20, total: 44, stuck: true } }));
    const screen = await mount(backend);
    await pass(4 * 60_000);
    const afterGrace = calls();
    // Asked again during the grace (every 30 s for 3 minutes), then no more.
    expect(afterGrace).toBeGreaterThanOrEqual(6);
    expect(afterGrace).toBeLessThanOrEqual(8);
    await pass(10 * 60_000);
    expect(calls()).toBe(afterGrace);
    expect(words(screen.root)).not.toContain('taking longer than usual');
    expect(actions(screen.root).map((action) => action.label)).toEqual(['Try again']);
  });

  it('right after a deploy a "stuck" answer gets a 3-minute grace: no banner flash, and the data shows once the setup finishes (site, 14 Dec)', async () => {
    vi.useFakeTimers();
    // A new migration is queued; the server dates the setup from the first migration ever run, so
    // it says "stuck" at once. The queued migration finishes a few seconds later.
    const { backend, calls } = scripted((call) => (call === 1 ? settingUp({ retryAfterSeconds: 5, progress: { done: 8, total: 9, stuck: true } }) : Promise.resolve({ ok: true, data: { message: 'ready' } })));
    const screen = await mountOn(backend, 'start');
    expect(words(screen.root)).not.toContain('Setup is taking longer than it should');
    expect(actions(screen.root).map((action) => action.label)).not.toContain('Try setup again');
    expect(words(screen.root)).toContain('setting up');
    await pass(6_000);
    expect(calls()).toBe(2);
    expect(words(screen.root)).toContain('ready');
  });

  it('a "stuck" answer shows the banner once the page has seen setup pending for 3 minutes', async () => {
    vi.useFakeTimers();
    const { backend } = scripted(() => settingUp({ retryAfterSeconds: 30, progress: { done: 8, total: 9, stuck: true } }));
    const screen = await mountOn(backend, 'start');
    await pass(2 * 60_000);
    expect(words(screen.root)).not.toContain('Setup is taking longer than it should');
    await pass(90_000);
    expect(words(screen.root)).toContain('Setup is taking longer than it should');
    expect(words(screen.root)).not.toContain('taking longer than usual');
  });

  it('keeps the "setting up" message on screen while it tries again by itself', async () => {
    vi.useFakeTimers();
    const { backend } = scripted((call) => (call === 1 ? settingUp({ retryAfterSeconds: 5 }) : new Promise(() => undefined)));
    const screen = await mount(backend);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6_000);
    });
    expect(elements(screen.root, 'Spinner')).toHaveLength(0);
    expect(words(screen.root)).toContain('setting up');
  });
});

describe('3. the "setting up" words agree with themselves, and an empty message still reads', () => {
  it('says it tries again by itself, and does not also say "Try again in a minute"', async () => {
    const message = elements((await render(<ErrorState error={{ code: 'SETTING_UP', message: '' }} surface="desk" />)).root, 'SectionMessage')[0];
    const body = words(message).replace(String(message.props.title), '').trim();
    expect(body).toBe(kit.SETTING_UP_WORDS);
  });

  it('an error with no message shows the plain meaning of its code, with no stray space', async () => {
    const message = elements((await render(<ErrorState error={{ code: 'FAILED', message: '' }} surface="desk" />)).root, 'SectionMessage')[0];
    expect(message.children).toEqual([ERROR_MEANINGS.FAILED]);
  });
});

describe('4. a back end that throws ends in an error, not a spinner forever', () => {
  it('shows "Something went wrong" with "Try again"', async () => {
    const { backend } = scripted(() => Promise.reject(new Error('boom')));
    const screen = await mount(backend);
    await settle();
    expect(words(screen.root)).toContain('Something went wrong');
    expect(actions(screen.root).map((action) => action.label)).toEqual(['Try again']);
  });
});

describe('5. "Ask Rovo" says so when Rovo does not open', () => {
  it('shows a plain line after a failed open', async () => {
    const screen = await render(<AskRovoButton enabled open={() => Promise.reject(new Error('no'))} />);
    const button = elements(screen.root, 'Button')[0];
    await act(async () => (button.props.onClick as () => void)());
    await settle();
    expect(words(screen.root)).toContain("Rovo didn't open");
  });
});

describe('6. reloading keeps what is on screen until the new answer arrives', () => {
  it('no spinner on a manual reload', async () => {
    const { backend } = scripted((call) => (call === 1 ? Promise.resolve({ ok: true, data: { message: 'pong' } }) : new Promise(() => undefined)));
    const screen = await mount(backend);
    await settle();
    expect(words(screen.root)).toBe('pong');
    await act(async () => reloadFromTest());
    await settle();
    expect(words(screen.root)).toBe('pong');
  });
});

describe('smaller points', () => {
  it('past the horizon reads the same in both places, with the year', () => {
    const facts = { status: 'past-horizon' as const, finish: null, promisedDate: null, late: null, lastDay: '2028-01-04' };
    expect(finishWords(facts)).toBe('After Tue 4 Jan 2028');
    expect(noDateReason(facts)).toContain('Tue 4 Jan 2028');
  });

  it('"Done" appears once, not as a date and a badge', () => {
    expect(dateBadges({ status: 'done', finish: null, promisedDate: null, late: null })).toEqual([]);
  });

  it('"not set up" on the start screen does not point back to the start screen', async () => {
    const seen = words((await render(<ErrorState error={{ code: 'NOT_CONFIGURED', message: '' }} surface="start" />)).root);
    expect(seen).not.toContain('Get started');
  });

  it('the loading words are read once', async () => {
    const seen = words((await render(<Loading surface="desk" />)).root);
    expect(seen.split('Loading the desk…')).toHaveLength(2);
  });

  it('the gallery is not part of the kit that screens import', () => {
    expect(Object.keys(kit)).not.toContain('KitGallery');
  });
});
