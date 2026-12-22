/**
 * Team, calendar and settings (plan T-305) against the stand-in services. Verify: "moving one
 * absence changes dates on the desk view at once".
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import { addDays } from '../../../../shared/dates';
import type { DeskSettings, DeskView, IsoDate } from '../../../../shared';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider } from '../../shared';
import { actions, elements, render, settle, words } from '../../shared/test/render';
import { absenceWords, changeWords, dateChanges, inputValue, moveItem, rangeProblem } from '../edits';
import { SettingsScreen } from '../SettingsScreen';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));

// ---------------------------------------------------------------- the pure parts

describe('settings helpers', () => {
  it('moveItem swaps one place, and refuses to fall off either end', () => {
    expect(moveItem(['a', 'b', 'c'], 1, -1)).toEqual(['b', 'a', 'c']);
    expect(moveItem(['a', 'b', 'c'], 1, 1)).toEqual(['a', 'c', 'b']);
    expect(moveItem(['a', 'b', 'c'], 0, -1)).toBeNull();
    expect(moveItem(['a', 'b', 'c'], 2, 1)).toBeNull();
    expect(moveItem(['a'], 5, -1)).toBeNull();
  });

  it('days off read as one day or a range, and a backwards range is refused', () => {
    expect(absenceWords('2027-01-06', '2027-01-06')).toBe('Wed 6 Jan');
    expect(absenceWords('2027-01-04', '2027-01-08')).toBe('Mon 4 Jan to Fri 8 Jan');
    expect(rangeProblem('2027-01-08', '2027-01-04')).toBe('The last day out is before the first.');
    expect(rangeProblem('', '2027-01-04')).toBe('Pick the first and the last day out.');
    expect(rangeProblem('2027-01-04', '2027-01-04')).toBeNull();
  });

  it('dateChanges lists only requests whose earliest finish reads differently', async () => {
    const before = await deskOf(createFakeBackend());
    const after: DeskView = {
      ...before,
      requests: before.requests.map((row, index) => (index === 0 ? { ...row, earliestFinish: '2027-03-01', status: 'firm' } : row)),
    };
    const changes = dateChanges(before, after);
    expect(changes).toHaveLength(1);
    expect(changes[0].request).toBe(before.requests[0].requestId);
    expect(changeWords(changes[0])).toMatch(/^DESK-\d+ .+: was .+, now Mon 1 Mar\.$/);
    expect(dateChanges(before, before)).toEqual([]);
  });

  it('inputValue reads the text of a change event, and nothing else', () => {
    expect(inputValue({ target: { value: 'Legal' } })).toBe('Legal');
    expect(inputValue({ target: { value: 3 } })).toBe('');
    expect(inputValue({ target: {} })).toBe('');
  });
});

// ---------------------------------------------------------------- the screen

async function deskOf(fake: FakeBackend): Promise<DeskView> {
  const result = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

async function settingsOf(fake: FakeBackend): Promise<DeskSettings> {
  const result = await fake.invoke('getDeskSettings', { deskId: SAMPLE.deskId });
  if (!result.ok) throw new Error(result.error.message);
  return result.data;
}

async function open(fake: FakeBackend) {
  const screen = await render(
    <BackendProvider backend={fake}>
      <SettingsScreen deskId={SAMPLE.deskId} />
    </BackendProvider>,
  );
  await settle();
  return screen;
}

function button(root: ReactTestInstance, label: string): ReactTestInstance {
  const found = elements(root, 'Button').find((candidate) => words(candidate) === label);
  if (found === undefined) throw new Error(`No "${label}" button.`);
  return found;
}

async function click(root: ReactTestInstance, label: string): Promise<void> {
  await act(async () => {
    await (button(root, label).props.onClick as () => unknown)();
  });
  await settle();
}

/** The input element (Textfield, DatePicker or Select) a label points at. */
function field(root: ReactTestInstance, label: string): ReactTestInstance {
  const labels = elements(root, 'Label').filter((candidate) => words(candidate) === label);
  if (labels.length === 0) throw new Error(`No "${label}" label.`);
  const id = labels[0].props.labelFor;
  const found = root.findAll((node) => typeof node.type === 'string' && (node.props.id === id || node.props.inputId === id));
  if (found.length === 0) throw new Error(`Nothing is labelled "${label}".`);
  return found[0];
}

