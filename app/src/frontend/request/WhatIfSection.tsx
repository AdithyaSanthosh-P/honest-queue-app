/**
 * "Try a calendar change" under Compare offers (Astra final review, section 6, A1 and B1).
 *
 *  - Move one of a reviewer's recorded days off to another day, or ask "What if <team> needs one
 *    more day?" for one of the rush request's steps, and see the offers again with that change.
 *  - A preview made this way is a simulation only: the server refuses to accept it, the screen
 *    hides Accept while it is shown, and "Use recorded calendar" brings the real comparison back.
 *    The calendar itself changes only through the desk's settings.
 *  - The extra day is a what-if, never a forecast or a probability.
 */
import React, { useState } from 'react';
import { Button, Inline, Label, SectionMessage, Select, Stack, Text } from '@forge/react';
import { addDays, formatDay, toDayNumber, weekdayOf, type IsoDate } from '../../../shared/dates';
import type { AbsenceView, DeskSettings, StepView, WhatIfEdit } from '../../../shared/desk';
import type { RequestId } from '../../../shared';
import { useResolver } from '../shared';
import { PREVIEW_ONLY_DETAIL } from './words';

/** The change a simulation shows, in the lead's words. */
export interface Simulation {
  kind: 'calendar' | 'estimate';
  /** Finishes the sentence "These offers assume …". */
  label: string;
}

/** How many working days ahead a day off can be moved to. */
export const MOVE_DAYS_AHEAD = 15;

/** "Maya, Wed 6 Jan (Day off)"; a longer absence shows its first and last day. */
export function dayOffWords(absence: AbsenceView, reviewerName: string): string {
  const days = absence.from === absence.to ? formatDay(absence.from) : `${formatDay(absence.from)} to ${formatDay(absence.to)}`;
  return `${reviewerName}, ${days}${absence.note ? ` (${absence.note})` : ''}`;
}

/** The working days a day off can be moved to: weekdays that aren't holidays, from the plan's first day. */
export function moveTargets(start: IsoDate, holidays: readonly IsoDate[], count = MOVE_DAYS_AHEAD): IsoDate[] {
  const days: IsoDate[] = [];
  for (let day = start; days.length < count; day = addDays(day, 1)) {
    if (weekdayOf(day) <= 5 && !holidays.includes(day)) days.push(day);
  }
  return days;
}

/** Moves the whole absence so it starts on `from`, keeping its length. */
export function moveDayOff(absence: AbsenceView, from: IsoDate): Extract<WhatIfEdit, { kind: 'move-absence' }> {
  return { kind: 'move-absence', absence: absence.id, from, to: addDays(from, toDayNumber(absence.to) - toDayNumber(absence.from)) };
}

/** "Maya's day off moves from Wed 6 Jan to Fri 8 Jan". */
export function moveDayOffLabel(absence: AbsenceView, reviewerName: string, from: IsoDate): string {
  const what = absence.from === absence.to ? 'day off' : 'time off';
  return `${reviewerName}'s ${what} moves from ${formatDay(absence.from)} to ${formatDay(from)}`;
}

/** "Legal needs 2 days instead of 1 on this request". */
export function extraDayLabel(team: string, daysRemaining: number): string {
  const after = daysRemaining + 1;
  return `${team} needs ${after} ${after === 1 ? 'day' : 'days'} instead of ${daysRemaining} on this request`;
}

/** The rush request's steps that can take one more day: a team named and days still to do. */
export function stretchableSteps(steps: readonly StepView[]): Array<StepView & { team: string; daysRemaining: number }> {
  return steps.filter((step): step is StepView & { team: string; daysRemaining: number } => step.team !== null && step.daysRemaining !== null && step.daysRemaining > 0);
}

/**
 * The banner over a simulated comparison: what is assumed, that the calendar and estimates are
 * unchanged and a preview can't be accepted, and how to go back. It never says "nothing is saved":
 * the preview itself is stored (Astra's second review, 8).
 */
export const SimulationBanner = ({ simulation, busy, onReset }: { simulation: Simulation | null; busy: boolean; onReset: () => void }) => (
  <SectionMessage appearance="warning" title="Preview only">
    <Stack space="space.100">
      <Text>{PREVIEW_ONLY_DETAIL}</Text>
      <Text>{simulation === null ? 'These offers include a change you are trying.' : `These offers assume ${simulation.label}.`}</Text>
      {simulation?.kind === 'estimate' && <Text>This what-if uses the recorded calendar: only this estimate changes.</Text>}
      {simulation?.kind === 'estimate' && <Text>This is a what-if, not a forecast of how long the work will take.</Text>}
      <Text>To change the calendar for real, use the desk's settings, then compare again.</Text>
      <Inline space="space.100">
        <Button appearance="primary" isDisabled={busy} onClick={onReset}>
          Use recorded calendar
        </Button>
      </Inline>
    </Stack>
  </SectionMessage>
);

type Option<T> = { label: string; value: T };

const reviewerNames = (settings: DeskSettings): Record<string, string> =>
  Object.fromEntries(settings.teams.flatMap((team) => team.reviewers.map((reviewer) => [reviewer.id, reviewer.displayName])));

