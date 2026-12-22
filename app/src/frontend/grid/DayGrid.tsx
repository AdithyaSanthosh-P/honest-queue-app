/**
 * Reviewers by day (plan T-304): one row per reviewer, in team order then the desk's listed
 * order; one column per working day, and holidays so a closed day is never a surprise. Each
 * square says what that reviewer does that day: a request's key (press it to see why that
 * request's date is what it is), "Away", "Free" or "Closed".
 *
 * Built on `DynamicTable`, which UI Kit renders natively; whether an `xcss` grid reads better at
 * 1280 px is T-006's on-site check.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Button, DynamicTable, Inline, Lozenge, Stack, Text } from '@forge/react';
import { formatDay, type DayGrid, type DeskId, type GridCell, type IsoDate, type NameDirectory, type RequestId } from '../../../shared';
import { addDays } from '../../../shared/dates';
import { ResultView, useResolver } from '../shared';
import { ChangedNotice } from './DateExplanation';
import { cellWords, dayRangeWords, shownDays } from './words';

/** How many working days one page of the grid shows (three working weeks). */
export const GRID_DAYS = 15;

/** One square, as UI Kit elements only: it sits in a table cell, where our own components can't (T-006). */
export function cellContent(cell: GridCell, names: NameDirectory, onOpen: (request: RequestId) => void) {
  const words = cellWords(cell, names);
  if (cell.kind === 'work') {
    return (
      <Button appearance="subtle" spacing="compact" onClick={() => onOpen(cell.request)}>
        {words}
      </Button>
    );
  }
  if (cell.kind === 'away') return <Lozenge appearance="removed">{words}</Lozenge>;
  if (cell.kind === 'closed') return <Lozenge appearance="default">{words}</Lozenge>;
  return <Text color="color.text.subtlest">{words}</Text>;
}

/** One page of the grid, once it has loaded. */
export const DayGridView = ({
  grid,
  onOpen,
}: {
  grid: DayGrid;
  /** Opens the explanation of a request's date. */
  onOpen: (request: RequestId) => void;
}) => {
  const columns = shownDays(grid.days);
  const head = {
    cells: [
      { key: 'reviewer', content: 'Reviewer' },
      ...columns.map((index) => {
        const day = grid.days[index];
        const [weekday, ...date] = formatDay(day.date).split(' ');
        // Today and a holiday can be the same day: show both (review).
        const today = day.date === grid.clock.today;
        return {
          key: day.date,
          content: (
            <Stack space="space.0">
              <Text weight="semibold">{weekday}</Text>
              <Text>{date.join(' ')}</Text>
              {today && <Text size="small">Today</Text>}
              {day.holidayName !== null && <Text size="small">{day.holidayName}</Text>}
            </Stack>
          ),
        };
      }),
    ],
  };
  const rows = grid.rows.map((row) => ({
    key: row.reviewer,
    cells: [
      {
        key: 'reviewer',
        content: (
          <Stack space="space.0">
            <Text weight="semibold">{grid.names.reviewers[row.reviewer] ?? 'Someone'}</Text>
            <Text size="small" color="color.text.subtle">
              {grid.names.teams[row.team] ?? 'No team'}
            </Text>
          </Stack>
        ),
      },
      ...columns.map((index) => ({
        key: grid.days[index].date,
        content: cellContent(row.cells[index], grid.names, onOpen),
      })),
    ],
  }));
  const first = grid.days[columns[0] ?? 0]?.date;
  const last = grid.days[columns[columns.length - 1] ?? 0]?.date;
  return (
    <DynamicTable
      label={first && last ? `Reviewers by day, ${dayRangeWords(first, last)}` : 'Reviewers by day'}
      head={head}
      rows={rows}
      emptyView={<Text>No reviewers on this desk yet. Add them in the desk settings.</Text>}
    />
  );
};

/** The grid for a desk, a page of three working weeks at a time. */
export const DayGridSection = ({
  deskId,
  onOpen,
  revision,
  onShowLatest,
}: {
  deskId: DeskId;
  onOpen: (request: RequestId) => void;
  /** The desk revision on screen. A new one asks again on the same page; a newer answer says the desk changed (review). */
  revision?: number;
  onShowLatest?: () => void;
}) => {
  /** The first day of each page shown so far; the last is the one on screen. */
  const [pages, setPages] = useState<IsoDate[]>([]);
  const from = pages[pages.length - 1];
  const { state, reload } = useResolver('getDayGrid', from === undefined ? { deskId, days: GRID_DAYS } : { deskId, from, days: GRID_DAYS });
  const lastDay = state.status === 'ok' ? state.data.days[state.data.days.length - 1]?.date : undefined;
  // A saved change asks again for the page on screen, rather than starting over at page 1 (review).
  const seen = useRef(revision);
  useEffect(() => {
    if (seen.current === revision) return;
    seen.current = revision;
    reload();
  }, [revision, reload]);
  const changed = state.status === 'ok' && revision !== undefined && state.data.deskRevision !== revision;
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center">
        <Button isDisabled={pages.length === 0} onClick={() => setPages((current) => current.slice(0, -1))}>
          Earlier
        </Button>
        <Button isDisabled={lastDay === undefined} onClick={() => lastDay !== undefined && setPages((current) => [...current, addDays(lastDay, 1)])}>
          Later
        </Button>
      </Inline>
      {changed && <ChangedNotice onShowLatest={onShowLatest} />}
      <ResultView state={state} surface="desk" onRetry={reload}>
        {(grid) => <DayGridView grid={grid} onOpen={onOpen} />}
      </ResultView>
    </Stack>
  );
};
