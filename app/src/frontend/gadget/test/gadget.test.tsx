import React from 'react';
import { act } from 'react-test-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { Backend, ResolverName } from '../../../../shared';
import { createFakeBackend, SAMPLE } from '../../../../shared/fakes';
import { BackendProvider } from '../../shared';
import { elements, render, settle, words } from '../../shared/test/render';
import { GadgetEdit, GadgetView } from '../GadgetScreens';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));

/**
 * The promise dashboard as a Jira dashboard gadget (wave 2, D): a compact view of one desk, and an
 * edit view where the person picks which of their desks it shows.
 */

async function show(element: React.ReactElement, backend: Backend = createFakeBackend()) {
  const screen = await render(<BackendProvider backend={backend}>{element}</BackendProvider>);
  await settle();
  return screen.root;
}

describe('the gadget view', () => {
  it("shows the chosen desk's record, the trend and what is at risk, without the full tables", async () => {
    const root = await show(<GadgetView deskId={SAMPLE.deskId} />);
    const text = words(root);
    expect(text).toMatch(/\d+%/);
    expect(text).toContain('Sample history');
    expect(text).toContain('At risk now');
    expect(elements(root, 'LineChart')).toHaveLength(1);
    expect(elements(root, 'DynamicTable')).toHaveLength(0);
    expect(text).toContain('Open the desk for the reviewer load and every request at risk.');
  });

  it('with no desk picked yet, says how to pick one', async () => {
    const root = await show(<GadgetView deskId={null} />);
    expect(words(root)).toContain('Pick a desk: choose Edit on this gadget, then the desk to show.');
  });
});

describe('the gadget edit view', () => {
  it('offers the desks the person can see, the saved one picked, and saves the one chosen', async () => {
    const saved: unknown[] = [];
    const root = await show(<GadgetEdit current={null} onSave={async (config) => void saved.push(config)} />);
    const picker = elements(root, 'Select').find((node) => node.props.inputId === 'hq-gadget-desk');
    expect(picker).toBeDefined();
    expect(elements(root, 'Label').some((node) => node.props.labelFor === 'hq-gadget-desk')).toBe(true);
    expect((picker?.props.options as Array<{ label: string; value: string }>).map((option) => option.label)).toEqual([`${SAMPLE.projectKey} (sample desk)`]);
    await act(async () => (picker?.props.onChange as (option: unknown) => void)({ value: SAMPLE.deskId }));
    const save = elements(root, 'Button').find((node) => words(node) === 'Save');
    await act(async () => (save?.props.onClick as () => Promise<void>)());
    expect(saved).toEqual([{ deskId: SAMPLE.deskId }]);
  });

  it('Save stays off until a desk is picked; a saved desk starts picked', async () => {
    const root = await show(<GadgetEdit current={null} onSave={async () => undefined} />);
    expect(elements(root, 'Button').find((node) => words(node) === 'Save')?.props.isDisabled).toBe(true);
    const again = await show(<GadgetEdit current={SAMPLE.deskId} onSave={async () => undefined} />);
    const picker = elements(again, 'Select').find((node) => node.props.inputId === 'hq-gadget-desk');
    expect((picker?.props.value as { value: string } | null)?.value).toBe(SAMPLE.deskId);
    expect(elements(again, 'Button').find((node) => words(node) === 'Save')?.props.isDisabled).toBe(false);
  });

  it('someone who is an agent on no desk is told so', async () => {
    const none: Backend = {
      invoke: (async (name: ResolverName) => (name === 'listMyDesks' ? { ok: true, data: [] } : { ok: false, error: { code: 'FAILED', message: '' } })) as Backend['invoke'],
    };
    const root = await show(<GadgetEdit current={null} onSave={async () => undefined} />, none);
    expect(words(root)).toContain("You're not an agent of any service space with an Honest Queue desk.");
  });
});
