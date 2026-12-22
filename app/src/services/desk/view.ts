/**
 * The desk as the screens see it (plan T-204): the desk view, the settings and the day grid, from the
 * desk in memory and its plan. The plan starts from the stored step sizes on the anchor day, rolled
 * forward to the plan's day (today, or a sample desk's frozen day).
 */
import { addDays, weekdayOf, type IsoDate } from '../../../shared/dates';
import {
  MAX_REQUESTS_PER_DESK,
  type DayColumn,
  type DayGrid,
  type DeskRequestRow,
  type DeskSettings,
  type DeskSummary,
  type DeskView,
  type GridCell,
  type NameDirectory,
  type UserOption,
  type Viewer,
} from '../../../shared/desk';
import type { Plan, RequestResult } from '../../../shared/scheduler';
import { rollForward, schedule } from '../../scheduler';
import { HIDDEN_REQUEST_TITLE, maskNames } from '../access';
import { advancedTo, planDay, toInput, type DeskState, type ModelRequest } from './model';

/** The desk's plan on the plan's day. */
export function planOf(state: DeskState, today: IsoDate): Plan {
  const day = planDay(state, today);
  const input = toInput(state);
  // Work before the plan's day happened as planned (the scheduler's roll-forward).
  return schedule(day > input.today ? rollForward(input, day) : input);
}

export function namesOf(state: DeskState): NameDirectory {
  return {
    teams: Object.fromEntries(state.teams.map((team) => [team.id, team.name])),
    reviewers: Object.fromEntries(state.reviewers.map((reviewer) => [reviewer.id, reviewer.displayName])),
    requests: Object.fromEntries(state.requests.map((request) => [request.id, { key: request.key, title: request.title }])),
  };
}

export interface DeskExtras {
  projectName: string;
  needsSync: boolean;
  lastSyncedAt: string | null;
}

export function summaryOf(state: DeskState, extras: DeskExtras): DeskSummary {
  return {
    deskId: state.deskId,
    projectId: state.projectId,
    projectKey: state.projectKey,
    projectName: extras.projectName,
    queueJql: state.queueJql,
    clock: state.clock,
    revision: state.revision,
    policy: state.policy,
    isSample: state.isSample,
    needsSync: extras.needsSync,
    lastSyncedAt: extras.lastSyncedAt,
  };
}

function rowOf(state: DeskState, request: ModelRequest, result: RequestResult | undefined, today: IsoDate, lastDecisionId: string | null, pending: boolean): DeskRequestRow {
  // A request without a place has no result in the plan: what it's missing is worked out on its own
  // (missing inputs don't depend on the day).
  const missing = result?.missing ?? schedule(toInput({ ...state, order: [] }, [request])).results[0]?.missing ?? [];
  void today;
  return {
    requestId: request.id,
    key: request.key,
    title: request.title,
    state: request.state,
    position: result?.position ?? null,
    promisedDate: request.promisedDate,
    promiseSource: request.promiseSource,
    earliestFinish: result?.finish ?? null,
    status: result?.status ?? 'none',
    late: result?.late ?? null,
    missing,
    uncertainBecause: result?.uncertainBecause ?? [],
    inputsConfirmed: request.inputsConfirmed,
    steps: request.steps.map((step, index) => ({ index, ...step })),
    hasPendingProposal: pending,
    lastDecisionId,
  };
}

export interface RowExtras {
  /** The latest decision that moved each request, if any. */
  lastDecision: Map<string, string>;
  /** Requests with a proposal waiting for the lead. */
  pendingProposals: Set<string>;
}

export function deskViewOf(state: DeskState, viewer: Viewer, plan: Plan, today: IsoDate, extras: DeskExtras, rows: RowExtras): DeskView {
  const results = new Map(plan.results.map((result) => [result.id, result]));
  // Steps as they stand on the plan's day (final review, 4 #4): the days left and who started each,
  // the same figures an edit typed today is measured against, not the ones saved on the anchor day.
  const onDay = advancedTo(state, planDay(state, today)).state;
  const all = onDay.requests.map((request) =>
    rowOf(onDay, request, results.get(request.id), today, rows.lastDecision.get(request.id) ?? null, rows.pendingProposals.has(request.id)),
  );
  const position = new Map(state.order.map((id, index) => [id, index]));
  return {
    desk: summaryOf(state, extras),
    viewer,
    requests: all.filter((row) => row.state === 'open').sort((a, b) => (position.get(a.requestId) ?? 0) - (position.get(b.requestId) ?? 0)),
    unplaced: all.filter((row) => row.state === 'unplaced'),
    names: namesOf(state),
    maxRequests: MAX_REQUESTS_PER_DESK,
  };
}

