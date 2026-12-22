/**
 * Day grid and date explanation (plan T-304) against the stand-in services. Verify: Globex's
 * explanation reads "Privacy: Maya only. Maya is out Wed 6 Jan. Starts Thu." (with the rush
 * request at the top, as compared).
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import { BASIS_NOTE, type Backend, type DateExplanation, type DayColumn, type ExplainedStep, type NameDirectory, type ResolverName } from '../../../../shared';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { DeskScreen } from '../../desk/DeskScreen';
import { BackendProvider } from '../../shared';
import { actions, elements, render, settle, textOf, words } from '../../shared/test/render';
import { DateExplanationView } from '../DateExplanation';
import { DayGridView } from '../DayGrid';
import { cellWords, dayLines, eligibleWords, shownDays, stepSummary, uncertainWords, waitRuns } from '../words';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));

// ---------------------------------------------------------------- the words

const NAMES: NameDirectory = {
  teams: { legal: 'Legal', privacy: 'Privacy' },
  reviewers: { ana: 'Ana', ben: 'Ben', maya: 'Maya' },
  requests: { r1: { key: 'DESK-1', title: 'One' }, r2: { key: 'DESK-2', title: 'Two' } },
};

const away = (date: string, ...who: string[]) => ({
  date,
  state: {
    kind: 'wait' as const,
    wait: {
      date,
      request: 'r2',
      step: 0,
      reason: 'away' as const,
      detail: { team: 'legal', limitedTo: 'team' as const, blockers: who.map((reviewer) => ({ reviewer, why: 'away' as const })) },
    },
  },
});
const busy = (date: string, reviewer: string, request: string) => ({
  date,
  state: {
    kind: 'wait' as const,
    wait: {
      date,
      request: 'r2',
      step: 0,
      reason: 'busy' as const,
      detail: { team: 'legal', limitedTo: 'team' as const, blockers: [{ reviewer, why: 'busy' as const, request, step: 0 }] },
    },
  },
});
const work = (date: string, reviewer: string) => ({ date, state: { kind: 'work' as const, slot: { date, reviewer, request: 'r2', step: 0 } } });

function step(overrides: Partial<ExplainedStep>): ExplainedStep {
  return {
    team: 'legal',
    days: 1,
    eligible: ['ana', 'ben'],
    limitedTo: 'team',
    start: null,
    finish: null,
    workedBy: [],
    timeline: [],
    ...overrides,
  };
}

describe('explanation words', () => {
  it('say who may do a step', () => {
    expect(eligibleWords({ eligible: ['maya'], limitedTo: 'named' }, NAMES)).toBe('Maya only');
    expect(eligibleWords({ eligible: ['maya'], limitedTo: 'team' }, NAMES)).toBe('Maya only');
    expect(eligibleWords({ eligible: ['ben', 'ana'], limitedTo: 'team' }, NAMES)).toBe('Ben or Ana');
    expect(eligibleWords({ eligible: ['ben', 'ana', 'maya'], limitedTo: 'team' }, NAMES)).toBe('Ben, Ana or Maya');
    expect(eligibleWords({ eligible: ['ana'], limitedTo: 'owner' }, NAMES)).toBe('Ana started this step and keeps it');
    expect(eligibleWords({ eligible: [], limitedTo: 'team' }, NAMES)).toBe('nobody on the desk can do it');
    expect(eligibleWords({ eligible: ['ghost'], limitedTo: 'named' }, NAMES)).toBe('Someone only');
  });

  it('run waits for the same reason on following days together, and keep different reasons apart', () => {
    const legal = step({
      timeline: [
        away('2027-01-04', 'ana', 'ben'),
        away('2027-01-05', 'ana', 'ben'),
        busy('2027-01-06', 'ana', 'r1'),
        work('2027-01-07', 'ana'),
      ],
      start: '2027-01-07',
      finish: '2027-01-07',
    });
    expect(waitRuns(legal, NAMES).map((run) => run.words)).toEqual([
      'Ana and Ben are out Mon 4 Jan to Tue 5 Jan.',
      'Wed 6 Jan: Ana is working on DESK-1.',
    ]);
    expect(stepSummary(legal, NAMES)).toBe(
      'Legal: Ana or Ben. Ana and Ben are out Mon 4 Jan to Tue 5 Jan. Wed 6 Jan: Ana is working on DESK-1. Starts Thu.',
    );
  });

  it('name the start in full when no day was just named, and the finish when it is another day', () => {
    expect(stepSummary(step({ start: '2027-01-04', finish: '2027-01-04', timeline: [work('2027-01-04', 'ana')] }), NAMES)).toBe(
      'Legal: Ana or Ben. Starts Mon 4 Jan.',
    );
    expect(stepSummary(step({ days: 3, start: '2027-01-04', finish: '2027-01-06' }), NAMES)).toBe(
      'Legal: Ana or Ben. Starts Mon 4 Jan, finishes Wed 6 Jan.',
    );
    // A wait more than a week before the start: the start gets its full date.
    const late = step({ timeline: [away('2027-01-04', 'ana', 'ben')], start: '2027-01-12', finish: '2027-01-12' });
    expect(stepSummary(late, NAMES)).toBe('Legal: Ana or Ben. Ana and Ben are out Mon 4 Jan. Starts Tue 12 Jan.');
  });

  it('say when a step is done, not planned, or has no team', () => {
    expect(stepSummary(step({ days: 0 }), NAMES)).toBe('Legal: Ana or Ben. Already done.');
    expect(stepSummary(step({ days: null }), NAMES)).toBe('Legal: Ana or Ben. Not planned yet.');
    expect(stepSummary(step({ team: null, eligible: [] }), NAMES)).toBe('This step has no team yet.');
  });

  it('list each day with the shared wording, and say what could change a date', () => {
    const legal = step({ timeline: [busy('2027-01-04', 'ana', 'r1'), work('2027-01-05', 'ben')] });
    expect(dayLines(legal, NAMES)).toEqual(['Mon 4 Jan: Waits. Legal: Ana is working on DESK-1.', 'Tue 5 Jan: Ben works on it.']);
    expect(uncertainWords([], NAMES)).toBe('');
    expect(uncertainWords(['r1'], NAMES)).toBe('This date could change: DESK-1 is missing inputs.');
    expect(uncertainWords(['r1', 'r2'], NAMES)).toBe('This date could change: DESK-1 and DESK-2 are missing inputs.');
  });

  it('show working days and holidays in the grid, not weekends, and word each square', () => {
    const days: DayColumn[] = [
      { date: '2027-01-15', weekday: 5, working: true, holidayName: null },
      { date: '2027-01-16', weekday: 6, working: false, holidayName: null },
      { date: '2027-01-17', weekday: 7, working: false, holidayName: null },
      { date: '2027-01-18', weekday: 1, working: false, holidayName: 'Company day' },
    ];
    expect(shownDays(days)).toEqual([0, 3]);
    expect(cellWords({ kind: 'work', request: 'r1', step: 0 }, NAMES)).toBe('DESK-1');
    expect(cellWords({ kind: 'work', request: 'gone', step: 0 }, NAMES)).toBe('Another request');
    expect(cellWords({ kind: 'away', note: 'Doctor' }, NAMES)).toBe('Away');
    expect(cellWords({ kind: 'free' }, NAMES)).toBe('Free');
    expect(cellWords({ kind: 'closed' }, NAMES)).toBe('Closed');
  });
});

// ---------------------------------------------------------------- the explanation

async function idOf(fake: FakeBackend, key: string): Promise<string> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  const row = [...desk.data.requests, ...desk.data.unplaced].find((candidate) => candidate.key === key);
  if (!row) throw new Error(`no request ${key}`);
  return row.requestId;
}

async function explain(backend: Backend, requestId: string, preview?: { previewId: string; offerId: string }, onClose?: () => void) {
  const screen = await render(
    <BackendProvider backend={backend}>
      <DateExplanationView requestId={requestId} preview={preview} onClose={onClose} />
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
  await settle();
}

describe('one date opened up', () => {
  it('Verify: with the rush request at the top, Globex reads "Privacy: Maya only. Maya is out Wed 6 Jan. Starts Thu."', async () => {
    const fake = createFakeBackend();
    const compared = await fake.invoke('compareOffers', { requestId: await idOf(fake, SAMPLE.rushKey) });
    if (!compared.ok) throw new Error(compared.error.message);
    const top = compared.data.offers.find((offer) => offer.placement.kind === 'top');
    if (!top) throw new Error('the comparison has no top offer');
    const root = await explain(fake, await idOf(fake, SAMPLE.globexKey), { previewId: compared.data.previewId, offerId: top.offerId });
    const seen = words(root);
    expect(seen).toContain('Why DESK-102 finishes Thu 7 Jan');
    expect(seen).toContain('Step 1. Legal: Ben or Ana. Mon 4 Jan: Ben is working on DESK-101 and Ana is working on DESK-119. Starts Tue.');
    expect(seen).toContain('Step 2. Privacy: Maya only. Maya is out Wed 6 Jan. Starts Thu.');
    expect(seen).toContain('Wed 6 Jan: Waits. Privacy: Maya only. Maya is out.');
    expect(seen).toContain('Thu 7 Jan: Maya works on it.');
    expect(seen).toContain('Late');
    expect(seen).toContain('Promised Wed 6 Jan');
  });

  it('as the desk stands, Globex is on time and nobody waits', async () => {
    const fake = createFakeBackend();
    const seen = words(await explain(fake, await idOf(fake, SAMPLE.globexKey)));
    expect(seen).toContain('Why DESK-102 finishes Tue 5 Jan');
    expect(seen).toContain('Step 1. Legal: Ben or Ana. Starts Mon 4 Jan.');
    expect(seen).toContain('Step 2. Privacy: Maya only. Starts Tue 5 Jan.');
    expect(seen).not.toContain('Waits');
    expect(seen).toContain('Sample desk');
  });

  it('a request with missing inputs says it has no date yet, and why', async () => {
    // Answered directly: every request placed on the sample desk has a date.
    const data: DateExplanation = {
      explanation: {
        id: 'r2',
        position: 3,
        status: 'none',
        finish: null,
        promisedDate: null,
        late: null,
        missing: [{ request: 'r2', step: 1, what: 'size' }],
        uncertainBecause: [],
        steps: [step({ start: '2027-01-04', finish: '2027-01-04', timeline: [work('2027-01-04', 'ana')] }), step({ team: 'privacy', eligible: ['maya'], days: null })],
      },
      names: NAMES,
      clock: { mode: 'real', today: '2027-01-04' },
      deskRevision: 1,
      basis: BASIS_NOTE,
    };
    const seen = words(await explain({ invoke: () => Promise.resolve({ ok: true, data }) } as unknown as Backend, 'r2'));
    expect(seen).toContain('Why DESK-2 has no date yet');
    expect(seen).toContain('Step 2 has no size.');
    expect(seen).toContain('Step 2. Privacy: Maya only. Not planned yet.');
    expect(seen).not.toContain('Sample desk');
  });

  it('a request that is not in the queue says so', async () => {
    const fake = createFakeBackend();
    expect(words(await explain(fake, await idOf(fake, SAMPLE.incompleteKey)))).toContain("That request isn't in this plan.");
  });

  it("a comparison that is gone says so with the server's words, and can still be closed", async () => {
    const fake = createFakeBackend();
    const onClose = vi.fn();
    const root = await explain(fake, await idOf(fake, SAMPLE.globexKey), { previewId: 'gone', offerId: 'gone' }, onClose);
    expect(words(root)).toContain("That comparison isn't available any more. Compare again.");
    await press(root, 'Close');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('a failure offers "Try again", which works', async () => {
    const fake = createFakeBackend();
    fake.control.failNext('explainDate', 'FAILED');
    const root = await explain(fake, await idOf(fake, SAMPLE.globexKey));
    expect(words(root)).toContain('Something went wrong');
    await act(async () => actions(root).find((action) => action.label === 'Try again')?.click());
    await settle();
    expect(words(root)).toContain('Why DESK-102 finishes Tue 5 Jan');
  });
});

// ---------------------------------------------------------------- on the desk view

/** Counts every call the screen makes, on its way to the stand-in. */
function counting(fake: FakeBackend): { backend: Backend; count: (name: ResolverName) => number } {
  const calls: ResolverName[] = [];
  const invoke = fake.invoke as (name: ResolverName, payload?: unknown) => Promise<unknown>;
  return {
    count: (name) => calls.filter((call) => call === name).length,
    backend: {
      invoke: (name: ResolverName, payload?: unknown) => {
        calls.push(name);
        return invoke(name, payload);
      },
    } as unknown as Backend,
  };
}

