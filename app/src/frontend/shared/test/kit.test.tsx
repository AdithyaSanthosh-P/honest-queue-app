import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES, err, ok, type AppError, type Backend, type Clock, type DeskView } from '../../../../shared';
import { createFakeBackend, SAMPLE } from '../../../../shared/fakes';
import {
  AskRovoButton,
  BackendProvider,
  ClockBanner,
  createBridgeBackend,
  dateBadges,
  EMPTY_WORDS,
  ErrorState,
  finishWords,
  formatDayWithYear,
  noDateReason,
  PORTAL_PROBLEM_WORDS,
  promisedWords,
  ResultView,
  UNREACHABLE_MESSAGE,
  UNREADABLE_MESSAGE,
  useResolver,
  useRovoEnabled,
  type Surface,
} from '..';
import { act } from 'react-test-renderer';
import { KitGallery, SAMPLE_DATES } from '../../gallery/Gallery';
import { actions, elements, render, settle, words } from './render';

// `@forge/react` can't load outside Atlassian; its components are only names, so a stub stands in.
vi.mock('@forge/react', () => import('./forge-react-stub'));

afterEach(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------- words

describe('words for dates', () => {
  it('says each kind of date plainly', () => {
    expect(finishWords(SAMPLE_DATES['on time'])).toBe('Tue 5 Jan');
    expect(finishWords(SAMPLE_DATES['could change'])).toBe('Fri 8 Jan, could change');
    expect(finishWords(SAMPLE_DATES['no date'])).toBe('No date yet');
    expect(finishWords(SAMPLE_DATES['past the horizon'])).toBe('After Tue 4 Jan 2028');
    expect(finishWords(SAMPLE_DATES.done)).toBe('Done');
  });

  it('says why there is no date', () => {
    expect(noDateReason(SAMPLE_DATES['no date'])).toBe('Step 2 has no size.');
    expect(noDateReason(SAMPLE_DATES['past the horizon'])).toMatch(/last day this desk plans for/);
    expect(noDateReason(SAMPLE_DATES['on time'])).toBe('');
  });

  it('promises, years and badges', () => {
    expect(promisedWords('2027-01-06')).toBe('Promised Wed 6 Jan');
    expect(promisedWords(null)).toBe('No promised date');
    expect(formatDayWithYear('2027-01-04')).toBe('Mon 4 Jan 2027');
    expect(dateBadges(SAMPLE_DATES['on time'])).toEqual([]);
    expect(dateBadges(SAMPLE_DATES.late).map((badge) => badge.text)).toEqual(['Late']);
    expect(dateBadges(SAMPLE_DATES['could change']).map((badge) => badge.text)).toEqual(['Could change']);
    expect(dateBadges(SAMPLE_DATES['no date']).map((badge) => badge.text)).toEqual(['No date']);
  });
});

// ---------------------------------------------------------------- the envelope client

describe('createBridgeBackend', () => {
  it('passes the resolver name and payload, and hands back the envelope as is', async () => {
    const invoke = vi.fn(async () => ok({ message: 'pong' }));
    const backend = createBridgeBackend(invoke);
    await expect(backend.invoke('getDesk', { projectId: '10000' })).resolves.toEqual({ ok: true, data: { message: 'pong' } });
    expect(invoke).toHaveBeenCalledWith('getDesk', { projectId: '10000' });
  });

  it('turns a failed call into FAILED, in plain words', async () => {
    const backend = createBridgeBackend(async () => {
      throw new Error('network down');
    });
    await expect(backend.invoke('ping')).resolves.toEqual({ ok: false, error: { code: 'FAILED', message: UNREACHABLE_MESSAGE } });
  });

  it('turns an answer that is not an envelope into FAILED', async () => {
    const backend = createBridgeBackend(async () => ({ message: 'not an envelope' }));
    await expect(backend.invoke('ping')).resolves.toEqual({ ok: false, error: { code: 'FAILED', message: UNREADABLE_MESSAGE } });
  });

  it('keeps a resolver error as it is', async () => {
    const backend = createBridgeBackend(async () => err('NO_PERMISSION'));
    await expect(backend.invoke('ping')).resolves.toMatchObject({ ok: false, error: { code: 'NO_PERMISSION' } });
  });
});

// ---------------------------------------------------------------- loading a resolver on screen

const DeskTitle = () => {
  const { state, reload } = useResolver('getDesk', { projectId: SAMPLE.projectId });
  return (
    <ResultView state={state} surface="desk" onRetry={reload}>
      {(desk: DeskView) => <>{`Desk for ${desk.desk.projectKey}, ${desk.requests.length} requests`}</>}
    </ResultView>
  );
};

describe('useResolver and ResultView, with the stand-in services', () => {
  it('shows loading, then the data', async () => {
    const screen = await render(
      <BackendProvider backend={createFakeBackend()}>
        <DeskTitle />
      </BackendProvider>,
    );
    await settle();
    expect(words(screen.root)).toMatch(/^Desk for DESK, \d+ requests$/);
  });

  it('shows the loading state while waiting', async () => {
    const never: Backend = { invoke: () => new Promise(() => undefined) } as unknown as Backend;
    const screen = await render(
      <BackendProvider backend={never}>
        <DeskTitle />
      </BackendProvider>,
    );
    expect(words(screen.root)).toContain('Loading the desk…');
    expect(elements(screen.root, 'Spinner')).toHaveLength(1);
  });

  it('shows "no access" to someone who may not see the desk', async () => {
    const screen = await render(
      <BackendProvider backend={createFakeBackend({ role: 'outsider' })}>
        <DeskTitle />
      </BackendProvider>,
    );
    await settle();
    // The server's own words: what was refused (review item 1).
    expect(words(screen.root)).toContain('You need to be an agent in this space.');
  });

  it('while setting up, says so and tries again by itself until it works', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const fake = createFakeBackend({ settingUp: true });
    const screen = await render(
      <BackendProvider backend={fake}>
        <DeskTitle />
      </BackendProvider>,
    );
    await settle();
    expect(words(screen.root)).toMatch(/try again by itself/);
    fake.control.setSettingUp(false);
    await vi.advanceTimersByTimeAsync(30_000);
    await settle();
    expect(words(screen.root)).toMatch(/^Desk for DESK/);
  });

  it('"Try again" after a failure calls the resolver again', async () => {
    const fake = createFakeBackend();
    fake.control.failNext('getDesk', 'FAILED');
    const screen = await render(
      <BackendProvider backend={fake}>
        <DeskTitle />
      </BackendProvider>,
    );
    await settle();
    expect(words(screen.root)).toContain('Something went wrong');
    const retry = actions(screen.root);
    expect(retry.map((action) => action.label)).toEqual(['Try again']);
    await act(async () => retry[0].click());
    await settle();
    expect(words(screen.root)).toMatch(/^Desk for DESK/);
  });
});