export function settingsOf(state: DeskState, viewer: Viewer, extras: DeskExtras, leads: UserOption[]): DeskSettings {
  return {
    desk: summaryOf(state, extras),
    viewer,
    teams: state.teams.map((team) => ({
      id: team.id,
      name: team.name,
      reviewers: state.reviewers
        .filter((reviewer) => reviewer.team === team.id)
        .map((reviewer) => ({ id: reviewer.id, team: reviewer.team, displayName: reviewer.displayName, accountId: reviewer.accountId })),
    })),
    absences: state.absences.map((absence) => ({ ...absence })),
    holidays: state.holidays.map((holiday) => ({ ...holiday })),
    timeZone: state.clock.timeZone ?? 'UTC',
    leads,
  };
}

/** Reviewers down the side, `days` working days across from `from` (the plan's day by default). */
export function dayGridOf(state: DeskState, plan: Plan, today: IsoDate, request: { from?: IsoDate; days?: number }): DayGrid {
  const wanted = Math.max(1, Math.min(60, Math.floor(request.days ?? 15)));
  const columns: DayColumn[] = [];
  for (let date = request.from ?? planDay(state, today), working = 0; working < wanted && columns.length < 120; date = addDays(date, 1)) {
    const holiday = state.holidays.find((candidate) => candidate.date === date);
    const isWorking = state.policy.workingWeekdays.includes(weekdayOf(date)) && !holiday;
    columns.push({ date, weekday: weekdayOf(date), working: isWorking, holidayName: holiday?.name ?? null });
    if (isWorking) working += 1;
  }
  const slots = new Map(plan.slots.map((slot) => [`${slot.reviewer}|${slot.date}`, slot]));
  const rows = state.teams.flatMap((team) =>
    state.reviewers
      .filter((reviewer) => reviewer.team === team.id)
      .map((reviewer) => ({
        reviewer: reviewer.id,
        team: team.id,
        cells: columns.map((column): GridCell => {
          if (!column.working) return { kind: 'closed' };
          const away = state.absences.find((absence) => absence.reviewer === reviewer.id && absence.from <= column.date && column.date <= absence.to);
          if (away) return { kind: 'away', note: away.note };
          const slot = slots.get(`${reviewer.id}|${column.date}`);
          return slot ? { kind: 'work', request: slot.request, step: slot.step } : { kind: 'free' };
        }),
      })),
  );
  return { deskRevision: state.revision, clock: state.clock, days: columns, rows, names: namesOf(state) };
}

/**
 * The desk view as one caller may see it (final review, section 4 #2): a request they can't open in
 * Jira keeps its place, dates and count, but loses its key, its title and anything quoted from it.
 *
 * A request they can open keeps its steps and the quotes from its own title and description, but
 * never a quote from a comment (second final review, 5.1 #3): Jira can show a comment to one group
 * only, and shared rows aren't checked comment by comment. The request's own panel checks them.
 */
export function maskRow(row: DeskRequestRow, visible: ReadonlySet<string>): DeskRequestRow {
  if (!visible.has(row.requestId)) return { ...row, key: '', title: HIDDEN_REQUEST_TITLE, steps: row.steps.map((step) => ({ ...step, citations: [] })) };
  return { ...row, steps: row.steps.map((step) => ({ ...step, citations: step.citations.filter((span) => span.source.kind !== 'comment') })) };
}

export function maskView(view: DeskView, visible: ReadonlySet<string>): DeskView {
  return {
    ...view,
    requests: view.requests.map((row) => maskRow(row, visible)),
    unplaced: view.unplaced.map((row) => maskRow(row, visible)),
    names: maskNames(view.names, visible),
  };
}

/** Every request the desk can name, for one visibility check. */
export function requestIdsOf(state: DeskState): string[] {
  return state.requests.map((request) => request.id);
}
