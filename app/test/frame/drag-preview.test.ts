/**
 * The live drag preview's pure parts (wave 2, C): what an order would do to every date, worked out
 * by the same scheduler function the server uses to record a reorder, the words on each row, moving
 * a row by drag or keyboard, and when to fall back to "preview after drop".
 * Verify: `npm test -- drag-preview`.
 */
import { describe, expect, it } from 'vitest';
import type { DeskInput, QueuedRequest } from '../../shared/scheduler';
import { impactsBetween } from '../../src/scheduler';
import {
  keyMove,
  LIVE_BUDGET_MS,
  LIVE_ROW_LIMIT,
  modeFor,
  moveItem,
  previewOrder,
  reordered,
  rowLabel,
} from '../../src/frame/drag-preview/preview';
import { DRAG_EVENTS, readData, readDrop } from '../../src/frame/drag-preview/messages';

const step = (team: string, days: number, reviewer: string | null = null) => ({ team, days, reviewer, owner: null });

/** Ana does Legal, one request a day: the order decides who finishes when. */
const SMALL: DeskInput = {
  today: '2027-01-04',
  teams: [{ id: 't-legal', name: '' }],
  reviewers: [{ id: 'r-ana', team: 't-legal', name: '' }],
  absences: [],
  holidays: [],
  requests: [
    { id: 'A', promisedDate: '2027-01-04', steps: [step('t-legal', 1)] },
    { id: 'B', promisedDate: '2027-01-06', steps: [step('t-legal', 1)] },
    { id: 'C', promisedDate: null, steps: [step('t-legal', 1)] },
  ],
};

/** A busy desk of `count` requests over three teams and six reviewers, with days off. */
function bigDesk(count: number): DeskInput {
  const teams = ['t1', 't2', 't3'].map((id) => ({ id, name: '' }));
  const reviewers = teams.flatMap((team, index) => [0, 1].map((n) => ({ id: `r${index}${n}`, team: team.id, name: '' })));
  const requests: QueuedRequest[] = Array.from({ length: count }, (_, index) => ({
    id: `R${index}`,
    promisedDate: `2027-0${1 + Math.floor(index / 25)}-${String(5 + (index % 20)).padStart(2, '0')}`,
    steps: [step(teams[index % 3].id, 1 + (index % 3)), step(teams[(index + 1) % 3].id, 1 + (index % 2))],
  }));
  return { today: '2027-01-04', teams, reviewers, absences: [{ reviewer: 'r00', date: '2027-01-06' }, { reviewer: 'r11', date: '2027-01-07' }], holidays: ['2027-01-26'], requests };
}

describe('previewing an order', () => {
  it('moves the queue into the new order, keeping each request as it is', () => {
    const next = reordered(SMALL, ['C', 'A', 'B']);
    expect(next.requests.map((request) => request.id)).toEqual(['C', 'A', 'B']);
    expect(next.requests[1]).toEqual(SMALL.requests[0]);
    expect(() => reordered(SMALL, ['A', 'B'])).toThrow();
    expect(() => reordered(SMALL, ['A', 'B', 'X'])).toThrow();
  });

  it('gives exactly what the server would record for that order: who moves, by how much, who newly misses a promise', () => {
    const order = ['B', 'C', 'A'];
    const preview = previewOrder(SMALL, order);
    const server = impactsBetween(SMALL, reordered(SMALL, order));
    expect(preview.impacts).toEqual(server.impacts);
    expect(preview.newlyLate).toEqual(new Set(server.newlyLate));
    // A was due Mon 4 and done Mon 4; third in line it finishes Wed 6: newly late.
    expect(preview.newlyLate.has('A')).toBe(true);
    expect(preview.byRequest.get('A')).toMatchObject({ finishAfter: '2027-01-06', workingDaysLater: 2, newlyLate: true });
    // B and C each move up a day.
    expect(preview.byRequest.get('B')).toMatchObject({ finishAfter: '2027-01-04', workingDaysLater: -1, newlyLate: false });
    expect(preview.byRequest.get('C')).toMatchObject({ finishAfter: '2027-01-05', workingDaysLater: -1, newlyLate: false });
  });

  it('the same order as now moves nobody', () => {
    const preview = previewOrder(SMALL, ['A', 'B', 'C']);
    expect(preview.impacts).toEqual([]);
    expect(preview.newlyLate.size).toBe(0);
  });

  it(`stays under ${LIVE_BUDGET_MS} ms on a ${LIVE_ROW_LIMIT}-request desk`, () => {
    const desk = bigDesk(LIVE_ROW_LIMIT);
    const order = desk.requests.map((request) => request.id);
    order.unshift(order.pop() as string);
    previewOrder(desk, order); // warm up
    const runs = Array.from({ length: 5 }, () => previewOrder(desk, order).ms);
    expect(Math.max(...runs)).toBeLessThan(LIVE_BUDGET_MS);
  });
});

describe('the words on each row', () => {
  it('names a newly late row in words, not only by colour', () => {
    expect(rowLabel({ newlyLate: true, workingDaysLater: 2, finishAfter: '2027-01-06' } as never)).toEqual({ text: 'Newly late: Wed 6 Jan', tone: 'danger' });
    expect(rowLabel({ newlyLate: false, workingDaysLater: 1, finishAfter: '2027-01-07' } as never)).toEqual({ text: '1 working day later: Thu 7 Jan', tone: 'warning' });
    expect(rowLabel({ newlyLate: false, workingDaysLater: 3, finishAfter: '2027-01-11' } as never)).toEqual({ text: '3 working days later: Mon 11 Jan', tone: 'warning' });
    expect(rowLabel({ newlyLate: false, workingDaysLater: -1, finishAfter: '2027-01-04' } as never)).toEqual({ text: 'Earlier: Mon 4 Jan', tone: 'success' });
    expect(rowLabel({ newlyLate: false, workingDaysLater: 0, finishAfter: null } as never)).toEqual({ text: 'No date in this order', tone: 'warning' });
    expect(rowLabel(undefined)).toBeNull();
  });
});