const wait = (ms: number) =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });

async function type(root: ReactTestInstance, label: string, value: string): Promise<void> {
  await act(async () => (field(root, label).props.onChange as (event: unknown) => void)({ target: { value } }));
}

async function pick(input: ReactTestInstance, value: unknown): Promise<void> {
  await act(async () => (input.props.onChange as (value: unknown) => void)(value));
}

describe('team, calendar and settings, for a desk lead', () => {
  it('shows the teams with reviewers in order, days off, holidays, leads and the search', async () => {
    const fake = createFakeBackend();
    const settings = await settingsOf(fake);
    const screen = await open(fake);
    const seen = words(screen.root);
    expect(seen).toContain(`${settings.desk.projectName}: team, calendar and settings`);
    for (const team of settings.teams) {
      expect(seen).toContain(team.name);
      team.reviewers.forEach((reviewer, index) => expect(seen).toContain(`${index + 1}. ${reviewer.displayName}`));
    }
    expect(settings.absences.length).toBeGreaterThan(0);
    for (const absence of settings.absences) expect(seen).toContain(absenceWords(absence.from, absence.to));
    for (const holiday of settings.holidays) expect(seen).toContain(holiday.name);
    expect(field(screen.root, 'Search').props.defaultValue).toBe(settings.desk.queueJql);
    expect(seen).not.toContain('Only a desk lead can change these.');
  });

  it('moving a reviewer down saves the new order and says so', async () => {
    const fake = createFakeBackend();
    const settings = await settingsOf(fake);
    const team = settings.teams.find((candidate) => candidate.reviewers.length >= 2);
    if (team === undefined) throw new Error('The sample desk has no team with two reviewers.');
    const [first, second] = team.reviewers;
    const before = fake.control.revision();
    const screen = await open(fake);
    await click(screen.root, `Move ${first.displayName} down`);
    expect(fake.control.revision()).toBe(before + 1);
    const saved = (await settingsOf(fake)).teams.find((candidate) => candidate.id === team.id);
    expect(saved?.reviewers.slice(0, 2).map((reviewer) => reviewer.id)).toEqual([second.id, first.id]);
    expect(words(screen.root)).toContain(`Saved: ${first.displayName} moved down in ${team.name}`);
    expect(words(screen.root)).toContain(`1. ${second.displayName}`);
    expect(button(screen.root, `Move ${second.displayName} up`).props.isDisabled).toBe(true);
  });

  it('adds a team and a reviewer, and clears the field afterwards', async () => {
    const fake = createFakeBackend();
    const screen = await open(fake);
    await type(screen.root, 'New team', 'Tax');
    await click(screen.root, 'Add team');
    expect((await settingsOf(fake)).teams.map((team) => team.name)).toContain('Tax');
    expect(field(screen.root, 'New team').props.defaultValue).toBe('');
    await type(screen.root, 'New reviewer in Tax', 'Ravi');
    await click(screen.root, 'Add to Tax');
    const tax = (await settingsOf(fake)).teams.find((team) => team.name === 'Tax');
    expect(tax?.reviewers.map((reviewer) => reviewer.displayName)).toEqual(['Ravi']);
    expect(words(screen.root)).toContain('1. Ravi');
  });

  it('an edit the server refuses shows its plain words, and nothing is saved', async () => {
    const fake = createFakeBackend();
    const settings = await settingsOf(fake);
    const team = settings.teams.find((candidate) => candidate.reviewers.length > 0);
    if (team === undefined) throw new Error('The sample desk has no team with reviewers.');
    const before = fake.control.revision();
    const screen = await open(fake);
    await click(screen.root, `Remove the team ${team.name}`);
    await click(screen.root, 'Yes, remove');
    expect(fake.control.revision()).toBe(before);
    expect(words(screen.root)).toContain('Not saved');
    expect(words(screen.root)).toContain('Move or remove the reviewers in this team first.');
  });

  it('moving one day off changes dates on the desk at once, and the screen names them (T-305 Verify)', async () => {
    const move = await findAbsenceMoveThatChangesADate();
    const fake = createFakeBackend();
    const deskBefore = await deskOf(fake);
    const screen = await open(fake);
    // Several days off: the labels repeat, so find this absence's own pickers by their IDs.
    const from = screen.root.findAll((node) => node.props.id === `hq-absence-${move.absence}-from`)[0];
    const to = screen.root.findAll((node) => node.props.id === `hq-absence-${move.absence}-to`)[0];
    await pick(from, move.from);
    await pick(to, move.to);
    await click(screen.root, `Save ${move.name}'s new dates`);

    const deskAfter = await deskOf(fake);
    const expected = dateChanges(deskBefore, deskAfter);
    expect(expected.length).toBeGreaterThan(0);
    const seen = words(screen.root);
    expect(seen).toContain(`Saved: ${move.name}'s day off moved to ${absenceWords(move.from, move.to)}`);
    for (const change of expected) expect(seen).toContain(changeWords(change));
  });

  it('a backwards range can\'t be saved, and says why', async () => {
    const fake = createFakeBackend();
    const absence = (await settingsOf(fake)).absences[0];
    const screen = await open(fake);
    const from = screen.root.findAll((node) => node.props.id === `hq-absence-${absence.id}-from`)[0];
    await pick(from, addDays(absence.to, 3));
    expect(words(screen.root)).toContain('The last day out is before the first.');
    const save = elements(screen.root, 'Button').find((candidate) => words(candidate).endsWith("'s new dates") && candidate.props.isDisabled === true);
    expect(save).toBeDefined();
  });

  it('adds and removes a day off', async () => {
    const fake = createFakeBackend();
    const settings = await settingsOf(fake);
    const reviewer = settings.teams.flatMap((team) => team.reviewers)[0];
    const count = settings.absences.length;
    const screen = await open(fake);
    expect(button(screen.root, 'Add day off').props.isDisabled).toBe(true);
    await pick(field(screen.root, 'Who'), { label: reviewer.displayName, value: reviewer.id });
    await pick(screen.root.findAll((node) => node.props.id === 'hq-new-absence-from')[0], '2027-02-10');
    // The last day follows the first until it is set.
    expect(screen.root.findAll((node) => node.props.id === 'hq-new-absence-to')[0].props.value).toBe('2027-02-10');
    await type(screen.root, 'Note (optional)', 'Training');
    await click(screen.root, 'Add day off');
    const afterAdd = (await settingsOf(fake)).absences;
    expect(afterAdd).toHaveLength(count + 1);
    const added = afterAdd.find((absence) => absence.from === '2027-02-10');
    expect(added).toMatchObject({ reviewer: reviewer.id, to: '2027-02-10', note: 'Training' });
    expect(words(screen.root)).toContain(`${reviewer.displayName}: Wed 10 Feb (Training)`);
    await click(screen.root, `Remove ${reviewer.displayName}'s day off`);
    expect((await settingsOf(fake)).absences).toHaveLength(count);
  });

  it('adds a holiday, refuses a second one on the same day, and removes one', async () => {
    const fake = createFakeBackend();
    const screen = await open(fake);
    await pick(screen.root.findAll((node) => node.props.id === 'hq-new-holiday-date')[0], '2027-03-08');
    await type(screen.root, 'Name', 'Holi');
    await click(screen.root, 'Add holiday');
    expect((await settingsOf(fake)).holidays.map((holiday) => holiday.date)).toContain('2027-03-08');
    expect(words(screen.root)).toContain('Mon 8 Mar 2027: Holi');

    await pick(screen.root.findAll((node) => node.props.id === 'hq-new-holiday-date')[0], '2027-03-08');
    await type(screen.root, 'Name', 'Again');
    await click(screen.root, 'Add holiday');
    expect(words(screen.root)).toContain('There is already a holiday on that day.');

    await click(screen.root, 'Remove Holi');
    expect((await settingsOf(fake)).holidays.map((holiday) => holiday.date)).not.toContain('2027-03-08');
  });

  it('finds a person, makes them a lead under their name, then removes them', async () => {
    const fake = createFakeBackend();
    const original = (await settingsOf(fake)).leads.map((lead) => lead.accountId);
    const screen = await open(fake);
    const select = () => field(screen.root, 'Add a lead');
    await act(async () => (select().props.onInputChange as (query: string) => void)('a'));
    await wait(400);
    const options = select().props.options as Array<{ label: string; value: string }>;
    expect(options.length).toBeGreaterThan(0);
    // People who already lead are not offered again.
    for (const option of options) expect(original).not.toContain(option.value);
    const person = options[0];
    await pick(select(), person);
    await settle();
    expect((await settingsOf(fake)).leads.map((lead) => lead.accountId)).toEqual([...original, person.value]);
    expect(words(screen.root)).toContain(`Saved: ${person.label} is now a lead`);
    // Shown under the name found in the search, not the account ID the stand-in stores.
    expect(words(screen.root)).toContain(`Remove ${person.label}`);
    await click(screen.root, `Remove ${person.label}`);
    expect((await settingsOf(fake)).leads.map((lead) => lead.accountId)).toEqual(original);
  });

  it('with nobody named, it says the space\'s administrators lead', async () => {
    const fake = createFakeBackend();
    await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [{ kind: 'set-leads', accountIds: [] }] });
    const screen = await open(fake);
    expect(words(screen.root)).toContain("Nobody is named, so the space's administrators lead this desk.");
  });

  it('saves a new search for which requests belong to the desk', async () => {
    const fake = createFakeBackend();
    const screen = await open(fake);
    expect(button(screen.root, 'Save search').props.isDisabled).toBe(true);
    await type(screen.root, 'Search', 'project = DESK AND labels = legal');
    await click(screen.root, 'Save search');
    expect((await settingsOf(fake)).desk.queueJql).toBe('project = DESK AND labels = legal');
  });

  it('if someone changed the desk meanwhile, nothing is saved and it offers the latest', async () => {
    const fake = createFakeBackend();
    const screen = await open(fake);
    fake.control.otherLeadReorders();
    const theirs = fake.control.revision();
    await type(screen.root, 'New team', 'Tax');
    await click(screen.root, 'Add team');
    expect(fake.control.revision()).toBe(theirs);
    expect(words(screen.root)).toContain('Someone changed this desk while you were looking');
    await act(async () => actions(screen.root).find((action) => action.label === 'Show the latest')?.click());
    await settle();
    expect(words(screen.root)).not.toContain('Someone changed this desk');
    await type(screen.root, 'New team', 'Tax');
    await click(screen.root, 'Add team');
    expect((await settingsOf(fake)).teams.map((team) => team.name)).toContain('Tax');
  });
});

