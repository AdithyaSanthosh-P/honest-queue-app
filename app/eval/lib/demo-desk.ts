import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IsoDate } from '../../shared/dates';
import type { Absence, DeskInput, Policy, QueuedRequest } from '../../shared/scheduler';
import { toDesk, toRequest, type TidyRequest } from './tidy';

/** A request in the sample desk: what the scheduler needs, plus the words a person reads. */
export interface DemoRequest extends TidyRequest {
  summary: string;
  deadline: IsoDate;
  /** Why a step names one reviewer, where it does. */
  note?: string;
}

/** The sample desk as stored in `fixtures/demo-desk/desk.json`. */
export interface DemoDeskFile {
  /** The frozen "today": a Monday. */
  today: IsoDate;
  policy: Pick<Policy, 'stickyOwner' | 'reviewerOrder'>;
  reviewers: { id: string; team: string }[];
  absences: (Absence & { note: string })[];
  holidays: { date: IsoDate; name: string }[];
  /** In queue order. */
  requests: DemoRequest[];
  rush: DemoRequest;
  story: {
    /** The request the video follows. */
    request: string;
    /** The one calendar change that undoes the damage: same reviewer, same week, another day. */
    edit: { reviewer: string; from: IsoDate; to: IsoDate };
  };
}

export interface DemoDesk {
  file: DemoDeskFile;
  /** The desk before the rush request is accepted. */
  baseline: DeskInput;
  rush: QueuedRequest;
}

/** The sample desks: the legal and privacy review desk (the default, and the video's) and the IT change desk. */
export type DemoDeskName = 'demo-desk' | 'it-desk';

export function loadDemoDesk(name: DemoDeskName = 'demo-desk'): DemoDesk {
  const file = JSON.parse(
    readFileSync(fileURLToPath(new URL(`../fixtures/${name}/desk.json`, import.meta.url)), 'utf8'),
  ) as DemoDeskFile;
  return {
    file,
    baseline: toDesk({
      today: file.today,
      policy: file.policy,
      reviewers: file.reviewers,
      absences: file.absences,
      holidays: file.holidays.map((holiday) => holiday.date),
      requests: file.requests,
    }),
    rush: toRequest(file.rush),
  };
}

/** The same desk with one absence moved to another day. */
export function moveAbsence(desk: DeskInput, edit: { reviewer: string; from: IsoDate; to: IsoDate }): DeskInput {
  const index = desk.absences.findIndex((a) => a.reviewer === edit.reviewer && a.date === edit.from);
  if (index === -1) throw new Error(`${edit.reviewer} has no absence on ${edit.from}`);
  const absences = [...desk.absences];
  absences[index] = { reviewer: edit.reviewer, date: edit.to };
  return { ...desk, absences };
}
