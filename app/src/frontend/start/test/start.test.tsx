/**
 * Get started (plan T-302) against the stand-in services: the sample desk built step by step,
 * a failed step with "Try again" and "Remove sample data", setting a desk up on a space, and the
 * page for someone who isn't a Jira admin. The Verify ("on a fresh site, from install to the desk
 * in under two minutes") is an on-site check, at the next development deploy.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import type { Backend, ResolverName } from '../../../../shared';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider } from '../../shared';
import { actions, elements, render, settle, words } from '../../shared/test/render';
import { createdWords, deskWhereWords, StartScreen, stepStatus } from '../StartScreen';
import { SEED_STALL_LIMIT_MS, seedTiming } from '../seedPace';
import { SETUP_STUCK_GRACE_MS } from '../../shared/useResolver';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));

function recording(fake: FakeBackend): { backend: Backend; calls: Array<{ name: ResolverName; payload: unknown }> } {
  const calls: Array<{ name: ResolverName; payload: unknown }> = [];
  const invoke = fake.invoke as (name: ResolverName, payload?: unknown) => Promise<unknown>;
  return {
    calls,
    backend: {
      invoke: (name: ResolverName, payload?: unknown) => {
        calls.push({ name, payload });
        return invoke(name, payload);
      },
    } as unknown as Backend,
  };
}

async function openStart(backend: Backend): Promise<ReactTestInstance> {
  const screen = await render(
    <BackendProvider backend={backend}>
      <StartScreen />
    </BackendProvider>,
  );
  await settle();
  return screen.root;
}

function button(root: ReactTestInstance, label: string): ReactTestInstance {
  const found = elements(root, 'Button').filter((candidate) => words(candidate) === label);
  expect(found, `button "${label}"`).toHaveLength(1);
  return found[0];
}

async function press(root: ReactTestInstance, label: string): Promise<void> {
  await act(async () => (button(root, label).props.onClick as () => void)());
  for (let i = 0; i < 5; i += 1) await settle();
}

/** Each step's label with its lozenge: "Done Service space". */
const progress = (root: ReactTestInstance) =>
  elements(root, 'Inline')
    .filter((node) => elements(node, 'Lozenge').length === 1 && elements(node, 'Button').length === 0)
    .map((node) => words(node))
    // Not the first-run checklist's numbered rows ("Next 2. Open the queue"), nor a space's "Has a
    // desk" (the page reloads when the sample is done, so the new space is listed): only the seed's steps.
    .filter((line) => !/ \d\. /.test(line) && !line.endsWith('Has a desk'));

describe('Get started words', () => {
  it('word each step and where the desk is', () => {
    const step = { name: 'requests' as const, status: 'todo' as const, created: 0, problem: null };
    expect(stepStatus(step, false).text).toBe('To do');
    expect(stepStatus(step, true).text).toBe('Working');
    expect(stepStatus({ ...step, status: 'done', created: 18 }, false).text).toBe('Done');
    expect(stepStatus({ ...step, status: 'failed' }, false).text).toBe('Failed');
    expect(createdWords({ ...step, created: 18 })).toBe('Created 18.');
    expect(createdWords(step)).toBe('');
    const sample = { runId: 'r', preset: 'legal' as const, steps: [], nextStep: null, done: true, createdCount: 61, projectId: '1', projectKey: 'DESK', deskId: 'd' };
    expect(deskWhereWords(sample)).toMatch(/^Open the DESK service space, then Queues, Apps, Honest Queue\./);
  });
});

