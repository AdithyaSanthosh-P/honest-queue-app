/**
 * "Try a calendar change" in the request panel (Astra final review, section 6, A1 and B1), against
 * the stand-in services: the what-if edit is sent with the comparison, the simulated offers carry
 * a clear "Preview only" label and no way to accept, and "Use recorded calendar" brings the
 * real comparison back. The real dates on the legal sample are checked in
 * test/services/calendar-whatif.test.ts.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import type { Backend, ResolverName } from '../../../../shared';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider } from '../../shared';
import { elements, render, settle, words } from '../../shared/test/render';
import { RequestScreen } from '../RequestScreen';
import { dayOffWords, extraDayLabel, moveDayOff, moveDayOffLabel, moveTargets, stretchableSteps } from '../WhatIfSection';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: () => Promise.resolve({}) }, invoke: () => Promise.reject(new Error('no bridge')) }));

async function idOf(fake: FakeBackend, key: string): Promise<string> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  const row = [...desk.data.requests, ...desk.data.unplaced].find((candidate) => candidate.key === key);
  if (!row) throw new Error(`no request ${key}`);
  return row.requestId;
}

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

async function openRush(): Promise<{ root: ReactTestInstance; fake: FakeBackend; calls: Array<{ name: ResolverName; payload: unknown }> }> {
  const fake = createFakeBackend();
  const { backend, calls } = recording(fake);
  const screen = await render(
    <BackendProvider backend={backend}>
      <RequestScreen requestId={await idOf(fake, SAMPLE.rushKey)} />
    </BackendProvider>,
  );
  await settle();
  return { root: screen.root, fake, calls };
}

const buttons = (root: ReactTestInstance, label: string) => elements(root, 'Button').filter((candidate) => words(candidate) === label);

async function press(root: ReactTestInstance, label: string): Promise<void> {
  const [found] = buttons(root, label);
  expect(found, `button "${label}"`).toBeDefined();
  await act(async () => (found.props.onClick as () => void)());
  await settle();
  await settle();
}

async function pick(root: ReactTestInstance, inputId: string, label: string): Promise<void> {
  const select = elements(root, 'Select').find((node) => node.props.inputId === inputId);
  expect(select, `select ${inputId}`).toBeDefined();
  const option = (select!.props.options as Array<{ label: string; value: unknown }>).find((candidate) => candidate.label === label);
  expect(option, `option "${label}" in ${inputId}`).toBeDefined();
  await act(async () => (select!.props.onChange as (option: unknown) => void)(option));
  await settle();
}

/** The offer cards: each SectionMessage that names a placement. */
const offerCards = (root: ReactTestInstance) =>
  elements(root, 'SectionMessage').filter((node) => /^(At the top|At place|Fairest place|Not now|Just after)/.test(String(node.props.title)));

const banner = (root: ReactTestInstance) => elements(root, 'SectionMessage').find((node) => node.props.title === 'Preview only');

/** The side-by-side columns: the Boxes whose first line is the place ("Put first"). */
const columns = (root: ReactTestInstance) => elements(root, 'Box').filter((node) => /^Put \w+$/.test(words(elements(node, 'Text')[0])));

/** The live region a screen reader hears when a comparison lands. */
const announced = (root: ReactTestInstance) => {
  const region = elements(root, 'Box').find((node) => node.props.role === 'status');
  expect(region, 'live region').toBeDefined();
  return words(region!);
};

describe('Try a calendar change: words', () => {
  it("words a day off, where it can move, the move and one more day", () => {
    const wednesday = { id: 'abs-1', reviewer: 'rev-maya', from: '2027-01-06', to: '2027-01-06', note: 'Day off' };
    expect(dayOffWords(wednesday, 'Maya')).toBe('Maya, Wed 6 Jan (Day off)');
    expect(dayOffWords({ ...wednesday, to: '2027-01-07', note: null }, 'Maya')).toBe('Maya, Wed 6 Jan to Thu 7 Jan');
    // Weekdays only, holidays left out.
    expect(moveTargets('2027-01-07', ['2027-01-11'], 4)).toEqual(['2027-01-07', '2027-01-08', '2027-01-12', '2027-01-13']);
    expect(moveDayOff(wednesday, '2027-01-08')).toEqual({ kind: 'move-absence', absence: 'abs-1', from: '2027-01-08', to: '2027-01-08' });
    expect(moveDayOff({ ...wednesday, to: '2027-01-07' }, '2027-01-12')).toMatchObject({ from: '2027-01-12', to: '2027-01-13' });
    expect(moveDayOffLabel(wednesday, 'Maya', '2027-01-08')).toBe("Maya's day off moves from Wed 6 Jan to Fri 8 Jan");
    expect(extraDayLabel('Legal', 1)).toBe('Legal needs 2 days instead of 1 on this request');
    const step = { index: 0, team: 'team-legal', daysTotal: 1, daysRemaining: 1, reviewer: null, owner: null, source: 'manual' as const, citations: [] };
    expect(stretchableSteps([step, { ...step, index: 1, daysRemaining: 0 }, { ...step, index: 2, team: null }, { ...step, index: 3, daysRemaining: null }]).map((kept) => kept.index)).toEqual([0]);
  });
});

