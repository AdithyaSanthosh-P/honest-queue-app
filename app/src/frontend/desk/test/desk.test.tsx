/**
 * The desk view (plan T-303) against the stand-in services. Verify: "reorder persists and bumps
 * the version; states per §9".
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import type { DeskView, RequestId } from '../../../../shared';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider, EMPTY_WORDS } from '../../shared';
import { actions, elements, render, settle, textOf, words } from '../../shared/test/render';
import { DeskScreen } from '../DeskScreen';
import { moveRow } from '../order';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));

// ---------------------------------------------------------------- the new order

describe('moveRow', () => {
  const order = ['a', 'b', 'c', 'd'];
  it('moves a row up or down', () => {
    expect(moveRow(order, { sourceIndex: 3, destination: { index: 0 } })).toEqual(['d', 'a', 'b', 'c']);
    expect(moveRow(order, { sourceIndex: 0, destination: { index: 2 } })).toEqual(['b', 'c', 'a', 'd']);
  });
  it('a drop that changes nothing, or makes no sense, gives no new order', () => {
    expect(moveRow(order, { sourceIndex: 1 })).toBeNull();
    expect(moveRow(order, { sourceIndex: 1, destination: { index: 1 } })).toBeNull();
    expect(moveRow(order, { sourceIndex: 4, destination: { index: 0 } })).toBeNull();
    expect(moveRow(order, { sourceIndex: 0, destination: { index: -1 } })).toBeNull();
    expect(moveRow(order, { sourceIndex: 0.5, destination: { index: 1 } })).toBeNull();
  });
});

// ---------------------------------------------------------------- the screen

async function open(fake: FakeBackend) {
  const openRovo = vi.fn();
  const screen = await render(
    <BackendProvider backend={fake}>
      <DeskScreen projectId={SAMPLE.projectId} rovoEnabled openRovo={openRovo} />
    </BackendProvider>,
  );
  await settle();
  return { screen, openRovo };
}

/** The queue's table (the day grid below it is a table too). */
function table(root: ReactTestInstance): ReactTestInstance {
  const found = elements(root, 'DynamicTable').filter((candidate) => !String(candidate.props.label).startsWith('Reviewers by day'));
  expect(found).toHaveLength(1);
  return found[0];
}

/** The table's rows as text, cell by cell (rows are props, so they are read without rendering). */
function rowsOf(root: ReactTestInstance): string[][] {
  const rows = (table(root).props.rows ?? []) as Array<{ cells: Array<{ content: unknown }> }>;
  return rows.map((row) => row.cells.map((cell) => textOf(cell.content)));
}

/** The request IDs in the table's order. */
function orderOf(root: ReactTestInstance): RequestId[] {
  return ((table(root).props.rows ?? []) as Array<{ key: string }>).map((row) => row.key);
}

async function drop(root: ReactTestInstance, sourceIndex: number, index: number): Promise<void> {
  await act(async () => (table(root).props.onRankEnd as (drop: unknown) => void)({ sourceIndex, sourceKey: '', destination: { index } }));
  await settle();
}

function button(root: ReactTestInstance, label: string): ReactTestInstance {
  const found = elements(root, 'Button').find((candidate) => words(candidate) === label);
  if (found === undefined) throw new Error(`No "${label}" button.`);
  return found;
}