describe('Get started', () => {
  it('builds the sample desk one step at a time, then says where the desk is', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    const { backend, calls } = recording(fake);
    const root = await openStart(backend);
    expect(words(root)).toContain('Get started with Honest Queue');
    await press(root, 'Create sample desk');
    const seeds = calls.filter((call) => call.name === 'seedSampleDesk');
    expect(seeds).toHaveLength(7);
    const runIds = new Set(seeds.map((call) => (call.payload as { runId: string }).runId));
    expect(runIds.size).toBe(1);
    // The legal and privacy desk unless another is picked (it is the one the video shows).
    expect(seeds[0].payload).toMatchObject({ space: { kind: 'create' }, preset: 'legal' });
    expect(progress(root).every((line) => line.startsWith('Done'))).toBe(true);
    expect(progress(root)).toContain('Done Sample requests Created 18.');
    const seen = words(root);
    expect(seen).toContain('The sample desk is ready');
    expect(seen).toContain('Open the DESK service space, then Queues, Apps, Honest Queue.');
    expect((await fake.invoke('getDesk', { projectId: SAMPLE.projectId })).ok).toBe(true);
  });

  it('a failed step says what was created; "Try again" carries on from that step', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    fake.control.failSeedStep('requests');
    const { backend, calls } = recording(fake);
    const root = await openStart(backend);
    await press(root, 'Create sample desk');
    const seen = words(root);
    expect(seen).toContain("One step didn't finish");
    expect(seen).toContain('So far it created 23 things.');
    expect(seen).toContain('Jira refused to create this.');
    expect(progress(root)).toContain('Failed Sample requests');
    expect(progress(root)).toContain('Done Teams and reviewers Created 11.');
    const firstRun = (calls.find((call) => call.name === 'seedSampleDesk')?.payload as { runId: string }).runId;
    await press(root, 'Try again');
    expect(words(root)).toContain('The sample desk is ready');
    const runs = new Set(calls.filter((call) => call.name === 'seedSampleDesk').map((call) => (call.payload as { runId: string }).runId));
    expect([...runs]).toEqual([firstRun]);
  });

  it('"Remove sample data" removes what was created and offers to start again', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    fake.control.failSeedStep('steps');
    const root = await openStart(fake);
    await press(root, 'Create sample desk');
    await press(root, 'Remove sample data');
    expect(words(root)).toContain('Removed 41 things the sample desk created.');
    expect(button(root, 'Create sample desk').props.isDisabled).toBe(false);
  });

  it('the "Removed" message stays after the page reloads without the sample (on site, T-701)', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    // As on the site: the sample was built earlier, and the lead comes back to Get started to remove it.
    for (let call = 0; call < 20; call += 1) {
      const result = (await fake.invoke('seedSampleDesk', { runId: 'earlier', space: { kind: 'create' } })) as { ok: boolean; data?: { done: boolean } };
      if (result.ok && result.data?.done) break;
    }
    const root = await openStart(fake);
    await press(root, 'Remove sample data');
    for (let i = 0; i < 10; i += 1) await settle();
    expect(words(root)).toMatch(/Removed \d+ things the sample desk created\./);
  });

  it('a part-built sample from before shows where it stopped', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    fake.control.failSeedStep('calendar');
    await fake.invoke('seedSampleDesk', { runId: 'earlier', space: { kind: 'create' } });
    await fake.invoke('seedSampleDesk', { runId: 'earlier', space: { kind: 'create' } });
    await fake.invoke('seedSampleDesk', { runId: 'earlier', space: { kind: 'create' } });
    const root = await openStart(fake);
    expect(words(root)).toContain("One step didn't finish");
    expect(progress(root)).toContain('Failed Days off and a holiday');
  });

  it('offers a second sample desk, the IT change desk, and builds the one picked (wave 2)', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    const { backend, calls } = recording(fake);
    const root = await openStart(backend);
    const which = elements(root, 'Select').find((node) => node.props.inputId === 'hq-sample-preset');
    expect(which).toBeDefined();
    expect((which?.props.options as Array<{ label: string }>).map((option) => option.label)).toEqual(['Legal & privacy review desk', 'IT change desk']);
    expect((which?.props.value as { label: string }).label).toBe('Legal & privacy review desk');
    expect(elements(root, 'Label').some((node) => node.props.labelFor === 'hq-sample-preset')).toBe(true);
    await act(async () => (which?.props.onChange as (option: unknown) => void)({ value: 'it' }));
    expect(words(root)).toContain('firewall changes, access requests, a production deploy window and an urgent security patch');
    await press(root, 'Create sample desk');
    expect(calls.find((call) => call.name === 'seedSampleDesk')?.payload).toMatchObject({ preset: 'it' });
  });

  it('always puts the sample in a new space of its own: no choice of an existing space (the safe cut)', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    const { backend, calls } = recording(fake);
    const root = await openStart(backend);
    expect(elements(root, 'Select').some((node) => node.props.inputId === 'hq-sample-where')).toBe(false);
    expect(words(root)).toContain('A new service space of its own');
    // Never "the empty space": the app can't see every request in it (Astra's third review, 3.7).
    expect(words(root)).not.toMatch(/empty space/);
    expect(words(root)).toContain('The space stays; before a Jira admin deletes it, they must check that nothing in it is needed');
    await press(root, 'Create sample desk');
    for (const call of calls.filter((each) => each.name === 'seedSampleDesk')) expect(call.payload).toMatchObject({ space: { kind: 'create' } });
  });

  it('after Remove, says what was left on purpose, such as the space a Jira admin must check before deleting', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    const note = 'The requests the sample recorded making in DESK are gone. The app never deletes a space. Before deleting DESK, a Jira admin must check it themselves.';
    const { backend } = intercepting(fake, (name, _payload, result) =>
      name === 'removeSampleData' ? { ok: true, data: { ...(result as { data: object }).data, leftBehind: [note] } } : result,
    );
    const root = await openStart(backend);
    await press(root, 'Create sample desk');
    await press(root, 'Remove sample data');
    expect(words(root)).toMatch(/Removed \d+ things the sample desk created\./);
    expect(words(root)).toContain(note);
  });

  it('sets a desk up on a space that has none, once, even on a double press', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    const { backend, calls } = recording(fake);
    const root = await openStart(backend);
    const setUp = button(root, 'Set up a desk').props.onClick as () => void;
    await act(async () => {
      setUp();
      setUp();
    });
    for (let i = 0; i < 4; i += 1) await settle();
    expect(calls.filter((call) => call.name === 'createDesk')).toHaveLength(1);
    expect(words(root)).toContain('is set up.');
    expect(words(root)).toContain('Has a desk');
  });

  it('someone who is not a Jira admin is told who can set this up', async () => {
    const root = await openStart(createFakeBackend({ role: 'lead' }));
    expect(words(root)).toContain('Ask a Jira admin to set this up.');
    expect(elements(root, 'Button')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- coord's review of T-302

/** Answers through the stand-in, but lets a test change or hold one reply. */
function intercepting(
  fake: FakeBackend,
  change: (name: ResolverName, payload: unknown, result: unknown) => unknown | Promise<unknown>,
): { backend: Backend; calls: Array<{ name: ResolverName; payload: unknown }> } {
  const calls: Array<{ name: ResolverName; payload: unknown }> = [];
  const invoke = fake.invoke as (name: ResolverName, payload?: unknown) => Promise<unknown>;
  return {
    calls,
    backend: {
      invoke: async (name: ResolverName, payload?: unknown) => {
        calls.push({ name, payload });
        return change(name, payload, await invoke(name, payload));
      },
    } as unknown as Backend,
  };
}

const seedPayloads = (calls: Array<{ name: ResolverName; payload: unknown }>) =>
  calls.filter((call) => call.name === 'seedSampleDesk').map((call) => call.payload as { runId: string; space: unknown });

describe('T-302 review fixes', () => {
  it('1. a lost reply on the first step keeps the same run ID, so pressing Create again builds no second space', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    let lost = false;
    const { backend, calls } = intercepting(fake, (name, _payload, result) => {
      if (name === 'seedSampleDesk' && !lost) {
        lost = true; // the space was built, but the reply never arrived
        return { ok: false, error: { code: 'FAILED', message: "Couldn't reach Honest Queue." } };
      }
      return result;
    });
    const root = await openStart(backend);
    await press(root, 'Create sample desk');
    await press(root, 'Create sample desk');
    const runs = new Set(seedPayloads(calls).map((payload) => payload.runId));
    expect(runs.size).toBe(1);
    expect(words(root)).toContain('The sample desk is ready');
  });

  it('2. carrying on a half-built sample after a reload keeps its run (the server keeps its space)', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    fake.control.failSeedStep('calendar');
    for (let i = 0; i < 3; i += 1) await fake.invoke('seedSampleDesk', { runId: 'earlier', space: { kind: 'create' } });
    const { backend, calls } = intercepting(fake, (_name, _payload, result) => result);
    const root = await openStart(backend);
    await press(root, 'Try again');
    expect(seedPayloads(calls)[0]).toEqual({ runId: 'earlier', space: { kind: 'create' }, preset: 'legal' });
  });

  it('4 and 8. "Set up a desk" clears the old message, and stays off until the reload lands', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    const held: Record<string, () => void> = {};
    let creates = 0;
    let startStates = 0;
    const hold = (key: string) => new Promise<void>((resolve) => (held[key] = resolve));
    const { backend, calls } = intercepting(fake, async (name, _payload, result) => {
      if (name === 'createDesk' && (creates += 1) === 2) await hold('create');
      if (name === 'getStartState' && (startStates += 1) === 2) await hold('reload');
      return result;
    });
    const root = await openStart(backend);
    fake.control.failNext('createDesk', 'FAILED');
    await press(root, 'Set up a desk');
    expect(words(root)).toContain('Something went wrong');
    // Pressed again: the old message goes as soon as it is pressed (review, 8).
    await act(async () => (button(root, 'Set up a desk').props.onClick as () => void)());
    await settle();
    expect(words(root)).not.toContain('Something went wrong');
    // Saved, but the reload hasn't landed: the button stays off (review, 4).
    held.create();
    for (let i = 0; i < 3; i += 1) await settle();
    expect(words(root)).toContain('is set up.');
    expect(button(root, 'Set up a desk').props.isDisabled).toBe(true);
    held.reload();
    for (let i = 0; i < 3; i += 1) await settle();
    expect(words(root)).toContain('Has a desk');
    expect(calls.filter((call) => call.name === 'createDesk')).toHaveLength(2);
  });

  it('5. a removal that never says done warns what is left; a failed removal still reloads', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    const { backend } = intercepting(fake, (name, _payload, result) =>
      name === 'removeSampleData' ? { ok: true, data: { done: false, removed: 1, remaining: 5, problems: [] } } : result,
    );
    const root = await openStart(backend);
    await press(root, 'Create sample desk');
    await press(root, 'Remove sample data');
    expect(words(root)).toContain('5 things are still to remove. Press Remove sample data again.');
    expect(words(root)).not.toContain('Removed 50 things the sample desk created.');

    const other = createFakeBackend({ role: 'admin', noDesk: true });
    const { backend: second, calls } = intercepting(other, (_name, _payload, result) => result);
    const page = await openStart(second);
    await press(page, 'Create sample desk');
    other.control.failNext('removeSampleData', 'FAILED');
    const before = calls.filter((call) => call.name === 'getStartState').length;
    await press(page, 'Remove sample data');
    expect(calls.filter((call) => call.name === 'getStartState').length).toBeGreaterThan(before);
  });

  it('6. with no right to create a space, Create is off and it says who can make the sample (never an existing space)', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    const { backend, calls } = intercepting(fake, (name, _payload, result) => {
      const start = result as { ok: boolean; data?: { canCreateSpace: boolean } };
      if (name === 'getStartState' && start.ok && start.data) start.data.canCreateSpace = false;
      return result;
    });
    const root = await openStart(backend);
    expect(elements(root, 'Select').some((node) => node.props.inputId === 'hq-sample-where')).toBe(false);
    expect(button(root, 'Create sample desk').props.isDisabled).toBe(true);
    expect(words(root)).toContain('Ask a Jira admin to create the sample desk.');
    expect(seedPayloads(calls)).toHaveLength(0);
  });

  it('7. a sample removed elsewhere is gone from the page after the next reload', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    fake.control.failSeedStep('steps');
    for (let i = 0; i < 5; i += 1) await fake.invoke('seedSampleDesk', { runId: 'r', space: { kind: 'create' } });
    const root = await openStart(fake);
    expect(words(root)).toContain("One step didn't finish");
    await fake.invoke('removeSampleData');
    await press(root, 'Set up a desk');
    expect(words(root)).not.toContain("One step didn't finish");
    expect(button(root, 'Create sample desk').props.isDisabled).toBe(false);
  });

  it('9. a line says which step it is on, for anyone not looking at the lozenges', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    fake.control.failSeedStep('requests');
    const root = await openStart(fake);
    await press(root, 'Create sample desk');
    expect(words(root)).toContain('Step 4 of 7 did not finish: Sample requests. 3 of 7 done.');
    // Accessibility pass: that line is a live region, so a screen reader hears each step as it changes.
    const live = elements(root, 'Box').filter((node) => node.props.role === 'status');
    expect(live.some((node) => words(node).includes('Step 4 of 7 did not finish'))).toBe(true);
  });

  it('a result message is announced: a polite status, or an alert when something failed', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    const root = await openStart(fake);
    await press(root, 'Create sample desk');
    await press(root, 'Remove sample data');
    const status = elements(root, 'Box').filter((node) => node.props.role === 'status');
    expect(status.some((node) => /Removed \d+ things the sample desk created/.test(words(node)))).toBe(true);
  });
});

