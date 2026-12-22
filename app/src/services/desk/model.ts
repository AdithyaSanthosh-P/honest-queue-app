/**
 * The desk in memory (plan T-204): its teams, reviewers, days off, holidays and requests, the order,
 * and the pure rules for changing it. Storage turns this into rows (`store.ts`); the resolvers turn
 * it into views (`view.ts`). Nothing here talks to Jira or storage.
 *
 * Edits follow the same rules, in the same words, as the stand-in services (`shared/fakes`), so the
 * screens built against those behave the same on a site. Every new ID is made before the change is
 * saved and kept with it, so replaying a revision always gives the same IDs (T-005, rule 3).
 */
import { addDays, isIsoDate, type IsoDate } from '../../../shared/dates';
import type { Clock, DeskEdit, PromiseSource, RequestState, StepView } from '../../../shared/desk';
import type { DeskInput, Policy, QueuedRequest, RequestId } from '../../../shared/scheduler';
import { rollForward } from '../../scheduler';

export interface ModelTeam {
  id: string;
  name: string;
}

export interface ModelReviewer {
  id: string;
  team: string;
  displayName: string;
  accountId: string | null;
}

export interface ModelAbsence {
  id: string;
  reviewer: string;
  from: IsoDate;
  to: IsoDate;
  note: string | null;
}

export interface ModelHoliday {
  id: string;
  date: IsoDate;
  name: string;
}

export interface ModelStep {
  team: string | null;
  daysTotal: number | null;
  daysRemaining: number | null;
  reviewer: string | null;
  owner: string | null;
  source: StepView['source'];
  citations: StepView['citations'];
}

export interface ModelRequest {
  id: RequestId;
  key: string;
  title: string;
  state: RequestState;
  promisedDate: IsoDate | null;
  promiseSource: PromiseSource | null;
  inputsConfirmed: boolean;
  steps: ModelStep[];
}

export interface DeskState {
  deskId: string;
  projectId: string;
  projectKey: string;
  queueJql: string;
  clock: Clock;
  policy: Policy;
  isSample: boolean;
  /** Account IDs of the desk's leads; empty means the space's administrators. */
  leads: string[];
  /** The day the stored step sizes are as of. */
  anchorDate: IsoDate;
  /** The highest revision this state includes. */
  revision: number;
  /** The queue, first to be served first: the IDs of the requests in state `open`. */
  order: RequestId[];
  teams: ModelTeam[];
  /** Within a team, this list's order is the desk's listed order. */
  reviewers: ModelReviewer[];
  absences: ModelAbsence[];
  holidays: ModelHoliday[];
  requests: ModelRequest[];
}

/**
 * A problem with an edit, in plain words for the lead. A problem caused by one request (second
 * final review, 5.1, validation errors) says so without naming it in `message`, which is safe for
 * anyone; `named` carries the words that name it and the request, for a caller who can open it.
 */