describe('Try a calendar change in the request panel', () => {
  it("moves Maya's day off to Friday as a preview only: the edit is sent, Accept is gone, and Use recorded calendar brings back the real comparison", async () => {
    const { root, fake, calls } = await openRush();
    // The area appears under a comparison, not before.
    expect(buttons(root, 'Try a calendar change')).toHaveLength(0);
    await press(root, 'Compare offers');
    expect(calls.find((call) => call.name === 'compareOffers')?.payload).toEqual({ requestId: expect.any(String) });
    const recordedTop = words(offerCards(root)[0]);
    expect(recordedTop).toContain('would finish Thu 7 Jan instead of Tue 5 Jan');
    expect(buttons(root, 'Choose this offer').length).toBeGreaterThan(0);
    expect(announced(root)).toMatch(/^\d+ offers compared\./);

    await press(root, 'Try a calendar change');
    await pick(root, 'hq-whatif-absence', 'Maya, Wed 6 Jan (Day off)');
    await pick(root, 'hq-whatif-target', 'Fri 8 Jan');
    await press(root, 'Preview this change');

    const sent = calls.filter((call) => call.name === 'compareOffers').at(-1)?.payload as { whatIf?: unknown };
    expect(sent.whatIf).toEqual([{ kind: 'move-absence', absence: 'abs-1', from: '2027-01-08', to: '2027-01-08' }]);
    const shown = banner(root);
    expect(shown).toBeDefined();
    expect(words(shown!)).toContain("These offers assume Maya's day off moves from Wed 6 Jan to Fri 8 Jan.");
    // The preview itself is stored, so it never says "nothing is saved" (Astra's second review, 8).
    expect(words(shown!)).toContain('Preview only Your calendar and estimates are unchanged. You cannot accept a preview.');
    expect(words(root)).not.toMatch(/nothing is saved/i);
    expect(words(root)).toContain('Offers in this preview');
    // A screen reader hears that this is a preview before the result, not just the result.
    expect(announced(root)).toMatch(/^Preview only\. Your calendar and estimates are unchanged\. You cannot accept a preview\. \d+ offers compared\./);
    // Globex, late at the top in the recorded comparison, stays in the side-by-side, with what it was (5.2).
    expect(words(columns(root)[0])).toContain('Globex - Data sharing agreement (DESK-102): Wed 6 Jan, on time (was Thu 7 Jan, late at this place)');
    // Globex is back to Wednesday at the top, and nothing can be chosen or accepted.
    expect(words(offerCards(root)[0])).toContain('Globex - Data sharing agreement');
    expect(words(offerCards(root)[0])).not.toContain('Thu 7 Jan instead of Tue 5 Jan');
    expect(buttons(root, 'Choose this offer')).toHaveLength(0);
    expect(buttons(root, 'Accept')).toHaveLength(0);
    // Nothing was saved.
    expect(fake.control.revision()).toBe(1);

    await press(root, 'Use recorded calendar');
    expect(calls.filter((call) => call.name === 'compareOffers').at(-1)?.payload).toEqual({ requestId: expect.any(String) });
    expect(banner(root)).toBeUndefined();
    expect(announced(root)).toMatch(/^\d+ offers compared\./);
    expect(words(offerCards(root)[0])).toBe(recordedTop);
    expect(buttons(root, 'Choose this offer').length).toBeGreaterThan(0);
    expect(calls.some((call) => call.name === 'acceptOffer')).toBe(false);
    expect(fake.control.revision()).toBe(1);
    const settings = await fake.invoke('getDeskSettings', { deskId: SAMPLE.deskId });
    if (!settings.ok) throw new Error(settings.error.message);
    expect(settings.data.absences.find((absence) => absence.id === 'abs-1')).toMatchObject({ from: '2027-01-06', to: '2027-01-06' });
  });

  it('"What if Legal needs one more day?" is a what-if on the rush\'s Legal step, never a forecast, and can\'t be accepted', async () => {
    const { root, fake, calls } = await openRush();
    await press(root, 'Compare offers');
    // A chosen offer is dropped when a simulation replaces the comparison.
    const [choose] = buttons(root, 'Choose this offer');
    await act(async () => (choose.props.onClick as () => void)());
    await settle();
    expect(buttons(root, 'Accept')).toHaveLength(1);

    await press(root, 'Try a calendar change');
    await press(root, 'What if Legal needs one more day?');
    const sent = calls.filter((call) => call.name === 'compareOffers').at(-1)?.payload as { requestId: string; whatIf?: Array<{ kind: string; request: string; days: number }> };
    expect(sent.whatIf).toEqual([{ kind: 'set-days-remaining', request: sent.requestId, step: 0, days: 2 }]);
    const shown = banner(root);
    expect(words(shown!)).toContain('These offers assume Legal needs 2 days instead of 1 on this request.');
    expect(words(shown!)).toContain('This is a what-if, not a forecast');
    expect(announced(root)).toMatch(/^Preview only\. Your calendar and estimates are unchanged\. You cannot accept a preview\. /);
    expect(words(root)).not.toMatch(/probab|likely|chance/i);
    expect(buttons(root, 'Accept')).toHaveLength(0);
    expect(buttons(root, 'Choose this offer')).toHaveLength(0);
    // "Compare again" keeps trying the same change, and still offers no accept.
    await press(root, 'Compare again');
    expect((calls.filter((call) => call.name === 'compareOffers').at(-1)?.payload as { whatIf?: unknown }).whatIf).toEqual(sent.whatIf);
    expect(banner(root)).toBeDefined();
    expect(fake.control.revision()).toBe(1);
  });

  it("the extra-day experiment starts clean: Friday is no longer shown as chosen for Maya's day off, and the banner says the recorded calendar is used (Astra's third review, 4.4)", async () => {
    const { root, calls } = await openRush();
    await press(root, 'Compare offers');
    await press(root, 'Try a calendar change');
    await pick(root, 'hq-whatif-absence', 'Maya, Wed 6 Jan (Day off)');
    await pick(root, 'hq-whatif-target', 'Fri 8 Jan');
    await press(root, 'Preview this change');
    await press(root, 'What if Legal needs one more day?');
    // Only the one estimate change was sent, and the form no longer suggests the Friday move is on.
    const sent = calls.filter((call) => call.name === 'compareOffers').at(-1)?.payload as { whatIf?: Array<{ kind: string }> };
    expect(sent.whatIf?.map((edit) => edit.kind)).toEqual(['set-days-remaining']);
    const absence = elements(root, 'Select').find((node) => node.props.inputId === 'hq-whatif-absence');
    expect(absence?.props.value).toBeNull();
    expect(elements(root, 'Select').some((node) => node.props.inputId === 'hq-whatif-target')).toBe(false);
    expect(words(banner(root)!)).toContain('This what-if uses the recorded calendar: only this estimate changes.');
  });
});