async function openDesk(backend: Backend): Promise<ReactTestInstance> {
  const screen = await render(
    <BackendProvider backend={backend}>
      <DeskScreen projectId={SAMPLE.projectId} rovoEnabled={false} openRovo={() => undefined} />
    </BackendProvider>,
  );
  await settle();
  await settle();
  return screen.root;
}

const isGrid = (candidate: ReactTestInstance) => String(candidate.props.label).startsWith('Reviewers by day');

function grid(root: ReactTestInstance): ReactTestInstance {
  const found = elements(root, 'DynamicTable').filter(isGrid);
  expect(found).toHaveLength(1);
  return found[0];
}

function queueTable(root: ReactTestInstance): ReactTestInstance {
  const found = elements(root, 'DynamicTable').filter((candidate) => !isGrid(candidate));
  expect(found).toHaveLength(1);
  return found[0];
}

type Table = {
  head: { cells: Array<{ key: string; content: unknown }> };
  rows: Array<{ key: string; cells: Array<{ key: string; content: unknown }> }>;
};
type Pressable = { props: { onClick: () => void } };

/** The grid's square for one reviewer on one day. */
function square(root: ReactTestInstance, reviewer: string, date: string): { content: unknown } {
  const table = grid(root).props as Table;
  const row = table.rows.find((candidate) => textOf(candidate.cells[0].content).startsWith(reviewer));
  const cell = row?.cells.find((candidate) => candidate.key === date);
  if (!cell) throw new Error(`no square for ${reviewer} on ${date}`);
  return { content: cell.content };
}