describe('team, calendar and settings, for an agent who is not a lead', () => {
  it('reads everything but has nothing to change', async () => {
    const fake = createFakeBackend({ role: 'agent' });
    const screen = await open(fake);
    expect(words(screen.root)).toContain('Only a desk lead can change these.');
    expect(elements(screen.root, 'Button')).toHaveLength(0);
    expect(elements(screen.root, 'Textfield')).toHaveLength(0);
    expect(elements(screen.root, 'DatePicker')).toHaveLength(0);
    expect(words(screen.root)).toContain((await settingsOf(fake)).desk.queueJql);
  });
});

describe('team, calendar and settings, states per architecture §9', () => {
  it('a desk that does not exist says the space has no desk', async () => {
    const screen = await render(
      <BackendProvider backend={createFakeBackend({ noDesk: true })}>
        <SettingsScreen deskId={SAMPLE.deskId} />
      </BackendProvider>,
    );
    await settle();
    expect(words(screen.root)).toContain("doesn't have a desk yet");
  });

  it('a failure offers "Try again", which works', async () => {
    const fake = createFakeBackend();
    fake.control.failNext('getDeskSettings', 'FAILED');
    const screen = await open(fake);
    expect(words(screen.root)).toContain('Something went wrong');
    await act(async () => actions(screen.root)[0].click());
    await settle();
    expect(words(screen.root)).toContain('Teams and reviewers');
  });
});