async function deskOf(fake: FakeBackend): Promise<DeskView> {
  const result = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

/**
 * A drag the stand-in accepts without a reason (it moves nobody into a missed promise), and one
 * that needs a reason, found on twin desks so the screen's own desk is untouched.
 */
async function findDrops(): Promise<{ harmless: [number, number]; needsReason: [number, number] }> {
  let harmless: [number, number] | null = null;
  let needsReason: [number, number] | null = null;
  const length = (await deskOf(createFakeBackend())).requests.length;
  for (let from = length - 1; from >= 0 && (harmless === null || needsReason === null); from -= 1) {
    for (const to of [0, from - 1, from + 1]) {
      if (to < 0 || to >= length || to === from) continue;
      const twin = createFakeBackend();
      const view = await deskOf(twin);
      const order = moveRow(
        view.requests.map((row) => row.requestId),
        { sourceIndex: from, destination: { index: to } },
      );
      if (order === null) continue;
      const result = await twin.invoke('reorderRequests', { deskId: view.desk.deskId, expectedRevision: view.desk.revision, order });
      if (result.ok && harmless === null) harmless = [from, to];
      if (!result.ok && result.error.code === 'INVALID_INPUT' && needsReason === null) needsReason = [from, to];
    }
  }
  if (harmless === null || needsReason === null) throw new Error('The sample desk has no drag of each kind.');
  return { harmless, needsReason };
}

describe('the desk view, for a desk lead', () => {
  it('shows the queue in order with finish, promise and the frozen-clock banner', async () => {
    const fake = createFakeBackend();
    const view = await deskOf(fake);
    const { screen } = await open(fake);
    const seen = words(screen.root);
    expect(seen).toContain('Sample desk');
    expect(seen).toContain(`${view.desk.projectName}: review desk`);
    expect(orderOf(screen.root)).toEqual(view.requests.map((row) => row.requestId));
    const rows = rowsOf(screen.root);
    expect(rows[0][0]).toBe('1');
    expect(rows[0][1]).toBe(`${view.requests[0].key} ${view.requests[0].title}`);
    for (const row of rows) expect(row[3]).toMatch(/^(Promised \w{3} \d{1,2} \w{3}|No promised date)$/);
    expect(table(screen.root).props.isRankable).toBe(true);
  });

  it('a harmless drag is saved at once, and the desk moves on a version', async () => {
    const { harmless } = await findDrops();
    const fake = createFakeBackend();
    const before = fake.control.revision();
    const { screen } = await open(fake);
    const expected = moveRow(orderOf(screen.root), { sourceIndex: harmless[0], destination: { index: harmless[1] } });
    await drop(screen.root, ...harmless);
    expect(orderOf(screen.root)).toEqual(expected);
    expect(fake.control.revision()).toBe(before + 1);
    expect((await deskOf(fake)).requests.map((row) => row.requestId)).toEqual(expected);
  });

  it('a drag that makes someone miss a promise asks why first, then records it', async () => {
    const { needsReason } = await findDrops();
    const fake = createFakeBackend();
    const before = fake.control.revision();
    const { screen } = await open(fake);
    const original = orderOf(screen.root);
    await drop(screen.root, ...needsReason);
    // Nothing saved yet: the lead sees who would move and must give a reason.
    expect(fake.control.revision()).toBe(before);
    expect(orderOf(screen.root)).toEqual(original);
    expect(words(screen.root)).toMatch(/miss(es)? (its|their) promise/);
    expect(words(screen.root)).toContain('after its promised');
    expect(table(screen.root).props.isRankable).toBe(false);
    expect(button(screen.root, 'Keep this order').props.isDisabled).toBe(true);
    await act(async () => (elements(screen.root, 'Select')[0].props.onChange as (option: unknown) => void)({ value: 'deal-deadline' }));
    await act(async () => (elements(screen.root, 'TextArea')[0].props.onChange as (event: unknown) => void)({ target: { value: 'Signing on Friday' } }));
    expect(button(screen.root, 'Keep this order').props.isDisabled).toBe(false);
    await act(async () => (button(screen.root, 'Keep this order').props.onClick as () => void)());
    await settle();
    expect(fake.control.revision()).toBe(before + 1);
    expect(words(screen.root)).toContain('Saved. The new order moved');
    expect(orderOf(screen.root)).not.toEqual(original);
  });

  it('a reason typed fast keeps every character, and picking its kind afterwards keeps it (on site, T-701)', async () => {
    const { needsReason } = await findDrops();
    const fake = createFakeBackend();
    const before = fake.control.revision();
    const { screen } = await open(fake);
    await drop(screen.root, ...needsReason);
    const area = elements(screen.root, 'TextArea')[0];
    const select = elements(screen.root, 'Select')[0];
    expect(area.props.value).toBeUndefined();
    const typed = 'We have a signed board decision for this deal, so it goes first.';
    await act(async () => {
      for (let end = 1; end <= typed.length; end += 1) (area.props.onChange as (event: unknown) => void)({ target: { value: typed.slice(0, end) } });
      (select.props.onChange as (option: unknown) => void)({ value: 'deal-deadline' });
    });
    await settle();
    await act(async () => (button(screen.root, 'Keep this order').props.onClick as () => void)());
    await settle();
    expect(fake.control.revision()).toBe(before + 1);
    expect(words(screen.root)).toContain('Saved. The new order moved');
  });

  it('cancel leaves the order as it was', async () => {
    const { needsReason } = await findDrops();
    const fake = createFakeBackend();
    const { screen } = await open(fake);
    const original = orderOf(screen.root);
    await drop(screen.root, ...needsReason);
    await act(async () => (button(screen.root, 'Cancel').props.onClick as () => void)());
    expect(words(screen.root)).not.toContain('Keep this order');
    expect(orderOf(screen.root)).toEqual(original);
    expect(table(screen.root).props.isRankable).toBe(true);
  });

  it('if another lead changed the desk meanwhile, nothing is saved and it offers the latest', async () => {
    const { harmless } = await findDrops();
    const fake = createFakeBackend();
    const { screen } = await open(fake);
    fake.control.otherLeadReorders();
    const theirs = fake.control.revision();
    await drop(screen.root, ...harmless);
    expect(fake.control.revision()).toBe(theirs);
    expect(words(screen.root)).toContain('Someone changed this desk while you were looking');
    const latest = actions(screen.root).find((action) => action.label === 'Show the latest');
    expect(latest).toBeDefined();
    await act(async () => latest?.click());
    await settle();
    expect(orderOf(screen.root)).toEqual((await deskOf(fake)).requests.map((row) => row.requestId));
  });

  it('"Place it" puts a new request at the bottom, or says why it can\'t', async () => {
    const twin = createFakeBackend();
    const twinView = await deskOf(twin);
    expect(twinView.unplaced.length).toBeGreaterThan(0);
    const first = twinView.unplaced[0];
    const answer = await twin.invoke('placeAtBottom', { deskId: twinView.desk.deskId, requestId: first.requestId });

    const fake = createFakeBackend();
    const { screen } = await open(fake);
    expect(words(screen.root)).toContain('Waiting for a place');
    const place = elements(screen.root, 'Button').filter((candidate) => words(candidate) === 'Place it');
    expect(place).toHaveLength(twinView.unplaced.length);
    await act(async () => (place[0].props.onClick as () => void)());
    await settle();
    if (answer.ok) {
      expect(orderOf(screen.root).at(-1)).toBe(first.requestId);
    } else {
      expect(answer.error.code).toBe('INVALID_INPUT');
      expect(words(screen.root)).toContain('Placing it at the bottom would move other dates');
      expect(words(screen.root)).toContain('compare offers');
    }
  });

  it('when Jira changed, "Read from Jira" brings the desk up to date', async () => {
    const fake = createFakeBackend();
    const view = await deskOf(fake);
    const leaving = view.requests[view.requests.length - 1].requestId;
    fake.control.resolveInJira(leaving);
    const { screen } = await open(fake);
    expect(words(screen.root)).toContain('Requests changed in Jira');
    const read = actions(screen.root).find((action) => action.label === 'Read from Jira');
    await act(async () => read?.click());
    await settle();
    expect(words(screen.root)).not.toContain('Requests changed in Jira');
    expect(orderOf(screen.root)).not.toContain(leaving);
  });

  it('"Read from Jira" is always there, with when the desk last read Jira (final review, section 4 #8)', async () => {
    const fake = createFakeBackend();
    const { screen } = await open(fake);
    expect(words(screen.root)).not.toContain('Requests changed in Jira');
    expect(words(screen.root)).toContain('Last read from Jira');
    const calls = vi.spyOn(fake, 'invoke');
    await act(async () => (button(screen.root, 'Read from Jira').props.onClick as () => void)());
    await settle();
    expect(calls.mock.calls.some(([name]) => name === 'syncDesk')).toBe(true);
  });

  it('a desk that has not read Jira yet says so, rather than looking empty', async () => {
    const fake = createFakeBackend();
    const invoke = fake.invoke.bind(fake);
    vi.spyOn(fake, 'invoke').mockImplementation((async (name: string, request: unknown) => {
      const result = await (invoke as unknown as (name: string, request: unknown) => ReturnType<typeof fake.invoke>)(name, request);
      if (name === 'getDesk' && result.ok) {
        const data = result.data as DeskView;
        return { ok: true, data: { ...data, desk: { ...data.desk, lastSyncedAt: null } } };
      }
      return result;
    }) as typeof fake.invoke);
    const { screen } = await open(fake);
    expect(words(screen.root)).toContain("hasn't read its requests from Jira yet");
    expect(button(screen.root, 'Read from Jira')).toBeDefined();
  });

  it('a failed read from Jira is said in plain words', async () => {
    const fake = createFakeBackend();
    const { screen } = await open(fake);
    fake.control.failNext('syncDesk', 'FAILED');
    await act(async () => (button(screen.root, 'Read from Jira').props.onClick as () => void)());
    await settle();
    expect(words(screen.root)).toContain("Couldn't read the requests from Jira just now");
  });

  /** The stand-in, with the desk view changed on its way out. */
  function withDesk(fake: FakeBackend, change: (data: DeskView) => DeskView) {
    const invoke = fake.invoke.bind(fake);
    vi.spyOn(fake, 'invoke').mockImplementation((async (name: string, request: unknown) => {
      const result = await (invoke as unknown as (name: string, request: unknown) => ReturnType<typeof fake.invoke>)(name, request);
      if (name === 'getDesk' && result.ok) return { ok: true, data: change(result.data as DeskView) };
      return result;
    }) as typeof fake.invoke);
  }

  it('a failed first read from Jira is said in plain words, not as a desk never tried', async () => {
    const fake = createFakeBackend();
    withDesk(fake, (data) => ({ ...data, desk: { ...data.desk, lastSyncedAt: null, lastReadProblem: "Couldn't read the requests from Jira just now. Jira said: no access." } }));
    const { screen } = await open(fake);
    expect(words(screen.root)).toContain("Couldn't read the requests from Jira just now");
    expect(words(screen.root)).not.toContain("hasn't read its requests from Jira yet");
  });

  it("a request the caller can't open reads as one, with no stray key or space", async () => {
    const fake = createFakeBackend();
    const hidden = { key: '', title: "A request you can't open" };
    withDesk(fake, (data) => {
      const [first, ...rest] = data.requests;
      const [waiting, ...others] = data.unplaced;
      return {
        ...data,
        requests: [{ ...first, ...hidden }, ...rest],
        unplaced: waiting === undefined ? others : [{ ...waiting, ...hidden }, ...others],
        names: { ...data.names, requests: { ...data.names.requests, [first.requestId]: hidden, ...(waiting ? { [waiting.requestId]: hidden } : {}) } },
      };
    });
    const { screen } = await open(fake);
    const texts = elements(screen.root, 'Text').map((node) => textOf(node));
    const cells = elements(screen.root, 'DynamicTable').flatMap((table) => ((table.props.rows ?? []) as Array<{ cells: Array<{ content: unknown }> }>).flatMap((row) => row.cells.map((cell) => textOf(cell.content))));
    const all = [...texts, ...cells];
    expect(all.some((text) => text === "A request you can't open")).toBe(true);
    expect(all.filter((text) => text.includes("A request you can't open")).every((text) => !/^\s|\s$|\s\s/.test(text))).toBe(true);
  });

  it('"Ask Rovo" opens the agent about this desk', async () => {
    const fake = createFakeBackend();
    const { screen, openRovo } = await open(fake);
    await act(async () => (button(screen.root, 'Ask Rovo').props.onClick as () => void)());
    expect(openRovo).toHaveBeenCalledWith(`List the ${SAMPLE.projectKey} review desk.`);
  });
});

describe('the desk view, for an agent who is not a lead', () => {
  it('reads the same desk but cannot reorder or place', async () => {
    const fake = createFakeBackend({ role: 'agent' });
    const { screen } = await open(fake);
    expect(table(screen.root).props.isRankable).toBe(false);
    expect(elements(screen.root, 'Button').filter((candidate) => words(candidate) === 'Place it')).toHaveLength(0);
    expect(words(screen.root)).toContain('Only a desk lead can change the order.');
  });
});

describe('the desk view, states per architecture §9', () => {
  it('while loading, the table frame shows with its loading overlay', async () => {
    const never = { invoke: () => new Promise(() => undefined) } as unknown as FakeBackend;
    const screen = await render(
      <BackendProvider backend={never}>
        <DeskScreen projectId={SAMPLE.projectId} rovoEnabled={false} openRovo={() => undefined} />
      </BackendProvider>,
    );
    expect(table(screen.root).props.isLoading).toBe(true);
    expect(textOf(table(screen.root).props.emptyView)).toBe('Loading the desk…');
  });

  it('someone who is not an agent in the space sees why', async () => {
    const { screen } = await open(createFakeBackend({ role: 'outsider' }));
    expect(words(screen.root)).toContain('agent');
    expect(elements(screen.root, 'DynamicTable')).toHaveLength(0);
  });

  it('a space without a desk says so', async () => {
    const { screen } = await open(createFakeBackend({ noDesk: true }));
    expect(words(screen.root)).toContain("doesn't have a desk yet");
  });

  it('a failure offers "Try again", which works', async () => {
    const fake = createFakeBackend();
    fake.control.failNext('getDesk', 'FAILED');
    const { screen } = await open(fake);
    expect(words(screen.root)).toContain('Something went wrong');
    await act(async () => actions(screen.root)[0].click());
    await settle();
    expect(table(screen.root).props.label).toBe("Requests in this desk's queue, in order");
  });

  it('an empty queue shows the empty words', async () => {
    const fake = createFakeBackend();
    const view = await deskOf(fake);
    for (const row of view.requests) fake.control.resolveInJira(row.requestId);
    await fake.invoke('syncDesk', { deskId: view.desk.deskId });
    const { screen } = await open(fake);
    expect(rowsOf(screen.root)).toEqual([]);
    expect((table(screen.root).props.emptyView as { props: { header: string } }).props.header).toBe(EMPTY_WORDS.desk);
  });
});

// ---------------------------------------------------------------- coord's review of T-303 (each failed before its fix)

describe('desk view review fixes', () => {
  /** Opens the reason form with a drag that needs a reason. */
  async function openReasonForm(fake: FakeBackend) {
    const { needsReason } = await findDrops();
    const { screen } = await open(fake);
    await drop(screen.root, ...needsReason);
    expect(words(screen.root)).toContain('Keep this order');
    return screen;
  }
  async function fill(root: ReactTestInstance, reason: string) {
    await act(async () => (elements(root, 'Select')[0].props.onChange as (option: unknown) => void)({ value: 'deal-deadline' }));
    await act(async () => (elements(root, 'TextArea')[0].props.onChange as (event: unknown) => void)({ target: { value: reason } }));
  }

  it('1. "Show the latest" clears the warning, and dragging is off while it shows', async () => {
    const { harmless } = await findDrops();
    const fake = createFakeBackend();
    const { screen } = await open(fake);
    fake.control.otherLeadReorders();
    await drop(screen.root, ...harmless);
    expect(table(screen.root).props.isRankable).toBe(false);
    await act(async () => actions(screen.root).find((action) => action.label === 'Show the latest')?.click());
    await settle();
    expect(words(screen.root)).not.toContain('Someone changed this desk');
    expect(table(screen.root).props.isRankable).toBe(true);
  });

  it('2a. a reason over the limit is counted and cannot be sent', async () => {
    const screen = await openReasonForm(createFakeBackend());
    await fill(screen.root, 'x'.repeat(501));
    expect(words(screen.root)).toContain('501 of 500 characters');
    expect(button(screen.root, 'Keep this order').props.isDisabled).toBe(true);
    await fill(screen.root, 'Signing on Friday');
    expect(words(screen.root)).toContain('17 of 500 characters');
  });

  it('2b. a failure while keeping the order leaves the form open with the typed reason, and says why inside it', async () => {
    const fake = createFakeBackend();
    const screen = await openReasonForm(fake);
    await fill(screen.root, 'Signing on Friday');
    fake.control.failNext('reorderRequests', 'FAILED');
    await act(async () => (button(screen.root, 'Keep this order').props.onClick as () => void)());
    await settle();
    expect(words(screen.root)).toContain('Keep this order');
    expect(elements(screen.root, 'TextArea')[0].props.defaultValue).toBe('Signing on Friday');
    expect(words(screen.root)).toContain('Not saved');
    await act(async () => (button(screen.root, 'Keep this order').props.onClick as () => void)());
    await settle();
    expect(words(screen.root)).toContain('Saved. The new order moved');
  });

  it('2c. "Place it" and "Read from Jira" wait while the reason form is open', async () => {
    const fake = createFakeBackend();
    const view = await deskOf(fake);
    fake.control.resolveInJira(view.requests[view.requests.length - 1].requestId);
    const screen = await openReasonForm(fake);
    for (const place of elements(screen.root, 'Button').filter((candidate) => words(candidate) === 'Place it')) {
      expect(place.props.isDisabled).toBe(true);
    }
    expect(actions(screen.root).map((action) => action.label)).not.toContain('Read from Jira');
  });

  it('3. a fast double drop or double click sends one change, and never says "not saved" for it', async () => {
    const { harmless } = await findDrops();
    const fake = createFakeBackend();
    const { screen } = await open(fake);
    const calls = vi.spyOn(fake, 'invoke');
    const rank = table(screen.root).props.onRankEnd as (drop: unknown) => void;
    await act(async () => {
      rank({ sourceIndex: harmless[0], sourceKey: '', destination: { index: harmless[1] } });
      rank({ sourceIndex: harmless[0], sourceKey: '', destination: { index: harmless[1] } });
    });
    await settle();
    expect(calls.mock.calls.filter(([name]) => name === 'reorderRequests')).toHaveLength(1);
    expect(words(screen.root)).not.toContain('not saved');

    const place = elements(screen.root, 'Button').find((candidate) => words(candidate) === 'Place it') as ReactTestInstance;
    await act(async () => {
      (place.props.onClick as () => void)();
      (place.props.onClick as () => void)();
    });
    await settle();
    expect(calls.mock.calls.filter(([name]) => name === 'placeAtBottom')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- found on the site (T-006)

describe('desk view fixes found on the site (docs/spikes/T-006.md)', () => {
  it('a late row shows its badges in the table with UI Kit elements only (our components break a prop slot)', async () => {
    const fake = createFakeBackend();
    const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
    if (!desk.ok) throw new Error(desk.error.message);
    // Make Globex late in the saved plan: a promise before its finish.
    const globex = desk.data.requests.find((row) => row.key === SAMPLE.globexKey);
    fake.control.changePromiseInJira(globex?.requestId ?? '', '2027-01-04');
    await fake.invoke('syncDesk', { deskId: SAMPLE.deskId });
    const { screen } = await open(fake);
    const row = rowsOf(screen.root).find((cells) => cells[1].startsWith(SAMPLE.globexKey));
    expect(row?.[4]).toBe('Late');
  });

  it('a drag that is not saved gives the table a new key, so it drops the order it drew', async () => {
    const { needsReason } = await findDrops();
    const fake = createFakeBackend();
    const { screen } = await open(fake);
    const firstKey = tableKey(screen.root);
    await drop(screen.root, ...needsReason);
    const afterDrop = tableKey(screen.root);
    expect(afterDrop).not.toBe(firstKey);
    await act(async () => (buttons(screen.root, 'Cancel')[0].props.onClick as () => void)());
    await settle();
    expect(tableKey(screen.root)).not.toBe(afterDrop);
  });
});

/** The queue table's React key, read from the element that rendered it. */
function tableKey(root: ReactTestInstance): string | null {
  const node = table(root) as unknown as { _fiber?: { key?: string | null } };
  return node._fiber?.key ?? null;
}

function buttons(root: ReactTestInstance, label: string): ReactTestInstance[] {
  return elements(root, 'Button').filter((candidate) => words(candidate) === label);
}

/** The Move up / Move down buttons of each row, read from the rows prop. */
function moveButtons(root: ReactTestInstance, label: 'Move up' | 'Move down'): Array<{ props: { isDisabled?: boolean; onClick: () => unknown } }> {
  const rows = (table(root).props.rows ?? []) as Array<{ cells: Array<{ key: string; content: React.ReactElement<{ children: React.ReactNode }> }> }>;
  return rows.flatMap((row) => {
    const cell = row.cells.find((candidate) => candidate.key === 'move');
    if (!cell) return [];
    return React.Children.toArray(cell.content.props.children).filter(
      (child): child is React.ReactElement<{ isDisabled?: boolean; onClick: () => unknown; children: React.ReactNode }> => React.isValidElement(child) && textOf(child) === label,
    );
  });
}

describe('reordering by keyboard (T-804)', () => {
  /** The first row whose move down one place keeps every promise, so it saves at once. */
  async function harmlessStepDown(): Promise<number> {
    for (let index = 0; ; index += 1) {
      const twin = createFakeBackend();
      const view = await deskOf(twin);
      if (index >= view.requests.length - 1) throw new Error('No harmless move down on the sample desk.');
      const order = moveRow(view.requests.map((row) => row.requestId), { sourceIndex: index, destination: { index: index + 1 } });
      if (order === null) continue;
      const result = await twin.invoke('reorderRequests', { deskId: view.desk.deskId, expectedRevision: view.desk.revision, order });
      if (result.ok) return index;
    }
  }

  it('each row has Move up and Move down buttons that do what a drag does', async () => {
    const index = await harmlessStepDown();
    const fake = createFakeBackend();
    const { screen } = await open(fake);
    const before = orderOf(screen.root);
    const downs = moveButtons(screen.root, 'Move down');
    const ups = moveButtons(screen.root, 'Move up');
    expect(downs).toHaveLength(before.length);
    expect(ups[0].props.isDisabled).toBe(true);
    expect(downs[before.length - 1].props.isDisabled).toBe(true);
    await act(async () => {
      await (downs[index].props.onClick as () => unknown)();
    });
    await settle();
    expect(orderOf(screen.root)).toEqual(moveRow(before, { sourceIndex: index, destination: { index: index + 1 } }) ?? []);
  });

  it('someone who is not a lead gets no move buttons', async () => {
    const { screen } = await open(createFakeBackend({ role: 'agent' }));
    expect([...moveButtons(screen.root, 'Move up'), ...moveButtons(screen.root, 'Move down')]).toHaveLength(0);
    expect(table(screen.root).props.head.cells.map((cell: { key: string }) => cell.key)).not.toContain('move');
  });
});
