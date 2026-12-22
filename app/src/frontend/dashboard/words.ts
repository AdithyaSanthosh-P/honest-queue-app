/**
 * Plain words for the promise dashboard (wave 2, D). No Forge imports, so the tests read them directly.
 */
import { formatDay, RISK_LABELS, type AtRiskRequest, type LoadLevel, type PromiseDashboard, type PromiseRecord, type RiskReason, type TrendWeek } from '../../../shared';

/** "71%", or "Not enough history yet". */
export function recordHeadline(record: PromiseRecord): string {
  return record.state === 'ready' ? `${record.percent}%` : 'Not enough history yet';
}

/** The sentence under the headline. */
export function recordLine(record: PromiseRecord): string {
  if (record.state === 'ready') {
    return `${record.kept} of ${record.kept + record.missed} requests resolved by their first promised date, since ${formatDay(record.since)}.`;
  }
  return `${record.resolved} of the ${record.needed} resolved requests needed so far. The record counts requests as they are resolved, against the date first promised.`;
}

const RISK_APPEARANCE: Record<RiskReason, 'removed' | 'moved' | 'default' | 'new'> = { late: 'removed', 'due-day': 'moved', 'no-date': 'default', 'no-place': 'new' };

export const riskLabel = (reason: RiskReason): string => RISK_LABELS[reason];
export const riskAppearance = (reason: RiskReason) => RISK_APPEARANCE[reason];

/** "2 late, 1 with no slack and 1 with no place yet." */
export function riskSummary(atRisk: readonly AtRiskRequest[]): string {
  if (atRisk.length === 0) return 'Every promised request is planned to finish by its date.';
  const count = (reason: RiskReason) => atRisk.filter((risk) => risk.reason === reason).length;
  const parts: string[] = [];
  if (count('late') > 0) parts.push(`${count('late')} late`);
  if (count('due-day') > 0) parts.push(`${count('due-day')} with no slack`);
  if (count('no-date') > 0) parts.push(`${count('no-date')} with no date yet`);
  if (count('no-place') > 0) parts.push(`${count('no-place')} with no place yet`);
  const joined = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
  return `${joined.charAt(0).toUpperCase()}${joined.slice(1)}.`;
}

const LOAD_APPEARANCE: Record<LoadLevel, 'success' | 'moved' | 'removed' | 'default'> = { light: 'success', busy: 'moved', full: 'removed', out: 'default' };
export const loadAppearance = (level: LoadLevel) => LOAD_APPEARANCE[level];

/** The chart's rows: one per week with something resolved. */
export function trendData(trend: readonly TrendWeek[]): Array<{ week: string; series: string; percent: number }> {
  return trend.filter((week) => week.percent !== null).map((week) => ({ week: week.label, series: 'Kept on first promise', percent: week.percent as number }));
}

/**
 * The weeks with nothing resolved, named, so the line's skipped weeks are visible (coord's review of
 * D, SHOULD 3); `null` when there are none, or when nothing at all was resolved.
 */
export function trendGapWords(trend: readonly TrendWeek[]): string | null {
  const empty = trend.filter((week) => week.resolved === 0).map((week) => week.label);
  if (empty.length === 0 || empty.length === trend.length) return null;
  if (empty.length === 1) return `No requests were resolved in the week of ${empty[0]}, so the line skips it.`;
  return `No requests were resolved in the weeks of ${empty.slice(0, -1).join(', ')} and ${empty[empty.length - 1]}, so the line skips them.`;
}

/** The reviewer with the most of their available days booked over the four weeks, in words; `null` when nobody has any (SHOULD 4). */
export function busiest(board: PromiseDashboard): { name: string; line: string } | null {
  let best: { name: string; booked: number; available: number } | null = null;
  for (const row of board.load.rows) {
    const booked = row.cells.reduce((sum, cell) => sum + cell.booked, 0);
    const available = row.cells.reduce((sum, cell) => sum + cell.available, 0);
    if (available === 0) continue;
    if (best === null || booked / available > best.booked / best.available) best = { name: board.names.reviewers[row.reviewer] ?? 'A reviewer', booked, available };
  }
  if (best === null || best.booked === 0) return null;
  return { name: best.name, line: `${best.booked} of ${best.available} working days booked over the next four weeks.` };
}