/** A move of one day off, tried on twin desks, that changes at least one request's earliest finish. */
async function findAbsenceMoveThatChangesADate(): Promise<{ absence: string; name: string; from: IsoDate; to: IsoDate }> {
  const sample = await settingsOf(createFakeBackend());
  const nameOf = (id: string) => sample.teams.flatMap((team) => team.reviewers).find((reviewer) => reviewer.id === id)?.displayName ?? '';
  const today = sample.desk.clock.today;
  for (const absence of sample.absences) {
    for (let offset = 0; offset <= 14; offset += 1) {
      const from = addDays(today, offset);
      if (from === absence.from) continue;
      const twin = createFakeBackend();
      const before = await deskOf(twin);
      const edited = await twin.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [{ kind: 'move-absence', absence: absence.id, from, to: from }] });
      if (!edited.ok) continue;
      if (dateChanges(before, await deskOf(twin)).length > 0) return { absence: absence.id, name: nameOf(absence.reviewer), from, to: from };
    }
  }
  throw new Error('No single day-off move changes a date on the sample desk.');
}

// ---------------------------------------------------------------- coord's review of T-305 (each failed before its fix)

describe('settings review fixes', () => {
  it('4. the before/after list names only what this save moved, not what moved meanwhile', async () => {
    const fake = createFakeBackend();
    const screen = await open(fake);
    const before = await deskOf(fake);
    fake.control.moveClock(1); // a day passes: dates move, but not because of this lead's save
    expect(dateChanges(before, await deskOf(fake)).length).toBeGreaterThan(0);
    await type(screen.root, 'New team', 'Tax');
    await click(screen.root, 'Add team');
    expect(words(screen.root)).toContain('Saved: Added the team Tax');
    expect(words(screen.root)).toContain("No request's earliest finish changed.");
  });

  it('5. the next save uses the revision the last one returned, even when reading back failed', async () => {
    const fake = createFakeBackend();
    let failReads = false;
    const flaky = {
      invoke: (name: string, payload: unknown) =>
        failReads && name === 'getDeskSettings'
          ? Promise.resolve({ ok: false, error: { code: 'FAILED', message: 'Could not read.' } })
          : (fake.invoke as (name: string, payload: unknown) => Promise<unknown>)(name, payload),
    } as unknown as FakeBackend;
    const screen = await open(flaky);
    failReads = true;
    await type(screen.root, 'New team', 'Tax');
    await click(screen.root, 'Add team');
    // The whole screen does not turn into an error: it says the save worked and the view may be behind.
    expect(words(screen.root)).toContain('Saved: Added the team Tax');
    expect(words(screen.root)).toContain("couldn't read the settings back");
    await type(screen.root, 'New team', 'Audit');
    await click(screen.root, 'Add team');
    expect(words(screen.root)).not.toContain('Someone changed this desk');
    expect((await settingsOf(fake)).teams.map((team) => team.name)).toEqual(expect.arrayContaining(['Tax', 'Audit']));
  });

  it('6. a fast double click saves once', async () => {
    const fake = createFakeBackend();
    const screen = await open(fake);
    const calls = vi.spyOn(fake, 'invoke');
    await type(screen.root, 'New team', 'Tax');
    const add = button(screen.root, 'Add team');
    await act(async () => {
      void (add.props.onClick as () => unknown)();
      void (add.props.onClick as () => unknown)();
    });
    await settle();
    expect(calls.mock.calls.filter(([name]) => name === 'editDesk')).toHaveLength(1);
    expect(words(screen.root)).not.toContain('Not saved');
  });

  it('removing a team asks first', async () => {
    const fake = createFakeBackend();
    await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [{ kind: 'add-team', name: 'Tax' }] });
    const before = fake.control.revision();
    const screen = await open(fake);
    await click(screen.root, 'Remove the team Tax');
    expect(fake.control.revision()).toBe(before);
    expect(words(screen.root)).toContain('Remove the team Tax?');
    await click(screen.root, 'Keep it');
    expect(words(screen.root)).not.toContain('Remove the team Tax?');
    await click(screen.root, 'Remove the team Tax');
    await click(screen.root, 'Yes, remove');
    expect((await settingsOf(fake)).teams.map((team) => team.name)).not.toContain('Tax');
  });

  it("removing the last named lead asks first, since the space's administrators then lead", async () => {
    const fake = createFakeBackend();
    await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [{ kind: 'set-leads', accountIds: ['acct-lead'] }] });
    const screen = await open(fake);
    // The stand-in lists this lead by account only, so the screen calls them "A desk lead".
    await click(screen.root, 'Remove A desk lead');
    expect(words(screen.root)).toContain("the space's administrators will lead this desk");
    expect((await settingsOf(fake)).leads).toHaveLength(1);
    await click(screen.root, 'Yes, remove');
    expect((await settingsOf(fake)).leads).toEqual([]);
  });

  it('a lead the server lists by account only shows as "A desk lead", never the raw ID', async () => {
    const fake = createFakeBackend();
    await fake.invoke('editDesk', { deskId: SAMPLE.deskId, edits: [{ kind: 'set-leads', accountIds: ['acct-unknown-1234'] }] });
    const screen = await open(fake);
    expect(words(screen.root)).toContain('A desk lead');
    expect(words(screen.root)).not.toContain('acct-unknown-1234');
  });

  it('searching people waits for a pause in typing, and says so when it fails', async () => {
    const fake = createFakeBackend();
    const screen = await open(fake);
    const calls = vi.spyOn(fake, 'invoke');
    const select = () => field(screen.root, 'Add a lead');
    await act(async () => (select().props.onInputChange as (query: string) => void)('a'));
    await act(async () => (select().props.onInputChange as (query: string) => void)('ad'));
    await wait(400);
    expect(calls.mock.calls.filter(([name]) => name === 'searchUsers')).toHaveLength(1);
    fake.control.failNext('searchUsers', 'FAILED');
    await act(async () => (select().props.onInputChange as (query: string) => void)('le'));
    await wait(400);
    expect(words(screen.root)).toContain("Couldn't search people right now.");
  });

  it('dateChanges compares dates, not wording', async () => {
    const before = await deskOf(createFakeBackend());
    const row = before.requests.find((candidate) => candidate.status === 'firm' && candidate.earliestFinish !== null);
    if (row === undefined) throw new Error('No firm row.');
    const after: DeskView = {
      ...before,
      requests: before.requests.map((candidate) => (candidate === row ? { ...candidate, status: 'uncertain' } : candidate)),
    };
    expect(dateChanges(before, after)).toEqual([]);
  });
});

describe('the desk time zone (T-209)', () => {
  it('shows the zone and saves a new one with set-time-zone', async () => {
    const fake = createFakeBackend();
    const screen = await open(fake);
    const select = field(screen.root, 'Time zone');
    expect(select.props.value).toMatchObject({ value: 'UTC' });
    await pick(select, { label: 'Asia/Kolkata', value: 'Asia/Kolkata' });
    await settle();
    const after = await fake.invoke('getDeskSettings', { deskId: SAMPLE.deskId });
    expect(after.ok && after.data.timeZone).toBe('Asia/Kolkata');
    expect(field(screen.root, 'Time zone').props.value).toMatchObject({ value: 'Asia/Kolkata' });
  });
});
