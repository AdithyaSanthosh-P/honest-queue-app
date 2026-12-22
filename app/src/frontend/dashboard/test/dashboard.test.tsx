import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { ReactTestInstance } from 'react-test-renderer';
import type { Backend, PromiseDashboard, ResolverName } from '../../../../shared';
import { createFakeBackend, SAMPLE } from '../../../../shared/fakes';
import { DeskTabs } from '../../desk/DeskPage';
import { BackendProvider } from '../../shared';
import { elements, render, settle, textOf, words } from '../../shared/test/render';
import { DashboardScreen } from '../DashboardScreen';
import { busiest, loadAppearance, recordHeadline, recordLine, riskLabel, trendData, trendGapWords } from '../words';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: async () => ({}) }, invoke: async () => undefined, router: { open: async () => undefined } }));

/**
 * The Dashboard tab (wave 2, D): how well the desk keeps its promises, the trend, the next four
 * weeks' load and the requests at risk, in plain words.
 */

async function open(backend: Backend): Promise<ReactTestInstance> {
  const screen = await render(
    <BackendProvider backend={backend}>
      <DashboardScreen deskId={SAMPLE.deskId} />
    </BackendProvider>,
  );
  await settle();
  return screen.root;
}

/** The stand-in backend, but with its dashboard changed by `change`. */
function withBoard(change: (board: PromiseDashboard) => PromiseDashboard): Backend {
  const fake = createFakeBackend();
  return {
    invoke: (async (name: ResolverName, ...payload: unknown[]) => {
      const answer = await (fake.invoke as (name: ResolverName, ...rest: unknown[]) => Promise<unknown>)(name, ...payload);
      if (name !== 'getDashboard') return answer;
      const result = answer as { ok: true; data: PromiseDashboard };
      return { ok: true, data: change(result.data) };
    }) as Backend['invoke'],
  };
}

describe('dashboard words', () => {
  it('say the record, the reasons and the load levels plainly', () => {
    expect(recordHeadline({ state: 'ready', kept: 35, missed: 14, percent: 71, since: '2026-10-19' })).toBe('71%');
    expect(recordLine({ state: 'ready', kept: 35, missed: 14, percent: 71, since: '2026-10-19' })).toBe('35 of 49 requests resolved by their first promised date, since Mon 19 Oct.');
    expect(recordHeadline({ state: 'not-enough-history', resolved: 3, needed: 5 })).toBe('Not enough history yet');
    expect(recordLine({ state: 'not-enough-history', resolved: 3, needed: 5 })).toBe(
      '3 of the 5 resolved requests needed so far. The record counts requests as they are resolved, against the date first promised.',
    );
    expect(['late', 'due-day', 'no-date', 'no-place'].map((reason) => riskLabel(reason as never))).toEqual(['Late', 'No slack', 'No date', 'No place']);
    expect(['light', 'busy', 'full', 'out'].map((level) => loadAppearance(level as never))).toEqual(['success', 'moved', 'removed', 'default']);
    expect(
      trendData([
        { weekOf: '2026-12-28', label: '28 Dec', resolved: 0, kept: 0, percent: null },
        { weekOf: '2027-01-04', label: '4 Jan', resolved: 2, kept: 1, percent: 50 },
      ]),
    ).toEqual([{ week: '4 Jan', series: 'Kept on first promise', percent: 50 }]);
  });
});

