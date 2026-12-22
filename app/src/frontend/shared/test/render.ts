/**
 * Rendering UI Kit screens in a plain test. UI Kit components are named elements ("Text",
 * "SectionMessage"...), so the test renderer keeps them as they are and a test can read what a
 * person would see: the text inside them and the words in props like a title or header.
 */
import type { ReactElement } from 'react';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** Props that hold words a person reads. */
const WORD_PROPS = ['title', 'header', 'description', 'label', 'content'];

/**
 * Props through which UI Kit takes elements rather than as children. UI Kit does not reconcile
 * our own components inside them: on a site the whole page fails with "unknown component"
 * (found on the demo site, docs/spikes/T-006.md). Only UI Kit components may sit there.
 */
const ELEMENT_PROPS = ['emptyView', 'actions', 'primaryAction', 'secondaryAction', 'tertiaryAction', 'head', 'rows'];

/** Every element in a prop slot that is one of our components, as "DynamicTable.emptyView: EmptyMessage". */
export function propSlotProblems(root: ReactTestInstance): string[] {
  const problems: string[] = [];
  const walk = (value: unknown, where: string, depth: number): void => {
    if (depth > 12 || value === null || value === undefined || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, where, depth + 1));
      return;
    }
    const element = value as { type?: unknown; props?: Record<string, unknown>; $$typeof?: unknown };
    if (element.$$typeof !== undefined) {
      if (typeof element.type !== 'string') {
        const name = (element.type as { name?: string; displayName?: string } | undefined)?.displayName ?? (element.type as { name?: string } | undefined)?.name ?? 'a component';
        problems.push(`${where}: ${name}`);
        return;
      }
      for (const child of Object.values(element.props ?? {})) walk(child, where, depth + 1);
      return;
    }
    // Plain objects inside a slot, such as a table's head and rows.
    for (const child of Object.values(value as Record<string, unknown>)) walk(child, where, depth + 1);
  };
  for (const node of root.findAll((candidate) => typeof candidate.type === 'string')) {
    for (const prop of ELEMENT_PROPS) walk(node.props[prop], `${String(node.type)}.${prop}`, 0);
  }
  return problems;
}

/** UI Kit elements a keyboard can reach and press. Anything else with `onClick` is mouse-only. */
const KEYBOARD_PRESSABLE = new Set(['Button', 'LinkButton', 'Link', 'Pressable', 'Tab', 'Checkbox', 'Toggle', 'Radio']);
/** Fields, and the prop a `Label`'s `labelFor` must match so a screen reader names them. */
const LABELLED_BY: Record<string, string> = { Textfield: 'id', TextArea: 'id', Select: 'inputId', DatePicker: 'id' };

/**
 * What stops someone using the screen with a keyboard and a screen reader (T-804 follow-up): something
 * pressable that a keyboard can't reach, a field with no label tied to it (or two fields with one id),
 * and a button with no words. Checked after every update of every screen in the tests.
 */
/** ADS gives each heading size a level when `as` doesn't say (Heading reference): xxlarge is 1 ... xsmall is 6. */
const LEVEL_OF_SIZE: Record<string, number> = { xxlarge: 1, xlarge: 2, large: 3, medium: 4, small: 5, xsmall: 6 };

/** A heading's level: from `as` (h1 to h6), else from its size; `null` when neither says (not checked). */
function headingLevel(props: { as?: unknown; size?: unknown }): number | null {
  if (typeof props.as === 'string' && /^h[1-6]$/.test(props.as)) return Number(props.as.slice(1));
  if (typeof props.as === 'string') return null;
  return typeof props.size === 'string' ? (LEVEL_OF_SIZE[props.size] ?? null) : null;
}

/** Inside a live region: a `Box` with role `status` or `alert` above it. */
function announced(node: ReactTestInstance): boolean {
  for (let up = node.parent; up !== null; up = up.parent) {
    if (String(up.type) === 'Box' && (up.props.role === 'status' || up.props.role === 'alert')) return true;
  }
  return false;
}