/** What a square says: it is a component, so it is rendered on its own to read it. */
async function squareText(root: ReactTestInstance, reviewer: string, date: string): Promise<string> {
  const rendered = await render(square(root, reviewer, date).content as React.ReactElement);
  return words(rendered.root);
}

describe('the day grid on the desk view', () => {
  it('shows each reviewer by day: work, away, free and the holiday, without weekends', async () => {
    const root = await openDesk(createFakeBackend());
    const table = grid(root).props as Table;
    expect(grid(root).props.label).toBe('Reviewers by day, Mon 4 Jan to Mon 25 Jan');
    expect(table.rows.map((row) => textOf(row.cells[0].content))).toEqual([
      'BenLegal',
      'AnaLegal',
      'NoorPrivacy',
      'MayaPrivacy',
      'SamSecurity',
      'TaraSecurity',
      'FayFinance',
    ]);
    const heads = table.head.cells.map((cell) => textOf(cell.content));
    expect(heads[1]).toBe('Mon4 JanToday');
    expect(heads).toContain('Mon18 JanCompany day');
    expect(table.head.cells.map((cell) => cell.key)).not.toContain('2027-01-09');
    expect(await squareText(root, 'Maya', '2027-01-05')).toBe('DESK-102');
    expect(await squareText(root, 'Maya', '2027-01-06')).toBe('Away');
    expect(await squareText(root, 'Maya', '2027-01-08')).toBe('Free');
    expect(await squareText(root, 'Maya', '2027-01-18')).toBe('Closed');
  });

  it("pressing a request's square or its date in the queue opens that date up, and Close puts it away", async () => {
    const root = await openDesk(createFakeBackend());
    // A square is a prop of the table, so it is rendered on its own to press its button.
    const mayaTuesday = await render(square(root, 'Maya', '2027-01-05').content as React.ReactElement);
    await act(async () => (button(mayaTuesday.root, 'DESK-102').props.onClick as () => void)());
    await settle();
    expect(words(root)).toContain('Why DESK-102 finishes Tue 5 Jan');
    await press(root, 'Close');
    expect(words(root)).not.toContain('Why DESK-102');

    // The queue's finish date for the first request is a button too.
    const rows = (queueTable(root).props as Table).rows;
    const first = rows[0].cells.find((cell) => cell.key === 'finish')?.content as Pressable;
    await act(async () => first.props.onClick());
    await settle();
    expect(words(root)).toMatch(/Why DESK-101 finishes/);
  });

  it('pages three working weeks at a time, later and back', async () => {
    const root = await openDesk(createFakeBackend());
    expect(button(root, 'Earlier').props.isDisabled).toBe(true);
    await press(root, 'Later');
    expect(grid(root).props.label).toMatch(/^Reviewers by day, Tue 26 Jan to /);
    expect(button(root, 'Earlier').props.isDisabled).toBe(false);
    await press(root, 'Earlier');
    expect(grid(root).props.label).toBe('Reviewers by day, Mon 4 Jan to Mon 25 Jan');
  });

  it('asks for the grid again after a change to the desk is saved', async () => {
    const fake = createFakeBackend();
    const { backend, count } = counting(fake);
    const root = await openDesk(backend);
    expect(count('getDayGrid')).toBe(1);
    const order = (queueTable(root).props as Table).rows.map((row) => row.key);
    // Swap the last two: nobody newly misses a promise, so it saves at once and the desk moves on.
    await act(async () =>
      (queueTable(root).props.onRankEnd as (drop: unknown) => void)({
        sourceIndex: order.length - 1,
        sourceKey: '',
        destination: { index: order.length - 2 },
      }),
    );
    await settle();
    await settle();
    expect((queueTable(root).props as Table).rows.map((row) => row.key)).not.toEqual(order);
    expect(count('getDayGrid')).toBeGreaterThan(1);
    // The grid shows the new plan, not the old one: Ana's Monday follows the new queue.
    expect(grid(root).props.label).toBe('Reviewers by day, Mon 4 Jan to Mon 25 Jan');
  });
});