describe("coord's review of D: gaps in the trend, and nobody booked (SHOULD 3, 4)", () => {
  const week = (label: string, resolved: number, kept: number) => ({ weekOf: '2027-01-04', label, resolved, kept, percent: resolved === 0 ? null : Math.floor((kept * 100) / resolved) });

  it('names the weeks with nothing resolved, so the line visibly skips them', () => {
    expect(trendGapWords([week('21 Dec', 2, 1), week('28 Dec', 0, 0), week('4 Jan', 1, 1)])).toBe('No requests were resolved in the week of 28 Dec, so the line skips it.');
    expect(trendGapWords([week('14 Dec', 0, 0), week('21 Dec', 2, 1), week('28 Dec', 0, 0), week('4 Jan', 1, 1)])).toBe(
      'No requests were resolved in the weeks of 14 Dec and 28 Dec, so the line skips them.',
    );
    expect(trendGapWords([week('28 Dec', 1, 1), week('4 Jan', 1, 1)])).toBeNull();
  });

  it('draws the chart only with at least two weeks to join, and says why when there is one', async () => {
    const one = await open(withBoard((board) => ({ ...board, trend: board.trend.map((item, index) => (index === 11 ? item : { ...item, resolved: 0, kept: 0, percent: null })) })));
    expect(elements(one, 'LineChart')).toHaveLength(0);
    expect(words(one)).toContain('The week-by-week line needs at least two weeks with resolved requests.');
  });

  it('says "Nobody booked yet" when no reviewer has planned work in the four weeks', async () => {
    const root = await open(
      withBoard((board) => ({ ...board, load: { ...board.load, rows: board.load.rows.map((row) => ({ ...row, cells: row.cells.map((cell) => ({ ...cell, booked: 0, level: 'light' as const })) })) } })),
    );
    expect(words(root)).toContain('Nobody booked yet');
    expect(busiest({ load: { weeks: [], rows: [] }, names: { teams: {}, reviewers: {}, requests: {} } } as never)).toBeNull();
  });
});

describe('the Dashboard tab on the sample desk', () => {
  it('shows the record as sample history, the trend chart, every reviewer for four weeks and what is at risk', async () => {
    const fake = createFakeBackend();
    const grid = await fake.invoke('getDayGrid', { deskId: SAMPLE.deskId });
    const reviewers = grid.ok ? grid.data.rows.length : -1;
    const root = await open(fake);
    const text = words(root);
    expect(text).toContain('Sample history');
    expect(text).toMatch(/\d+%/);
    expect(text).toContain('resolved by their first promised date');
    // The trend: one point per week with something resolved (every week of the sample history).
    const [chart] = elements(root, 'LineChart');
    expect(chart.props).toMatchObject({ xAccessor: 'week', yAccessor: 'percent', colorAccessor: 'series' });
    expect((chart.props.data as unknown[]).length).toBe(12);
    // Load: a row per reviewer; a column for the name, the team, then each of the four weeks.
    const table = elements(root, 'DynamicTable').find((node) => node.props.label === 'Reviewer load for the next four weeks');
    expect(table).toBeDefined();
    const head = (table?.props.head as { cells: Array<{ content: unknown }> }).cells.map((cell) => cell.content);
    expect(head).toEqual(['Reviewer', 'Team', 'This week', expect.stringMatching(/^From \d+ \w+$/), expect.stringMatching(/^From/), expect.stringMatching(/^From/)]);
    expect((table?.props.rows as unknown[]).length).toBe(reviewers);
    expect(reviewers).toBeGreaterThan(3);
    // At risk: the rush has no place yet.
    const risks = elements(root, 'DynamicTable').find((node) => node.props.label === 'Requests at risk');
    const riskText = (risks?.props.rows as Array<{ cells: Array<{ content: unknown }> }>).flatMap((row) => row.cells.map((cell) => textOf(cell.content))).join(' ');
    expect(riskText).toContain(SAMPLE.rushKey);
    expect(riskText).toContain('No place');
  });

  it('a new desk says there is not enough history yet, and shows no chart', async () => {
    const root = await open(
      withBoard((board) => ({
        ...board,
        isSample: false,
        record: { state: 'not-enough-history', resolved: 2, needed: 5 },
        trend: board.trend.map((week) => ({ ...week, resolved: 0, kept: 0, percent: null })),
      })),
    );
    const text = words(root);
    expect(text).toContain('Not enough history yet');
    expect(text).toContain('2 of the 5 resolved requests needed so far');
    expect(text).not.toContain('Sample history');
    expect(elements(root, 'LineChart')).toHaveLength(0);
  });

  it('nothing at risk says so', async () => {
    const root = await open(withBoard((board) => ({ ...board, atRisk: [] })));
    expect(words(root)).toContain('Nothing at risk: every promised request is planned to finish by its date.');
  });

  it('sits on the queue page as a tab between Queue and Settings', async () => {
    const screen = await render(
      <BackendProvider backend={createFakeBackend()}>
        <DeskTabs projectId={SAMPLE.projectId} rovoEnabled={false} />
      </BackendProvider>,
    );
    await settle();
    expect(elements(screen.root, 'Tab').map((tab) => words(tab))).toEqual(['Queue', 'Dashboard', 'Settings']);
  });
});
