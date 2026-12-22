import type { IsoDate } from '../../shared/dates';
import type { DeskInput } from '../../shared/scheduler';
import { insertRequest, schedule } from '../../src/scheduler';
import type { EvalOption, EvalSet, KeyRow } from './load';

/** One row of the scheduler's answer, in the shape of the answer key. */
export interface AnswerRow {
  option: string;
  requestId: string;
  finish: IsoDate;
  late: boolean;
}

export interface Mismatch {
  option: string;
  requestId: string;
  key: { finish: IsoDate; late: boolean } | null;
  answer: { finish: IsoDate; late: boolean } | null;
  trap: string;
}

export interface Score {
  set: string;
  /** Rows in the answer key. */
  rows: number;
  /** Rows where both the finish date and the late flag match. */
  exact: number;
  mismatches: Mismatch[];
  /** Per option: requests late with the rush accepted that were not late without it. */
  newlyLate: Record<string, { key: string[]; answer: string[]; same: boolean }>;
}

/** The desk as one option would leave it: the rush placed, and any cancelled absences removed. */
export function deskForOption(set: EvalSet, option: EvalOption): DeskInput {
  const cancelled = new Set((option.removeAbsences ?? []).map((a) => `${a.date}|${a.reviewer}`));
  return {
    ...set.baseline,
    absences: set.baseline.absences.filter((a) => !cancelled.has(`${a.date}|${a.reviewer}`)),
    requests: insertRequest(
      set.baseline.requests,
      set.rush,
      option.before === 'FIRST' ? { at: 'first' } : { before: option.before },
    ),
  };
}

/** Runs the baseline and every option of a set through the scheduler. */
export function answerSet(set: EvalSet): AnswerRow[] {
  const runs: [string, DeskInput][] = [
    ['baseline', set.baseline],
    ...Object.entries(set.options).map(([label, option]): [string, DeskInput] => [
      label,
      deskForOption(set, option),
    ]),
  ];
  return runs.flatMap(([option, desk]) =>
    schedule(desk).results.map((result) => ({
      option,
      requestId: result.id,
      finish: result.finish ?? '',
      late: result.late === true,
    })),
  );
}

function newlyLate(rows: readonly (AnswerRow | KeyRow)[], option: string, rushId: string): string[] {
  const lateBefore = new Set(rows.filter((r) => r.option === 'baseline' && r.late).map((r) => r.requestId));
  return rows
    .filter((r) => r.option === option && r.late && r.requestId !== rushId && !lateBefore.has(r.requestId))
    .map((r) => r.requestId)
    .sort();
}

/** Compares the scheduler's answer with the key, row by row. */
export function scoreSet(set: EvalSet, answer: readonly AnswerRow[] = answerSet(set)): Score {
  const id = (row: { option: string; requestId: string }) => `${row.option}|${row.requestId}`;
  const answered = new Map(answer.map((row) => [id(row), row]));
  const keyed = new Set(set.key.map(id));
  const mismatches: Mismatch[] = [];

  for (const row of set.key) {
    const got = answered.get(id(row));
    if (got === undefined || got.finish !== row.finish || got.late !== row.late) {
      mismatches.push({
        option: row.option,
        requestId: row.requestId,
        key: { finish: row.finish, late: row.late },
        answer: got === undefined ? null : { finish: got.finish, late: got.late },
        trap: row.trap,
      });
    }
  }
  const exact = set.key.length - mismatches.length;
  // A row the key doesn't have is a mistake too, though it can't lower `exact`.
  for (const row of answer) {
    if (!keyed.has(id(row))) {
      mismatches.push({
        option: row.option,
        requestId: row.requestId,
        key: null,
        answer: { finish: row.finish, late: row.late },
        trap: '',
      });
    }
  }

  const newly: Score['newlyLate'] = {};
  for (const option of Object.keys(set.options)) {
    const fromKey = newlyLate(set.key, option, set.rush.id);
    const fromAnswer = newlyLate(answer, option, set.rush.id);
    newly[option] = { key: fromKey, answer: fromAnswer, same: fromKey.join() === fromAnswer.join() };
  }

  return { set: set.name, rows: set.key.length, exact, mismatches, newlyLate: newly };
}