export function keyboardProblems(root: ReactTestInstance): string[] {
  const problems: string[] = [];
  const hosts = root.findAll((node) => typeof node.type === 'string');
  const labels = new Set(hosts.filter((node) => String(node.type) === 'Label').map((node) => node.props.labelFor as unknown));
  const ids = new Map<unknown, number>();
  /** The level of the last heading met, in reading order. Going back up any number of levels is fine; going deeper skips none. */
  let lastHeading: number | null = null;
  for (const node of hosts) {
    const type = String(node.type);
    if (typeof node.props.onClick === 'function' && !KEYBOARD_PRESSABLE.has(type)) problems.push(`${type} can only be pressed with a mouse`);
    const by = LABELLED_BY[type];
    if (by !== undefined) {
      const id = node.props[by] as unknown;
      ids.set(id, (ids.get(id) ?? 0) + 1);
      const named = typeof node.props['aria-label'] === 'string' || typeof node.props.label === 'string';
      if (!named && (id === undefined || !labels.has(id))) problems.push(`${type} ${String(id)} has no label`);
    }
    if (type === 'Button' && words(node).trim() === '' && typeof node.props['aria-label'] !== 'string') problems.push('a Button has no words');
    // Wave 2 accessibility pass: status is never shown by colour alone, and bars, tables and charts are named.
    if (type === 'Lozenge' && words(node).trim() === '') problems.push('a Lozenge has no words: its status shows by colour alone');
    if (type === 'ProgressBar' && typeof node.props.ariaLabel !== 'string') problems.push('a ProgressBar has no ariaLabel');
    if (type === 'DynamicTable' && typeof node.props.label !== 'string' && typeof node.props.caption !== 'string') problems.push('a DynamicTable has no label or caption');
    if (type === 'LineChart' && typeof node.props.title !== 'string') problems.push('a LineChart has no title');
    if (type === 'SectionMessage' && (node.props.appearance === 'success' || node.props.appearance === 'error') && !announced(node)) {
      problems.push(`${node.props.appearance === 'error' ? 'an error' : 'a success'} message is not announced (put it in a status or alert region)`);
    }
    if (type === 'Heading') {
      const level = headingLevel(node.props as { as?: unknown; size?: unknown });
      if (level !== null) {
        if (lastHeading !== null && level > lastHeading + 1) problems.push(`the heading "${words(node).trim()}" skips from level ${lastHeading} to ${level}`);
        lastHeading = level;
      }
    }
  }
  for (const [id, count] of ids) if (count > 1) problems.push(`${count} fields share the id ${String(id)}`);
  return problems;
}

/** Renderers that are on screen, so `settle` can check each after every update. */
const mounted = new Set<ReactTestRenderer>();

function checkSlots(renderer: ReactTestRenderer): void {
  let root: ReactTestInstance;
  try {
    root = renderer.root;
  } catch {
    mounted.delete(renderer);
    return;
  }
  const problems = propSlotProblems(root);
  if (problems.length > 0) throw new Error(`Our own components in UI Kit prop slots break the page on a site: ${problems.join('; ')}`);
  const keyboard = keyboardProblems(root);
  if (keyboard.length > 0) throw new Error(`Not usable by keyboard and screen reader (T-804): ${[...new Set(keyboard)].join('; ')}`);
}

export async function render(element: ReactElement): Promise<ReactTestRenderer> {
  let renderer: ReactTestRenderer | undefined;
  await act(async () => {
    renderer = create(element);
  });
  const created = renderer as ReactTestRenderer;
  mounted.add(created);
  checkSlots(created);
  return created;
}

/** Lets pending promises (resolver calls) settle and the screen update, then checks the prop slots. */
export async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  for (const renderer of mounted) checkSlots(renderer);
}

/** The UI Kit elements of one kind, by name ("Text", "Button"...). */
export function elements(root: ReactTestInstance, type: string): ReactTestInstance[] {
  return root.findAll((node) => node.type === type);
}

/** Props through which UI Kit takes buttons and links rather than as children. */
const ACTION_PROPS = ['actions', 'primaryAction', 'secondaryAction', 'tertiaryAction'];

interface ElementLike {
  props?: { children?: unknown; onClick?: () => void };
}

/** The words inside an element passed as a prop (a table cell, an action), without rendering it. */
export function textOf(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textOf).join('');
  if (node !== null && typeof node === 'object') return textOf((node as ElementLike).props?.children);
  return '';
}

/**
 * The buttons and links passed in props (a section message's `actions`, an empty state's
 * `primaryAction`): they are not children, so `words` and `elements` don't see them.
 */
export function actions(root: ReactTestInstance): Array<{ label: string; click: () => void }> {
  const found: Array<{ label: string; click: () => void }> = [];
  for (const node of root.findAll((candidate) => typeof candidate.type === 'string')) {
    for (const prop of ACTION_PROPS) {
      const value = node.props[prop];
      for (const action of Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]) {
        const onClick = (action as ElementLike).props?.onClick;
        found.push({ label: textOf(action), click: () => onClick?.() });
      }
    }
  }
  return found;
}

/** Every word on screen, in order: text inside elements and the words in reading props. */
export function words(root: ReactTestInstance): string {
  const parts: string[] = [];
  const visit = (node: ReactTestInstance | string): void => {
    if (typeof node === 'string') {
      parts.push(node);
      return;
    }
    if (typeof node.type === 'string') {
      for (const prop of WORD_PROPS) if (typeof node.props[prop] === 'string') parts.push(node.props[prop] as string);
    }
    for (const child of node.children) visit(child);
  };
  visit(root);
  return parts.join(' ');
}
