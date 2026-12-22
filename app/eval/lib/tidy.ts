import type { IsoDate } from '../../shared/dates';
import type { Absence, DeskInput, Policy, QueuedRequest, Step } from '../../shared/scheduler';

/**
 * The short shape the fixtures and tests are written in, and its conversion to the
 * scheduler's full input. In a fixture a reviewer's id is their name, a team's id is its
 * name, every step is sized, and nothing has been started.
 */
export interface TidyStep {
  team: string;
  days: number;
  /** The one reviewer who must do it. */
  reviewer?: string;
}

export interface TidyRequest {
  id: string;
  /** The date promised to the requester. */
  deadline?: IsoDate;
  steps: TidyStep[];
}

export interface TidyDesk {
  today: IsoDate;
  lastDay?: IsoDate;
  policy?: Partial<Policy>;
  /** In the desk's listed order. */
  reviewers: { id: string; team: string }[];
  absences: Absence[];
  holidays: IsoDate[];
  /** In queue order. */
  requests: TidyRequest[];
}

export function toStep(step: TidyStep): Step {
  return { team: step.team, days: step.days, reviewer: step.reviewer ?? null, owner: null };
}

export function toRequest(request: TidyRequest): QueuedRequest {
  return { id: request.id, promisedDate: request.deadline ?? null, steps: request.steps.map(toStep) };
}

export function toDesk(desk: TidyDesk): DeskInput {
  const teamNames = [...new Set(desk.reviewers.map((reviewer) => reviewer.team))];
  const input: DeskInput = {
    today: desk.today,
    teams: teamNames.map((name) => ({ id: name, name })),
    reviewers: desk.reviewers.map((reviewer) => ({ id: reviewer.id, team: reviewer.team, name: reviewer.id })),
    absences: desk.absences.map(({ reviewer, date }) => ({ reviewer, date })),
    holidays: [...desk.holidays],
    requests: desk.requests.map(toRequest),
  };
  if (desk.lastDay !== undefined) input.lastDay = desk.lastDay;
  if (desk.policy !== undefined) input.policy = desk.policy;
  return input;
}