/** The controls, loaded when the lead opens them: the desk's recorded days off and the rush's steps. */
const WhatIfControls = ({
  deskId,
  requestId,
  start,
  busy,
  onTry,
}: {
  deskId: string;
  requestId: RequestId;
  start: IsoDate;
  busy: boolean;
  onTry: (edits: WhatIfEdit[], simulation: Simulation) => void;
}) => {
  const settings = useResolver('getDeskSettings', { deskId });
  const panel = useResolver('getRequestPanel', { requestId });
  const [absenceId, setAbsenceId] = useState<string | null>(null);
  const [target, setTarget] = useState<IsoDate | null>(null);

  if (settings.state.status === 'loading' || panel.state.status === 'loading') return <Text>Loading the calendar…</Text>;
  if (settings.state.status === 'error') return <Text color="color.text.danger">{`Couldn't load the calendar: ${settings.state.error.message}`}</Text>;
  if (panel.state.status === 'error') return <Text color="color.text.danger">{`Couldn't load this request's steps: ${panel.state.error.message}`}</Text>;

  const names = reviewerNames(settings.state.data);
  const absences = settings.state.data.absences.filter((absence) => absence.to >= start).sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  const chosen = absences.find((absence) => absence.id === absenceId) ?? null;
  const holidays = settings.state.data.holidays.map((holiday) => holiday.date);
  const targets = chosen === null ? [] : moveTargets(start, holidays).filter((day) => day !== chosen.from);
  const absenceOptions: Option<string>[] = absences.map((absence) => ({ label: dayOffWords(absence, names[absence.reviewer] ?? 'A reviewer'), value: absence.id }));
  const targetOptions: Option<IsoDate>[] = targets.map((day) => ({ label: formatDay(day), value: day }));
  const teamNames = panel.state.data.names.teams;
  const steps = stretchableSteps(panel.state.data.request?.steps ?? []);

  return (
    <Stack space="space.150">
      <Stack space="space.100">
        <Text weight="semibold">Move a recorded day off</Text>
        {absences.length === 0 ? (
          <Text color="color.text.subtle">No days off are recorded from today on.</Text>
        ) : (
          <Stack space="space.050">
            <Label labelFor="hq-whatif-absence">Day off</Label>
            <Select
              inputId="hq-whatif-absence"
              options={absenceOptions}
              value={absenceOptions.find((option) => option.value === absenceId) ?? null}
              onChange={(option: Option<string> | null) => {
                setAbsenceId(option?.value ?? null);
                setTarget(null);
              }}
            />
            {chosen !== null && (
              <>
                <Label labelFor="hq-whatif-target">Try it on</Label>
                <Select
                  inputId="hq-whatif-target"
                  options={targetOptions}
                  value={targetOptions.find((option) => option.value === target) ?? null}
                  onChange={(option: Option<IsoDate> | null) => setTarget(option?.value ?? null)}
                />
              </>
            )}
            <Inline space="space.100">
              <Button
                isDisabled={busy || chosen === null || target === null}
                onClick={() => {
                  if (chosen === null || target === null) return;
                  onTry([moveDayOff(chosen, target)], { kind: 'calendar', label: moveDayOffLabel(chosen, names[chosen.reviewer] ?? 'A reviewer', target) });
                }}
              >
                Preview this change
              </Button>
            </Inline>
          </Stack>
        )}
      </Stack>
      {steps.length > 0 && (
        <Stack space="space.100">
          <Text weight="semibold">Test the estimate</Text>
          <Inline space="space.100" shouldWrap>
            {steps.map((step) => {
              const team = teamNames[step.team] ?? 'This team';
              return (
                <Button
                  key={`step-${step.index}`}
                  isDisabled={busy}
                  onClick={() => {
                    // A new experiment, on the recorded calendar: a day-off move picked earlier is not
                    // part of it, so the form stops showing it as chosen (Astra's third review, 4.4).
                    setAbsenceId(null);
                    setTarget(null);
                    onTry([{ kind: 'set-days-remaining', request: requestId, step: step.index, days: step.daysRemaining + 1 }], { kind: 'estimate', label: extraDayLabel(team, step.daysRemaining) });
                  }}
                >
                  {`What if ${team} needs one more day?`}
                </Button>
              );
            })}
          </Inline>
        </Stack>
      )}
    </Stack>
  );
};

/** The "Try a calendar change" area. Shown under a comparison; it opens on demand. */
export const WhatIfSection = ({
  deskId,
  requestId,
  start,
  busy,
  onTry,
}: {
  deskId: string;
  requestId: RequestId;
  /** The plan's first day: days off before it change nothing. */
  start: IsoDate;
  busy: boolean;
  onTry: (edits: WhatIfEdit[], simulation: Simulation) => void;
}) => {
  const [open, setOpen] = useState(false);
  return (
    <Stack space="space.100">
      <Inline space="space.100" alignBlock="center">
        <Button appearance="subtle" onClick={() => setOpen(!open)}>
          {open ? 'Hide calendar change' : 'Try a calendar change'}
        </Button>
      </Inline>
      {open && (
        <Stack space="space.100">
          <Text color="color.text.subtle">See the offers again with one change, as a preview. Your calendar and estimates stay unchanged, and you cannot accept a preview.</Text>
          <WhatIfControls deskId={deskId} requestId={requestId} start={start} busy={busy} onTry={onTry} />
        </Stack>
      )}
    </Stack>
  );
};