describe('a setup that is stuck (coord)', () => {
  it('the admin page shows how far setup got and a "Try setup again" button that asks again (after the 3-minute grace, site 14 Dec)', async () => {
    vi.useFakeTimers();
    let calls = 0;
    const stuck = {
      invoke: async () => {
        calls += 1;
        return { ok: false, error: { code: 'SETTING_UP', message: 'Setting up', details: { retryAfterSeconds: 30, progress: { done: 20, total: 44, stuck: true } } } };
      },
    } as unknown as Backend;
    const screen = await render(
      <BackendProvider backend={stuck}>
        <StartScreen />
      </BackendProvider>,
    );
    // One `act` per 30 s of fake time, so every automatic retry renders.
    const pass = async (ms: number) => {
      for (let left = ms; left > 0; left -= 30_000) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(Math.min(30_000, left));
        });
      }
    };
    try {
      await pass(1);
      // Not at once: right after a deploy the server says "stuck" for a few seconds.
      expect(words(screen.root)).not.toContain('Setup: 20 of 44 steps done.');
      await pass(SETUP_STUCK_GRACE_MS + 30_000);
      expect(words(screen.root)).toContain('Setup: 20 of 44 steps done.');
      const before = calls;
      const retry = actions(screen.root).find((action) => action.label === 'Try setup again');
      expect(retry).toBeDefined();
      await act(async () => retry?.click());
      await pass(1);
      expect(calls).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it('while setup is moving along, no stuck line and no button', async () => {
    const moving = {
      invoke: async () => ({ ok: false, error: { code: 'SETTING_UP', message: 'Setting up', details: { retryAfterSeconds: 30, progress: { done: 20, total: 44, stuck: false } } } }),
    } as unknown as Backend;
    const screen = await render(
      <BackendProvider backend={moving}>
        <StartScreen />
      </BackendProvider>,
    );
    await settle();
    expect(words(screen.root)).not.toContain('steps done');
    expect(actions(screen.root).filter((action) => action.label === 'Try setup again')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- found on the demo site, 14 Dec

/**
 * A seed that lags like Jira's search on the demo site: once the requests are made, the calls come
 * back with nothing new until the search catches up `catchUpMs` later. Time is faked: each call
 * takes 3.5 s (the server waits 3 s for the search), and the screen's waits pass at once.
 */
function lagging(fake: FakeBackend, catchUpMs: number) {
  let now = 0;
  let stuckSince: number | null = null;
  let last: unknown = null;
  const seeds: number[] = [];
  const invoke = fake.invoke as (name: ResolverName, payload?: unknown) => Promise<unknown>;
  vi.spyOn(seedTiming, 'now').mockImplementation(() => now);
  vi.spyOn(seedTiming, 'sleep').mockImplementation(async (ms: number) => {
    now += ms;
  });
  const backend = {
    invoke: async (name: ResolverName, payload?: unknown) => {
      if (name !== 'seedSampleDesk') return invoke(name, payload);
      now += 3_500;
      seeds.push(now);
      if ((last as { data?: { nextStep?: string } } | null)?.data?.nextStep === 'steps') {
        stuckSince ??= now;
        if (now - stuckSince < catchUpMs) return last;
      }
      last = await invoke(name, payload);
      return last;
    },
  } as unknown as Backend;
  return { backend, seeds, now: () => now };
}

describe("a request Jira didn't confirm (Astra's second review, 5.2)", () => {
  const TITLE = 'Globex - Data sharing agreement';
  /**
   * The stand-in, with one sample request whose reply was lost. Until a later call makes it again
   * (madeAgain), the step that tried it has failed and nothing has been made again.
   */
  function withUnconfirmed(fake: FakeBackend): Backend {
    const invoke = fake.invoke as (name: ResolverName, payload?: unknown) => Promise<unknown>;
    const entry = (state: Record<string, unknown>) => {
      const steps = (state.steps as Array<{ name: string; status: string }> | undefined) ?? [];
      const requests = steps.find((step) => step.name === 'requests');
      return [{ title: TITLE, madeAgain: requests?.status === 'done' }];
    };
    return {
      invoke: async (name: ResolverName, payload?: unknown) => {
        const result = (await invoke(name, payload)) as { ok: boolean; data?: Record<string, unknown> };
        if (!result.ok || result.data === undefined) return result;
        if (name === 'seedSampleDesk') return { ...result, data: { ...result.data, unconfirmed: entry(result.data) } };
        if (name === 'getStartState' && result.data.sample !== null) {
          const sample = result.data.sample as Record<string, unknown>;
          return { ...result, data: { ...result.data, sample: { ...sample, unconfirmed: entry(sample) } } };
        }
        return result;
      },
    } as unknown as Backend;
  }

  it('says on screen, while it builds and once ready, that a copy may be in the space and what Remove does with it', async () => {
    const root = await openStart(withUnconfirmed(createFakeBackend({ role: 'admin', noDesk: true })));
    await press(root, 'Create sample desk');
    const seen = words(root);
    expect(seen).toContain('The sample desk is ready');
    expect(seen).toContain(`Jira didn't confirm whether it made "${TITLE}"`);
    expect(seen).toContain('it is in the sample space without the sample label and never joins the desk');
    expect(seen).toContain('Remove sample data leaves it alone');
    expect(seen).toContain('so the sample made it again');
  });

  it('right after the lost reply, before Try again, it never says the sample made it again', async () => {
    const fake = createFakeBackend({ role: 'admin', noDesk: true });
    fake.control.failSeedStep('requests');
    const root = await openStart(withUnconfirmed(fake));
    await press(root, 'Create sample desk');
    const seen = words(root);
    expect(seen).toContain("One step didn't finish");
    expect(seen).toContain(`Jira didn't confirm whether it made "${TITLE}"`);
    expect(seen).not.toContain('made it again');
    expect(seen).not.toContain('made twice');
    expect(seen).toContain('Try again makes it again');
  });

  it('says nothing about it when every request was confirmed', async () => {
    const root = await openStart(createFakeBackend({ role: 'admin', noDesk: true }));
    await press(root, 'Create sample desk');
    expect(words(root)).not.toContain("Jira didn't confirm");
  });
});

describe('Get started keeps going by itself when Jira lags (demo site, 14 Dec)', () => {
  it('the search catches up after 75 s (the old 20 calls gave up at about 45 s) and the sample finishes without asking', async () => {
    const lag = lagging(createFakeBackend({ role: 'admin', noDesk: true }), 75_000);
    try {
      const root = await openStart(lag.backend);
      await press(root, 'Create sample desk');
      for (let i = 0; i < 40 && !words(root).includes('The sample desk is ready'); i += 1) await settle();
      expect(words(root)).toContain('The sample desk is ready');
      expect(words(root)).not.toContain('taking longer than it should');
      expect(words(root)).not.toContain('Carry on');
      // It waited between the empty calls instead of calling as fast as it could.
      expect(lag.seeds.length).toBeLessThan(25);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('when nothing changes for a minute and a half it stops and asks, instead of calling forever', async () => {
    const lag = lagging(createFakeBackend({ role: 'admin', noDesk: true }), Number.POSITIVE_INFINITY);
    try {
      const root = await openStart(lag.backend);
      await press(root, 'Create sample desk');
      for (let i = 0; i < 40 && !words(root).includes('taking longer than it should'); i += 1) await settle();
      // The button on screen then is "Carry on" (no step failed), so the words name it (Astra's second review, 3.1).
      expect(words(root)).toContain('This is taking longer than it should. Press Carry on to keep going.');
      expect(elements(root, 'Button').some((node) => words(node) === 'Carry on')).toBe(true);
      expect(lag.now()).toBeGreaterThanOrEqual(SEED_STALL_LIMIT_MS);
      expect(lag.now()).toBeLessThan(SEED_STALL_LIMIT_MS + 60_000);
      expect(lag.seeds.length).toBeLessThan(40);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
