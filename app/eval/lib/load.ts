import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { IsoDate } from '../../shared/dates';
import type { Absence, DeskInput, Policy, QueuedRequest } from '../../shared/scheduler';
import { parseCsvRecords } from './csv';
import { parseSteps } from './notation';
import { toDesk, toRequest } from './tidy';

export const SET_NAMES = ['set-a', 'set-b', 'set-c'] as const;
export type SetName = (typeof SET_NAMES)[number];

/** Where one option puts the rush request, and any change it makes to the calendar. */
export interface EvalOption {
  /** A request id, or `FIRST` for the top of the queue. */
  before: string;
  /** Absences this option cancels (the reviewer works that day after all). */
  removeAbsences?: Absence[];
}

/** One row of an answer key. */
export interface KeyRow {
  option: string;
  requestId: string;
  finish: IsoDate;
  late: boolean;
  /** What the row was written to catch, where the key says. */
  trap: string;
}

export interface EvalSet {
  name: SetName;
  /** The desk with the rush request not accepted. */
  baseline: DeskInput;
  rush: QueuedRequest;
  /** Option label to placement, in the order the question lists them. */
  options: Record<string, EvalOption>;
  key: KeyRow[];
}

interface OptionsFile {
  today: IsoDate;
  lastDay?: IsoDate;
  policy: Partial<Policy>;
  rush: { request_id: string; deadline: IsoDate; steps: string };
  options: Record<string, EvalOption>;
}

function readFixture(set: SetName, file: string): string {
  return readFileSync(fileURLToPath(new URL(`../fixtures/${set}/${file}`, import.meta.url)), 'utf8');
}

export function loadSet(name: SetName): EvalSet {
  const csv = (file: string) => parseCsvRecords(readFixture(name, file));
  const options = JSON.parse(readFixture(name, 'options.json')) as OptionsFile;

  const baseline = toDesk({
    today: options.today,
    lastDay: options.lastDay,
    policy: options.policy,
    reviewers: csv('reviewers.csv').map((row) => ({ id: row.reviewer, team: row.team })),
    absences: csv('calendar.csv')
      .filter((row) => (row.available || 'no').toLowerCase() === 'no')
      .map((row) => ({ reviewer: row.reviewer, date: row.date })),
    holidays: csv('holidays.csv').map((row) => row.date),
    requests: csv('requests.csv')
      .sort((a, b) => Number(a.rank) - Number(b.rank))
      .map((row) => ({ id: row.request_id, deadline: row.deadline, steps: parseSteps(row.steps) })),
  });

  return {
    name,
    baseline,
    rush: toRequest({
      id: options.rush.request_id,
      deadline: options.rush.deadline,
      steps: parseSteps(options.rush.steps),
    }),
    options: options.options,
    key: csv('answer-key.csv').map((row) => ({
      option: row.option,
      requestId: row.request_id,
      finish: row.finish_date,
      late: row.late.toLowerCase() === 'yes',
      trap: row.trap ?? '',
    })),
  };
}