// ---------------------------------------------------------------- the states, per surface

describe('ErrorState, as architecture §9 words it for each surface', () => {
  const show = (code: AppError['code'], surface: Surface, extra: { onRetry?: () => void; onSetUp?: () => void } = {}) =>
    render(<ErrorState error={{ code, message: '' }} surface={surface} {...extra} />);

  it('the portal shows a customer one plain line, or nothing at all', async () => {
    for (const code of ERROR_CODES) {
      const screen = await show(code, 'portal');
      const seen = words(screen.root).trim();
      expect([code, seen === '' || seen === PORTAL_PROBLEM_WORDS]).toEqual([code, true]);
    }
    for (const code of ['NO_PERMISSION', 'NOT_CONFIGURED', 'NOT_VISIBLE', 'NOT_FOUND'] as const) {
      expect(words((await show(code, 'portal')).root).trim()).toBe('');
    }
  });

  it('no access and not set up say what to do, in each surface\'s words', async () => {
    expect(words((await show('NO_PERMISSION', 'desk')).root)).toContain('You need to be an agent');
    expect(words((await show('NO_PERMISSION', 'start')).root)).toContain('Ask a Jira admin');
    const setUp = vi.fn();
    const notConfigured = await show('NOT_CONFIGURED', 'desk', { onSetUp: setUp });
    expect(words(notConfigured.root)).toContain("doesn't have a desk yet");
    const setUpButton = actions(notConfigured.root);
    expect(setUpButton.map((action) => action.label)).toEqual(['Set up this desk']);
    setUpButton[0].click();
    expect(setUp).toHaveBeenCalledTimes(1);
    expect(actions((await show('NOT_CONFIGURED', 'desk')).root)).toEqual([]);
  });

  it('offers "Try again" only where trying again can help', async () => {
    const retry = vi.fn();
    for (const code of ['FAILED', 'SETTING_UP', 'STALE', 'NOT_FOUND'] as const) {
      const offered = actions((await show(code, 'desk', { onRetry: retry })).root);
      expect([code, offered.map((action) => action.label)]).toEqual([code, ['Try again']]);
      offered[0].click();
    }
    expect(retry).toHaveBeenCalledTimes(4);
    for (const code of ['INVALID_INPUT', 'TOO_LARGE', 'INCOMPLETE', 'NOT_VISIBLE'] as const) {
      expect([code, actions((await show(code, 'desk', { onRetry: retry })).root)]).toEqual([code, []]);
    }
  });

  it('every error has a title and words, never an empty message', async () => {
    for (const code of ERROR_CODES) {
      for (const surface of ['start', 'desk', 'request'] as Surface[]) {
        expect([code, surface, words((await show(code, surface)).root).trim().length > 0]).toEqual([code, surface, true]);
      }
    }
  });
});