describe("the side-by-side's earlier result (Astra's third review, 4.3)", () => {
  it('names what the recorded comparison made late only when it was worked out on the same desk, day and Jira inputs as the preview', async () => {
    const { sideBySide } = await import('../words');
    const { groupSameOffers } = await import('../../../../shared');
    const fake = createFakeBackend();
    const rushId = await idOf(fake, SAMPLE.rushKey);
    const recorded = await fake.invoke('compareOffers', { requestId: rushId });
    const settings = await fake.invoke('getDeskSettings', { deskId: SAMPLE.deskId });
    if (!recorded.ok || !settings.ok) throw new Error('no comparison');
    const preview = await fake.invoke('compareOffers', { requestId: rushId, whatIf: [{ kind: 'move-absence', absence: 'abs-1', from: '2027-01-08', to: '2027-01-08' }] });
    if (!preview.ok) throw new Error(preview.error.message);
    const text = (earlier: typeof recorded.data) => sideBySide(preview.data, groupSameOffers(preview.data.offers), earlier).flatMap((column) => column.late.map((line) => line.text)).join(' ');
    expect(text(recorded.data)).toContain('(was Thu 7 Jan, late at this place)');
    // Another lead or Jira changed the desk in between: that older comparison is no longer a fair "before".
    expect(text({ ...recorded.data, deskRevision: recorded.data.deskRevision + 1 })).not.toContain('late at this place');
    expect(text({ ...recorded.data, jiraFingerprint: `${recorded.data.jiraFingerprint}-changed` })).not.toContain('late at this place');
    expect(text({ ...recorded.data, effectiveDate: '2027-01-05' })).not.toContain('late at this place');
  });
});