export class EditProblem extends Error {
  constructor(
    message: string,
    readonly named?: { requestId: RequestId; message: string },
  ) {
    super(message);
  }
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** How far ahead an absence is turned into days for the plan. */
const PLAN_DAYS = 365;

/** The prefix of the ID an edit creates, or `null` when it creates none. */
export function idPrefixFor(edit: DeskEdit): string | null {
  switch (edit.kind) {
    case 'add-team':
      return 'team';
    case 'add-reviewer':
      return 'rev';
    case 'add-absence':
      return 'abs';
    case 'add-holiday':
      return 'hol';
    default:
      return null;
  }
}

/**
 * Applies edits in order to a copy of `state`, using `createdIds[i]` for the thing edit `i` makes.
 * All or nothing: a problem throws `EditProblem` and the state passed in is unchanged.
 */
export function applyEdits(
  state: DeskState,
  edits: readonly DeskEdit[],
  createdIds: readonly (string | null)[],
  options: { replay?: boolean } = {},
): DeskState {
  const next = copy(state);
  edits.forEach((edit, index) => {
    const newId = createdIds[index] ?? null;
    if (!options.replay) {
      applyEdit(next, edit, newId);
      return;
    }
    // Replaying a saved revision must be safe to do twice (T-005): the read tables may already
    // hold part of it. Something it made that is already there is set to the saved value; an edit
    // that no longer fits (its target already removed) is skipped, never refused.
    if (newId !== null && alreadyMade(next, edit, newId)) return;
    try {
      applyEdit(next, edit, newId);
    } catch (thrown) {
      if (!(thrown instanceof EditProblem)) throw thrown;
    }
  });
  return next;
}

/** In a replay: whether the thing this edit makes is already there; if so, set it to the saved values. */
function alreadyMade(data: DeskState, edit: DeskEdit, id: string): boolean {
  switch (edit.kind) {
    case 'add-team': {
      const team = data.teams.find((candidate) => candidate.id === id);
      if (team) team.name = edit.name.trim();
      return team !== undefined;
    }
    case 'add-reviewer': {
      const reviewer = data.reviewers.find((candidate) => candidate.id === id);
      if (reviewer) Object.assign(reviewer, { team: edit.team, displayName: edit.displayName.trim(), accountId: edit.accountId });
      return reviewer !== undefined;
    }
    case 'add-absence': {
      const absence = data.absences.find((candidate) => candidate.id === id);
      if (absence) Object.assign(absence, { reviewer: edit.reviewer, from: edit.from, to: edit.to, note: edit.note ?? null });
      return absence !== undefined;
    }
    case 'add-holiday': {
      const holiday = data.holidays.find((candidate) => candidate.id === id);
      if (holiday) Object.assign(holiday, { date: edit.date, name: edit.name.trim() });
      return holiday !== undefined;
    }
    default:
      return false;
  }
}

/** One edit, on `data` in place. */
function applyEdit(data: DeskState, edit: DeskEdit, newId: string | null): void {
  const problem = (message: string): never => {
    throw new EditProblem(message);
  };
  /** A problem because of `about`: named only for a caller who can open it (see `EditProblem`). */
  const problemWith = (about: ModelRequest, named: string, unnamed: string): never => {
    throw new EditProblem(unnamed, { requestId: about.id, message: named });
  };
  const need = <T>(value: T | undefined, what: string): T => (value === undefined ? problem(`${what} isn't on this desk.`) : value);
  const request = (id: RequestId) => need(data.requests.find((candidate) => candidate.id === id), 'That request');
  const reviewer = (id: string) => need(data.reviewers.find((candidate) => candidate.id === id), 'That reviewer');
  const team = (id: string) => need(data.teams.find((candidate) => candidate.id === id), 'That team');
  const absence = (id: string) => need(data.absences.find((candidate) => candidate.id === id), 'That day off');
  const id = (): string => newId ?? problem('Something went wrong making that. Try again.');
  const day = (value: unknown, what: string) => {
    if (!isIsoDate(value)) problem(`${what} must be a real date, written like 2027-01-08.`);
  };
  const range = (from: IsoDate, to: IsoDate) => {
    day(from, 'The first day out');
    day(to, 'The last day out');
    if (to < from) problem('The last day out is before the first.');
  };
  const name = (value: unknown, what: string) => {
    if (typeof value !== 'string' || value.trim() === '') problem(`${what} can't be empty.`);
  };
  const allSteps = () => data.requests.flatMap((candidate) => candidate.steps.map((step) => ({ request: candidate, step })));
  switch (edit.kind) {
    case 'add-team':
      name(edit.name, 'A team name');
      data.teams.push({ id: id(), name: edit.name.trim() });
      return;
    case 'rename-team':
      name(edit.name, 'A team name');
      team(edit.team).name = edit.name.trim();
      return;
    case 'remove-team': {
      team(edit.team);
      if (data.reviewers.some((candidate) => candidate.team === edit.team)) problem('Move or remove the reviewers in this team first.');
      const user = allSteps().find(({ step }) => step.team === edit.team);
      if (user) problemWith(user.request, `${user.request.key} still has a step for this team. Change its steps first.`, "A request you can't open in Jira still has a step for this team, so it can't be removed.");
      data.teams = data.teams.filter((candidate) => candidate.id !== edit.team);
      return;
    }
    case 'add-reviewer':
      team(edit.team);
      name(edit.displayName, 'A reviewer name');
      data.reviewers.push({ id: id(), team: edit.team, displayName: edit.displayName.trim(), accountId: edit.accountId });
      return;
    case 'update-reviewer': {
      const target = reviewer(edit.reviewer);
      if (edit.team !== undefined && edit.team !== target.team) {
        team(edit.team);
        const named = allSteps().find(({ step }) => step.reviewer === target.id || step.owner === target.id);
        if (named) problemWith(named.request, `${named.request.key} has a step that only ${target.displayName} can do. Change it first.`, `A request you can't open in Jira has a step that only ${target.displayName} can do, so they can't move team.`);
        target.team = edit.team;
      }
      if (edit.displayName !== undefined) {
        name(edit.displayName, 'A reviewer name');
        target.displayName = edit.displayName.trim();
      }
      if (edit.accountId !== undefined) target.accountId = edit.accountId;
      return;
    }
    case 'remove-reviewer': {
      const target = reviewer(edit.reviewer);
      const named = allSteps().find(({ step }) => step.reviewer === target.id || step.owner === target.id);
      if (named) problemWith(named.request, `${named.request.key} has a step that only ${target.displayName} can do, or that they started. Change it first.`, `A request you can't open in Jira has a step that only ${target.displayName} can do, or that they started, so they can't be removed.`);
      data.reviewers = data.reviewers.filter((candidate) => candidate.id !== edit.reviewer);
      data.absences = data.absences.filter((candidate) => candidate.reviewer !== edit.reviewer);
      return;
    }
    case 'order-reviewers': {
      team(edit.team);
      const inTeam = data.reviewers.filter((candidate) => candidate.team === edit.team);
      if (
        inTeam.length !== edit.reviewers.length ||
        new Set(edit.reviewers).size !== edit.reviewers.length ||
        inTeam.some((candidate) => !edit.reviewers.includes(candidate.id))
      ) {
        problem('The new order must list every reviewer in the team once.');
      }
      const sorted = edit.reviewers.map((reviewerId) => reviewer(reviewerId));
      data.reviewers = [...data.reviewers.filter((candidate) => candidate.team !== edit.team), ...sorted];
      return;
    }
    case 'add-absence':
      reviewer(edit.reviewer);
      range(edit.from, edit.to);
      data.absences.push({ id: id(), reviewer: edit.reviewer, from: edit.from, to: edit.to, note: edit.note ?? null });
      return;
    case 'move-absence': {
      const target = absence(edit.absence);
      range(edit.from, edit.to);
      target.from = edit.from;
      target.to = edit.to;
      return;
    }
    case 'remove-absence':
      absence(edit.absence);
      data.absences = data.absences.filter((candidate) => candidate.id !== edit.absence);
      return;
    case 'add-holiday':
      day(edit.date, 'A holiday');
      name(edit.name, 'A holiday name');
      if (data.holidays.some((candidate) => candidate.date === edit.date)) problem('There is already a holiday on that day.');
      data.holidays.push({ id: id(), date: edit.date, name: edit.name.trim() });
      return;
    case 'remove-holiday':
      need(data.holidays.find((candidate) => candidate.id === edit.holiday), 'That holiday');
      data.holidays = data.holidays.filter((candidate) => candidate.id !== edit.holiday);
      return;
    case 'set-steps': {
      const target = request(edit.request);
      if (!Array.isArray(edit.steps)) problem('The steps must be a list.');
      edit.steps.forEach((step, index) => {
        const label = `Step ${index + 1}`;
        if (step.team !== null) team(step.team);
        if (step.days !== null && (!Number.isInteger(step.days) || step.days < 0)) problem(`${label}: days must be a whole number, 0 or more.`);
        if (step.reviewer !== null) {
          const who = reviewer(step.reviewer);
          if (step.team === null || who.team !== step.team) problem(`${label}: ${who.displayName} isn't on that step's team.`);
        }
      });
      target.inputsConfirmed = true;
      target.steps = edit.steps.map((step) => ({
        team: step.team,
        daysTotal: step.days,
        daysRemaining: step.days,
        reviewer: step.reviewer,
        owner: null,
        source: 'manual',
        citations: [],
      }));
      return;
    }
    case 'set-days-remaining': {
      const step = need(request(edit.request).steps[edit.step], 'That step');
      if (!Number.isInteger(edit.days) || edit.days < 0) problem('Days left must be a whole number, 0 or more.');
      step.daysRemaining = edit.days;
      if (edit.days === 0) step.owner = null;
      return;
    }
    case 'set-promised-date': {
      if (edit.promisedDate !== null) day(edit.promisedDate, 'A promised date');
      const target = request(edit.request);
      target.promisedDate = edit.promisedDate;
      target.promiseSource = edit.promisedDate ? 'manual' : null;
      return;
    }
    case 'set-leads':
      if (!Array.isArray(edit.accountIds) || edit.accountIds.some((accountId) => typeof accountId !== 'string' || accountId === '')) {
        problem('Pick each lead from the list.');
      }
      data.leads = [...new Set(edit.accountIds)];
      return;
    case 'set-queue-jql':
      name(edit.jql, 'The queue filter');
      data.queueJql = edit.jql.trim();
      return;
    case 'set-time-zone':
      if (!isTimeZone(edit.timeZone)) problem("That isn't a time zone this app knows. Pick one from the list, such as Europe/London.");
      data.clock = { ...data.clock, timeZone: edit.timeZone };
      return;
    default:
      problem("That change isn't one this desk knows.");
  }
}

// ---------------------------------------------------------------- the plan's input

const toQueued = (request: ModelRequest): QueuedRequest => ({
  id: request.id,
  promisedDate: request.promisedDate,
  steps: request.steps.map((step) => ({ team: step.team, days: step.daysRemaining, reviewer: step.reviewer, owner: step.owner })),
});

/**
 * What the scheduler needs, as of the desk's anchor day (roll it forward to the plan's day before
 * planning). `extra` requests go after the queue, for "what if this were placed at the bottom".
 */
export function toInput(state: DeskState, extra: readonly ModelRequest[] = []): DeskInput {
  const from = state.anchorDate;
  const last = addDays(from, PLAN_DAYS);
  return {
    today: from,
    policy: state.policy,
    teams: state.teams.map((team) => ({ id: team.id, name: team.name })),
    reviewers: state.reviewers.map((reviewer) => ({ id: reviewer.id, team: reviewer.team, name: reviewer.displayName })),
    absences: state.absences.flatMap((absence) => {
      // Every day of the absence the plan can reach: one that began long ago still covers today.
      const days: Array<{ reviewer: string; date: IsoDate }> = [];
      const first = absence.from > from ? absence.from : from;
      for (let date = first; date <= absence.to && date <= last; date = addDays(date, 1)) days.push({ reviewer: absence.reviewer, date });
      return days;
    }),
    holidays: state.holidays.map((holiday) => holiday.date),
    requests: [
      ...state.order.flatMap((id) => {
        const request = state.requests.find((candidate) => candidate.id === id);
        return request ? [toQueued(request)] : [];
      }),
      ...extra.map(toQueued),
    ],
  };
}

// ---------------------------------------------------------------- moving the plan to today

/**
 * The plan moved to a later day (final review, 4 #4; architecture "Progress model"): the work left on
 * each step and who holds it, as the roll-forward says it stands that morning, and the new anchor.
 * It is saved with the change it comes before, in the same revision, as plain values, so replaying
 * it twice (T-005 rule 1) gives the same desk.
 */
export interface PlanAdvance {
  anchorDate: IsoDate;
  /** Only the requests whose work moved: days left and owner for each of their steps. */
  steps: Array<{ request: RequestId; days: Array<number | null>; owners: Array<string | null> }>;
}

/** What moving the plan from its anchor to `day` changes, or `null` when `day` isn't after the anchor. */
export function advanceOf(state: DeskState, day: IsoDate): PlanAdvance | null {
  if (!isIsoDate(day) || day <= state.anchorDate) return null;
  const rolled = rollForward(toInput(state), day);
  const steps: PlanAdvance['steps'] = [];
  for (const queued of rolled.requests) {
    const request = state.requests.find((candidate) => candidate.id === queued.id);
    if (request === undefined) continue;
    const days = queued.steps.map((step) => step.days);
    const owners = queued.steps.map((step) => step.owner ?? null);
    if (request.steps.some((step, index) => step.daysRemaining !== days[index] || step.owner !== owners[index])) {
      steps.push({ request: request.id, days, owners });
    }
  }
  return { anchorDate: day, steps };
}

/** The desk with an advance applied: plain values set, so applying it again changes nothing. */
export function applyAdvance(state: DeskState, advance: PlanAdvance): DeskState {
  const next = copy(state);
  for (const moved of advance.steps) {
    const request = next.requests.find((candidate) => candidate.id === moved.request);
    request?.steps.forEach((step, index) => {
      if (index >= moved.days.length) return;
      step.daysRemaining = moved.days[index];
      step.owner = moved.owners[index] ?? null;
    });
  }
  // The anchor never goes back.
  if (advance.anchorDate > next.anchorDate) next.anchorDate = advance.anchorDate;
  return next;
}

/**
 * The desk as it stands on `day`, ready to be changed, and the advance to save with that change.
 * Every accept, reorder, placement and edit starts from here, so the change and the plan it is
 * measured on share one day.
 */
export function advancedTo(state: DeskState, day: IsoDate): { state: DeskState; advance: PlanAdvance | null } {
  const advance = advanceOf(state, day);
  return { state: advance === null ? state : applyAdvance(state, advance), advance };
}

/** The zone used when a desk names none. */
export const DEFAULT_TIME_ZONE = 'UTC';

/** Whether `name` is an IANA time zone the runtime knows (T-209). */
export function isTimeZone(name: unknown): name is string {
  if (typeof name !== 'string' || name === '' || name.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** The date it is in `timeZone` at the instant `nowIso` (T-209): a desk's day turns over at its own midnight. */
export function todayIn(timeZone: string | undefined, nowIso: string): IsoDate {
  const zone = isTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE;
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(nowIso));
  const part = (type: string) => parts.find((candidate) => candidate.type === type)?.value ?? '';
  return `${part('year')}-${part('month')}-${part('day')}` as IsoDate;
}

/** The desk with a real clock's "today" set to today in its zone; a frozen clock is left alone. */
export function withToday(state: DeskState, nowIso: string): DeskState {
  if (state.clock.mode === 'frozen') return state;
  return { ...state, clock: { ...state.clock, today: todayIn(state.clock.timeZone, nowIso) } };
}

/** The day the plan starts: the frozen day of a sample desk, else today. */
export function planDay(state: DeskState, today: IsoDate): IsoDate {
  return state.clock.mode === 'frozen' ? state.clock.today : today;
}