// ---------------------------------------------------------------- coord's review of T-304

describe('T-304 review fixes', () => {
  it('1. a date opens in a modal over the page, with Close in its footer', async () => {
    const root = await openDesk(createFakeBackend());
    const rows = (queueTable(root).props as Table).rows;
    const first = rows[0].cells.find((cell) => cell.key === 'finish')?.content as Pressable;
    await act(async () => first.props.onClick());
    await settle();
    const modals = elements(root, 'Modal');
    expect(modals).toHaveLength(1);
    expect(words(modals[0])).toMatch(/Why DESK-101 finishes/);
    const close = elements(modals[0], 'ModalFooter').flatMap((footer) => elements(footer, 'Button')).find((node) => words(node) === 'Close');
    await act(async () => (close?.props.onClick as () => void)());
    await settle();
    expect(elements(root, 'Modal')).toHaveLength(0);
  });

  it('2. when the desk changed since the queue on screen, the grid and the explanation say so and offer the latest', async () => {
    const fake = createFakeBackend();
    const root = await openDesk(fake);
    fake.control.otherLeadReorders();
    await press(root, 'Later');
    expect(words(root)).toContain('This desk changed since you opened it, so this may not match the queue.');
    const mayaTuesday = (grid(root).props as Table).rows; // the grid still shows
    expect(mayaTuesday.length).toBe(7);
    await press(root, 'Earlier');
    // The queue on screen is the old one; its first date opens the newer plan.
    const first = (queueTable(root).props as Table).rows[0].cells.find((cell) => cell.key === 'finish')?.content as Pressable;
    await act(async () => first.props.onClick());
    await settle();
    const modal = elements(root, 'Modal')[0];
    expect(words(modal)).toContain('This desk changed since you opened it, so this may not match the queue.');
    await act(async () => actions(modal).find((action) => action.label === 'Show the latest')?.click());
    await settle();
    await settle();
    expect(words(root)).not.toContain('This desk changed since you opened it');
  });

  it('3. a saved change keeps the grid on the page the lead was looking at', async () => {
    const fake = createFakeBackend();
    const root = await openDesk(fake);
    await press(root, 'Later');
    expect(grid(root).props.label).toMatch(/^Reviewers by day, Tue 26 Jan to /);
    const order = (queueTable(root).props as Table).rows.map((row) => row.key);
    await act(async () =>
      (queueTable(root).props.onRankEnd as (drop: unknown) => void)({ sourceIndex: order.length - 1, sourceKey: '', destination: { index: order.length - 2 } }),
    );
    await settle();
    await settle();
    expect(grid(root).props.label).toMatch(/^Reviewers by day, Tue 26 Jan to /);
  });

  it('nits: "out" everywhere, a start never reads before an earlier wait, past the plan says so, Today and a holiday both show', async () => {
    const mayaAway = away('2027-01-06', 'maya');
    mayaAway.state.wait.detail = { ...mayaAway.state.wait.detail, team: 'privacy', limitedTo: 'named' as 'team' };
    const privacy = step({ team: 'privacy', eligible: ['maya'], limitedTo: 'named', timeline: [mayaAway, work('2027-01-07', 'maya')] });
    expect(dayLines(privacy, NAMES)[0]).toBe('Wed 6 Jan: Waits. Privacy: Maya only. Maya is out.');
    const interrupted = step({
      days: 2,
      start: '2027-01-04',
      finish: '2027-01-06',
      timeline: [work('2027-01-04', 'ana'), busy('2027-01-05', 'ana', 'r1'), work('2027-01-06', 'ana')],
    });
    expect(stepSummary(interrupted, NAMES)).toBe('Legal: Ana or Ben. Starts Mon 4 Jan. Tue 5 Jan: Ana is working on DESK-1. Finishes Wed 6 Jan.');
    expect(stepSummary(step({ days: 2 }), NAMES, 'past-horizon')).toBe('Legal: Ana or Ben. Not reached in the days this desk plans for.');

    const holidayToday = await render(
      <DayGridView
        grid={{
          deskRevision: 1,
          clock: { mode: 'real', today: '2027-01-18' },
          days: [{ date: '2027-01-18', weekday: 1, working: false, holidayName: 'Company day' }],
          rows: [],
          names: NAMES,
        }}
        onOpen={() => undefined}
      />,
    );
    const head = (elements(holidayToday.root, 'DynamicTable')[0].props as Table).head.cells.map((cell) => textOf(cell.content));
    expect(head[1]).toBe('Mon18 JanTodayCompany day');
  });

  it('nits: the desk shows its sample-desk banner once, not again inside the explanation', async () => {
    const root = await openDesk(createFakeBackend());
    const rows = (queueTable(root).props as Table).rows;
    await act(async () => (rows[0].cells.find((cell) => cell.key === 'finish')?.content as Pressable).props.onClick());
    await settle();
    expect(elements(root, 'SectionMessage').filter((node) => node.props.title === 'Sample desk')).toHaveLength(1);
  });
});
