/**
 * The drag preview's page, inside a UI Kit Frame on the queue page (wave 2, C). Built by esbuild
 * into `static/drag-preview/build/app.js` (`npm run build:frame`); a test fails if the committed
 * bundle is stale.
 *
 * It shows the queue the page already shows, lets a desk lead drag a row (or move it with Alt and
 * an arrow key), and as the row moves works out what the new order would do to every date with the
 * same scheduler function the server uses to record a reorder. Newly late rows are labelled in
 * words. Dropping (or Enter) sends the order to the page, which saves it with `reorderRequests`.
 * Every piece of text goes in with `textContent`: nothing from the data is ever read as HTML.
 */
import { events } from '@forge/bridge';
import { formatDay } from '../../../shared/dates';
import { DRAG_EVENTS, readData, type DragData } from './messages';
import { keyMove, LIVE_BUDGET_MS, LIVE_ROW_LIMIT, modeFor, moveItem, previewOrder, rowLabel, type Preview } from './preview';

let data: DragData | null = null;
let order: string[] = [];
let preview: Preview | null = null;
let lastMs: number | null = null;
let dragging: string | null = null;
let focusIndex = -1;
let saving = false;

const list = document.getElementById('rows') as HTMLOListElement;
const status = document.getElementById('status') as HTMLElement;
const summary = document.getElementById('summary') as HTMLElement;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] => {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
};

const changed = (): boolean => data !== null && order.some((id, index) => id !== data?.rows[index]?.requestId);
const mode = () => modeFor(order.length, lastMs);

function recompute(): void {
  if (data === null) return;
  preview = changed() ? previewOrder(data.input, order) : null;
  if (preview !== null) lastMs = preview.ms;
}

function describeMode(): string {
  if (saving) return 'Saving this order…';
  if (mode() === 'live') return 'Drag a request, or focus it and press Alt with an arrow key. Dates update as it moves. Drop it, or press Enter, to save; Escape puts it back.';
  return lastMs !== null && lastMs >= LIVE_BUDGET_MS
    ? 'This desk is large, so the dates update after you drop. Press Escape to put it back.'
    : `This desk has more than ${LIVE_ROW_LIMIT} requests, so the dates update after you drop. Press Escape to put it back.`;
}

function render(): void {
  if (data === null) return;
  const rows = new Map(data.rows.map((row) => [row.requestId, row]));
  list.replaceChildren(
    ...order.map((id, index) => {
      const row = rows.get(id);
      const impact = preview?.byRequest.get(id);
      const label = rowLabel(impact);
      const item = el('li', `row${label?.tone === 'danger' ? ' newly-late' : ''}${dragging === id ? ' dragging' : ''}`);
      item.draggable = true;
      item.tabIndex = 0;
      item.dataset.id = id;
      item.setAttribute('aria-label', `${index + 1}. ${row?.key ?? ''} ${row?.title ?? ''}${label ? `. ${label.text}` : ''}`);
      item.append(el('span', 'place', String(index + 1)), el('span', 'handle', '⋮⋮'));
      const what = el('span', 'what');
      what.append(el('span', 'key', row?.key ?? ''), el('span', 'title', row?.title ?? ''));
      item.append(what);
      const finish = impact?.finishAfter ?? row?.earliestFinish ?? null;
      item.append(el('span', 'date', finish === null ? 'No date' : formatDay(finish)));
      item.append(el('span', 'promise', row?.promisedDate ? `Promised ${formatDay(row.promisedDate)}` : 'No promise'));
      if (label !== null) item.append(el('span', `label ${label.tone}`, label.text));
      wire(item, id);
      return item;
    }),
  );
  const late = preview?.newlyLate.size ?? 0;
  summary.textContent = preview === null ? '' : late === 0 ? 'In this order nobody newly misses a promise.' : `In this order ${late === 1 ? '1 request newly misses its promise' : `${late} requests newly miss their promise`}.`;
  summary.className = late > 0 ? 'summary danger' : 'summary';
  status.textContent = describeMode();
  if (focusIndex >= 0) (list.children[focusIndex] as HTMLElement | undefined)?.focus();
}

function save(): void {
  if (data === null || !changed() || saving) return;
  saving = true;
  void events.emit(DRAG_EVENTS.drop, { deskId: data.deskId, revision: data.revision, order: [...order] });
  render();
}

function reset(): void {
  if (data === null) return;
  order = data.rows.map((row) => row.requestId);
  preview = null;
  render();
}

function wire(item: HTMLLIElement, id: string): void {
  item.addEventListener('dragstart', (event) => {
    if (saving) return event.preventDefault();
    dragging = id;
    event.dataTransfer?.setData('text/plain', id);
    item.classList.add('dragging');
  });
  item.addEventListener('dragover', (event) => {
    if (dragging === null) return;
    event.preventDefault();
    const from = order.indexOf(dragging);
    const to = order.indexOf(id);
    if (from < 0 || to < 0 || from === to) return;
    order = moveItem(order, from, to);
    // Only on a change of target row, and only while it is quick enough.
    if (mode() === 'live') recompute();
    render();
  });
  item.addEventListener('drop', (event) => {
    event.preventDefault();
    dragging = null;
    if (mode() === 'after-drop' || preview === null) recompute();
    render();
    save();
  });
  item.addEventListener('dragend', () => {
    dragging = null;
    render();
  });
  item.addEventListener('keydown', (event) => {
    if (saving) return;
    const index = order.indexOf(id);
    const moved = keyMove(order, index, event);
    if (moved !== null) {
      event.preventDefault();
      order = moved.order;
      focusIndex = moved.focus;
      if (mode() === 'live') recompute();
      render();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (preview === null) recompute();
      save();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      focusIndex = index;
      reset();
    }
  });
  item.addEventListener('focus', () => {
    focusIndex = order.indexOf(id);
  });
}

void events.on(DRAG_EVENTS.data, (payload: unknown) => {
  const next = readData(payload);
  if (next === null) return;
  data = next;
  saving = false;
  dragging = null;
  order = next.rows.map((row) => row.requestId);
  preview = null;
  render();
});
void events.emit(DRAG_EVENTS.ready, {});