// ---------------------------------------------------------------- clock banner and Rovo

describe('the frozen-clock banner', () => {
  it('shows the frozen day on a sample desk, and nothing on a real one', async () => {
    const frozen: Clock = { mode: 'frozen', today: '2027-01-04' };
    expect(words((await render(<ClockBanner clock={frozen} />)).root)).toContain('as if today were Mon 4 Jan 2027');
    expect(words((await render(<ClockBanner clock={{ mode: 'real', today: '2027-01-04' }} />)).root)).toBe('');
  });
});

const RovoProbe = ({ isEnabled }: { isEnabled: () => Promise<boolean> }) => {
  const enabled = useRovoEnabled(isEnabled);
  return <AskRovoButton enabled={enabled} open={() => undefined} />;
};

describe('"Ask Rovo"', () => {
  it('appears only when Rovo is known to be on', async () => {
    const on = await render(<RovoProbe isEnabled={async () => true} />);
    await settle();
    expect(words(on.root)).toBe('Ask Rovo');
    const off = await render(<RovoProbe isEnabled={async () => false} />);
    await settle();
    expect(words(off.root)).toBe('');
    const broken = await render(<RovoProbe isEnabled={async () => Promise.reject(new Error('no Rovo'))} />);
    await settle();
    expect(words(broken.root)).toBe('');
  });
});

// ---------------------------------------------------------------- the gallery

describe('the gallery of every state', () => {
  it('shows every date, every error on every surface, and both Rovo states', async () => {
    const screen = await render(<KitGallery />);
    const seen = words(screen.root);
    for (const facts of Object.values(SAMPLE_DATES)) expect(seen).toContain(finishWords(facts));
    expect(seen).toContain('Sample desk');
    expect(seen).toContain('Ask Rovo');
    expect(seen).toContain('Something went wrong');
    expect(seen).toContain('Setting up');
    expect(seen).toContain(PORTAL_PROBLEM_WORDS);
    for (const words of Object.values(EMPTY_WORDS)) expect(seen).toContain(words);
  });

  it('leaves no Text, Heading, Button, Stack or Inline empty (UI Kit rule)', async () => {
    const screen = await render(<KitGallery />);
    for (const type of ['Text', 'Heading', 'Button', 'Stack', 'Inline']) {
      for (const element of elements(screen.root, type)) {
        expect([type, element.children.length > 0]).toEqual([type, true]);
      }
    }
  });
});