describe('moving rows', () => {
  it('a drag moves one row to a new place', () => {
    expect(moveItem(['A', 'B', 'C', 'D'], 3, 1)).toEqual(['A', 'D', 'B', 'C']);
    expect(moveItem(['A', 'B', 'C', 'D'], 0, 3)).toEqual(['B', 'C', 'D', 'A']);
    expect(moveItem(['A', 'B'], 1, 1)).toEqual(['A', 'B']);
    expect(moveItem(['A', 'B'], 5, 0)).toEqual(['A', 'B']);
  });

  it('Alt with an arrow moves the focused row and keeps it focused; anything else does nothing', () => {
    expect(keyMove(['A', 'B', 'C'], 1, { key: 'ArrowUp', altKey: true })).toEqual({ order: ['B', 'A', 'C'], focus: 0 });
    expect(keyMove(['A', 'B', 'C'], 1, { key: 'ArrowDown', altKey: true })).toEqual({ order: ['A', 'C', 'B'], focus: 2 });
    expect(keyMove(['A', 'B', 'C'], 0, { key: 'ArrowUp', altKey: true })).toBeNull();
    expect(keyMove(['A', 'B', 'C'], 2, { key: 'ArrowDown', altKey: true })).toBeNull();
    expect(keyMove(['A', 'B', 'C'], 1, { key: 'ArrowUp', altKey: false })).toBeNull();
    expect(keyMove(['A', 'B', 'C'], 1, { key: 'x', altKey: true })).toBeNull();
  });
});

describe('when to preview', () => {
  it(`live up to ${LIVE_ROW_LIMIT} rows while previews stay under ${LIVE_BUDGET_MS} ms; after the drop otherwise`, () => {
    expect(modeFor(LIVE_ROW_LIMIT, null)).toBe('live');
    expect(modeFor(LIVE_ROW_LIMIT, LIVE_BUDGET_MS - 1)).toBe('live');
    expect(modeFor(LIVE_ROW_LIMIT + 1, null)).toBe('after-drop');
    expect(modeFor(10, LIVE_BUDGET_MS)).toBe('after-drop');
  });
});

describe('the messages between the queue page and the Frame', () => {
  const current = { deskId: 'desk-1', revision: 7, ids: ['A', 'B', 'C'] };

  it('has one name per message, all under the app\'s own prefix', () => {
    expect(Object.values(DRAG_EVENTS)).toEqual(['hq-drag-preview:ready', 'hq-drag-preview:data', 'hq-drag-preview:drop']);
  });

  it('a drop is used only when it is a new order of exactly this queue, for this desk and revision', () => {
    expect(readDrop({ deskId: 'desk-1', revision: 7, order: ['C', 'A', 'B'] }, current)).toEqual(['C', 'A', 'B']);
    expect(readDrop({ deskId: 'desk-1', revision: 7, order: ['A', 'B', 'C'] }, current)).toBeNull(); // nothing moved
    expect(readDrop({ deskId: 'desk-2', revision: 7, order: ['C', 'A', 'B'] }, current)).toBeNull();
    expect(readDrop({ deskId: 'desk-1', revision: 6, order: ['C', 'A', 'B'] }, current)).toBeNull();
    expect(readDrop({ deskId: 'desk-1', revision: 7, order: ['C', 'A'] }, current)).toBeNull();
    expect(readDrop({ deskId: 'desk-1', revision: 7, order: ['C', 'A', 'X'] }, current)).toBeNull();
    expect(readDrop({ deskId: 'desk-1', revision: 7, order: ['C', 'C', 'A'] }, current)).toBeNull();
    expect(readDrop({ deskId: 'desk-1', revision: 7, order: 'C,A,B' }, current)).toBeNull();
    expect(readDrop(null, current)).toBeNull();
  });

  it('the Frame takes data only in the shape it expects', () => {
    const good = {
      deskId: 'desk-1',
      revision: 1,
      rows: SMALL.requests.map((request) => ({ requestId: request.id, key: `DESK-${request.id}`, title: 'T', earliestFinish: null, promisedDate: null, late: null })),
      input: SMALL,
    };
    expect(readData(good)).toEqual(good);
    expect(readData({ ...good, rows: 'x' })).toBeNull();
    expect(readData({ ...good, input: null })).toBeNull();
    expect(readData({ ...good, revision: '1' })).toBeNull();
    // The rows must be exactly the plan's queue, in order, or every preview would throw (coord's review).
    const rows = SMALL.requests.map((request) => ({ requestId: request.id, key: request.id, title: '', earliestFinish: null, promisedDate: null, late: null }));
    expect(readData({ ...good, rows })).toEqual({ ...good, rows });
    expect(readData({ ...good, rows: [rows[1], rows[0], rows[2]] })).toBeNull();
    expect(readData({ ...good, rows: rows.slice(1) })).toBeNull();
    expect(readData(undefined)).toBeNull();
  });
});

