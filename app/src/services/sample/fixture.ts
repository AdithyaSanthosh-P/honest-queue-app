/**
 * The sample desk as the seed builds it (plan T-208), read from `eval/fixtures/demo-desk/desk.json`:
 * the same file the four story tests pin, so the site, the video and the tests can't drift apart.
 * Pure: no Jira, no storage.
 */
import demo from '../../../eval/fixtures/demo-desk/desk.json';
import itDesk from '../../../eval/fixtures/it-desk/desk.json';
import type { SamplePreset } from '../../../shared/resolvers';
import type { IsoDate } from '../../../shared/dates';
import type { DeskEdit } from '../../../shared/desk';
import type { StepDraft } from '../../../shared/intake';

export interface FixtureStep {
  team: string;
  days: number;
  reviewer?: string;
}

export interface FixtureRequest {
  id: string;
  summary: string;
  deadline: IsoDate;
  steps: FixtureStep[];
  note?: string;
}

export interface SampleFixture {
  today: IsoDate;
  reviewers: { id: string; team: string }[];
  absences: { reviewer: string; date: IsoDate; note: string }[];
  holidays: { date: IsoDate; name: string }[];
  requests: FixtureRequest[];
  rush: FixtureRequest;
}

/** The legal and privacy review desk: the default sample desk, and the one the video shows. */
export const FIXTURE: SampleFixture = demo as SampleFixture;

/** Every sample desk Get started offers, each pinned by its own story tests (demo-desk, it-desk). */
export const FIXTURES: Record<SamplePreset, SampleFixture> = { legal: FIXTURE, it: itDesk as SampleFixture };

/** Every Jira object the seed makes carries this label (`shared/offers.ts` `SAMPLE_LABEL`). */
export { SAMPLE_LABEL } from '../../../shared/offers';

/** Space keys the seed tries, in order: HQSA, HQSB, ... HQSZ. Letters only, Jira's default key rule. */
export const SPACE_KEYS: readonly string[] = Array.from({ length: 26 }, (_, i) => `HQS${String.fromCharCode(65 + i)}`);

/**
 * The space's name. Jira needs names to be unique, so each key after the first gets a number; the
 * key itself stays out of the name, because Get started shows "name (KEY)" (seen on the site).
 */
export function spaceName(key: string): string {
  const index = SPACE_KEYS.indexOf(key);
  return index <= 0 ? 'Honest Queue sample desk' : `Honest Queue sample desk ${index + 1}`;
}

/** The one template T-004 created a space from on the demo site (docs/spikes/T-004.md). */
export const SPACE_TEMPLATE = 'com.atlassian.servicedesk:simplified-legal-service-desk';

/** Team names in the order they first appear in the reviewer list. */
export function teamNames(fixture: SampleFixture = FIXTURE): string[] {
  return [...new Set(fixture.reviewers.map((reviewer) => reviewer.team))];
}

/** The `add-team` edits for teams the desk doesn't have yet. */
export function teamEdits(existing: readonly string[], fixture: SampleFixture = FIXTURE): DeskEdit[] {
  return teamNames(fixture)
    .filter((name) => !existing.includes(name))
    .map((name) => ({ kind: 'add-team', name }));
}

/** The `add-reviewer` edits for reviewers the desk doesn't have yet, in listed order. */
export function reviewerEdits(teamIds: ReadonlyMap<string, string>, existing: readonly string[], fixture: SampleFixture = FIXTURE): DeskEdit[] {
  return fixture.reviewers
    .filter((reviewer) => !existing.includes(reviewer.id))
    .map((reviewer) => {
      const team = teamIds.get(reviewer.team);
      if (team === undefined) throw new Error(`The sample desk has no team called ${reviewer.team}.`);
      // Named placeholders, not real people (desk.json README): no account ID.
      return { kind: 'add-reviewer', team, displayName: reviewer.id, accountId: null };
    });
}

/** The days off and the holiday the desk doesn't have yet. */
export function calendarEdits(
  reviewerIds: ReadonlyMap<string, string>,
  existing: { absences: readonly { reviewer: string; from: IsoDate }[]; holidays: readonly IsoDate[] },
  fixture: SampleFixture = FIXTURE,
): DeskEdit[] {
  const edits: DeskEdit[] = [];
  for (const absence of fixture.absences) {
    const reviewer = reviewerIds.get(absence.reviewer);
    if (reviewer === undefined) throw new Error(`The sample desk has no reviewer called ${absence.reviewer}.`);
    if (existing.absences.some((known) => known.reviewer === reviewer && known.from === absence.date)) continue;
    edits.push({ kind: 'add-absence', reviewer, from: absence.date, to: absence.date, note: absence.note });
  }
  for (const holiday of fixture.holidays) {
    if (!existing.holidays.includes(holiday.date)) edits.push({ kind: 'add-holiday', date: holiday.date, name: holiday.name });
  }
  return edits;
}

/** A request's steps as the desk stores them. */
export function stepDrafts(request: FixtureRequest, teamIds: ReadonlyMap<string, string>, reviewerIds: ReadonlyMap<string, string>): StepDraft[] {
  return request.steps.map((step) => {
    const team = teamIds.get(step.team);
    if (team === undefined) throw new Error(`The sample desk has no team called ${step.team}.`);
    const reviewer = step.reviewer === undefined ? null : reviewerIds.get(step.reviewer);
    if (reviewer === undefined) throw new Error(`The sample desk has no reviewer called ${step.reviewer}.`);
    return { team, days: step.days, reviewer };
  });
}

/** The description each sample request carries in Jira, so a person reading it knows what it is. */
export function descriptionOf(request: FixtureRequest): string {
  const steps = request.steps.map((step) => `${step.team} ${step.days} day${step.days === 1 ? '' : 's'}${step.reviewer ? ` (${step.reviewer} only)` : ''}`).join(', then ');
  return [`Sample request made by Honest Queue's "Create sample desk". Review: ${steps}.`, request.note ?? '', 'Safe to remove with "Remove sample data".']
    .filter((line) => line !== '')
    .join(' ');
}
