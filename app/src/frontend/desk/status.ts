/**
 * The desk page's status line (design pass, wave 2): how many requests are in the queue, how many
 * are late, how many have no date, and how many wait for a place, as lozenges a judge can read at
 * a glance. No Forge imports.
 */
import type { DeskView } from '../../../shared';

export type LozengeAppearance = 'default' | 'success' | 'removed' | 'moved' | 'inprogress' | 'new';

export interface StatusBadge {
  text: string;
  appearance: LozengeAppearance;
}

export function deskStatus(view: Pick<DeskView, 'requests' | 'unplaced'>): StatusBadge[] {
  const queued = view.requests.length;
  const waiting = view.unplaced.length;
  const badges: StatusBadge[] = [];
  if (queued === 0) badges.push({ text: 'Nothing in the queue yet', appearance: 'default' });
  else {
    const late = view.requests.filter((row) => row.late === true).length;
    const noDate = view.requests.filter((row) => row.earliestFinish === null).length;
    badges.push({ text: `${queued} in the queue`, appearance: 'default' });
    badges.push(late === 0 ? { text: 'None late', appearance: 'success' } : { text: `${late} late`, appearance: 'removed' });
    if (noDate > 0) badges.push({ text: `${noDate} without a date`, appearance: 'moved' });
  }
  if (waiting > 0) badges.push({ text: `${waiting} waiting for a place`, appearance: 'moved' });
  return badges;
}
