/**
 * Team, calendar and settings (plan T-305): reviewers and their order, days off, holidays, desk
 * leads and which requests belong to the desk. A lead changes them; anyone else who can see the
 * desk sees them read-only.
 *
 * Every change is one `editDesk` call naming the revision it was based on. The server checks it
 * and, when it would leave the desk unplannable, refuses it in plain words, which the screen shows
 * as they are. After a change is saved the screen reads the desk again and says which requests'
 * earliest finish moved, before and after: moving one day off shows its effect at once.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button,
  DatePicker,
  Heading,
  Inline,
  Label,
  SectionMessage,
  SectionMessageAction,
  Select,
  Stack,
  Text,
  Textfield,
} from '@forge/react';
import {
  ERROR_MEANINGS,
  type AbsenceView,
  type DeskEdit,
  type DeskId,
  type DeskSettings,
  type DeskView,
  type HolidayView,
  type ReviewerView,
  type TeamView,
  type UserOption,
} from '../../../shared';
import { Announce, formatDayWithYear, ResultView, UNREACHABLE_MESSAGE, useBackend, useResolver, useTypedText } from '../shared';
import { absenceWords, changeWords, dateChanges, moveItem, rangeProblem, type DateChange } from './edits';

/** Saves one change; resolves `true` when it was saved. */
type Save = (what: string, edits: DeskEdit[]) => Promise<boolean>;

interface SectionProps {
  settings: DeskSettings;
  canAct: boolean;
  busy: boolean;
  save: Save;
}

/** How long typing must pause before people are searched. */
const SEARCH_PAUSE_MS = 250;

type Notice =
  /** `changes` is `null` when the desk couldn't be read again to compare. */
  | { kind: 'saved'; what: string; changes: DateChange[] | null; behind?: boolean }
  | { kind: 'stale' }
  | { kind: 'refused'; message: string }
  | { kind: 'failed'; message: string };

const STALE_WORDS = 'Someone changed this desk while you were looking, so your change was not saved.';

const SavedNotice = ({ what, changes }: { what: string; changes: DateChange[] | null }) => (
  <Announce><SectionMessage appearance="success" title={`Saved: ${what}`}>
    {changes === null ? (
      <Text>Open the desk to see the new dates.</Text>
    ) : changes.length === 0 ? (
      <Text>No request&apos;s earliest finish changed.</Text>
    ) : (
      <Stack space="space.050">
        <Text>{changes.length === 1 ? 'One date changed on the desk:' : `${changes.length} dates changed on the desk:`}</Text>
        {changes.map((change) => (
          <Text key={change.request}>{changeWords(change)}</Text>
        ))}
      </Stack>
    )}
  </SectionMessage></Announce>
);

// ---------------------------------------------------------------- asking first

/**
 * A button for a change that is hard to undo: the first click asks, in plain words, and only
 * "Yes, remove" makes the change. With `ask` false it acts at once.
 */
const ConfirmButton = ({
  label,
  question,
  ask = true,
  isDisabled,
  onConfirm,
}: {
  label: string;
  question: string;
  ask?: boolean;
  isDisabled: boolean;
  onConfirm: () => void;
}) => {
  const [asking, setAsking] = useState(false);
  if (!asking) {
    return (
      <Button spacing="compact" appearance="subtle" isDisabled={isDisabled} onClick={() => (ask ? setAsking(true) : onConfirm())}>
        {label}
      </Button>
    );
  }
  return (
    <Inline space="space.100" alignBlock="center">
      <Text>{question}</Text>
      <Button
        spacing="compact"
        appearance="danger"
        isDisabled={isDisabled}
        onClick={() => {
          setAsking(false);
          onConfirm();
        }}
      >
        Yes, remove
      </Button>
      <Button spacing="compact" appearance="subtle" onClick={() => setAsking(false)}>
        Keep it
      </Button>
    </Inline>
  );
};

// ---------------------------------------------------------------- teams and reviewers

const TeamCard = ({ team, canAct, busy, save }: { team: TeamView } & Omit<SectionProps, 'settings'>) => {
  const newReviewer = useTypedText();
  const reviewers = team.reviewers || [];
  const ids = reviewers.map((reviewer) => reviewer.id);
  const reorder = (index: number, delta: -1 | 1, reviewer: ReviewerView) => {
    const order = moveItem(ids, index, delta);
    if (order !== null) {
      void save(`${reviewer.displayName} moved ${delta < 0 ? 'up' : 'down'} in ${team.name}`, [
        { kind: 'order-reviewers', team: team.id, reviewers: order },
      ]);
    }
  };
  const fieldId = `hq-new-reviewer-${team.id}`;
  return (
    <Stack space="space.100">
      <Inline space="space.150" alignBlock="center">
        <Heading as="h4" size="xsmall">
          {team.name}
        </Heading>
        {canAct && (
          <ConfirmButton
            label={`Remove the team ${team.name}`}
            question={`Remove the team ${team.name}?`}
            isDisabled={busy}
            onConfirm={() => void save(`Removed the team ${team.name}`, [{ kind: 'remove-team', team: team.id }])}
          />
        )}
      </Inline>
      {reviewers.length === 0 && <Text color="color.text.subtle">No reviewers in this team yet.</Text>}
      {reviewers.map((reviewer, index) => (
        <Inline key={reviewer.id} space="space.100" alignBlock="center">
          <Text>{`${index + 1}. ${reviewer.displayName}`}</Text>
          {canAct && (
            <Inline space="space.050">
              <Button spacing="compact" isDisabled={busy || index === 0} onClick={() => reorder(index, -1, reviewer)}>
                {`Move ${reviewer.displayName} up`}
              </Button>
              <Button spacing="compact" isDisabled={busy || index === reviewers.length - 1} onClick={() => reorder(index, 1, reviewer)}>
                {`Move ${reviewer.displayName} down`}
              </Button>
              <Button
                spacing="compact"
                appearance="subtle"
                isDisabled={busy}
                onClick={() => void save(`Removed ${reviewer.displayName}`, [{ kind: 'remove-reviewer', reviewer: reviewer.id }])}
              >
                {`Remove ${reviewer.displayName}`}
              </Button>
            </Inline>
          )}
        </Inline>
      ))}
      {canAct && (
        <Inline space="space.100" alignBlock="end">
          <Stack space="space.050">
            <Label labelFor={fieldId}>{`New reviewer in ${team.name}`}</Label>
            <Textfield key={newReviewer.key} id={fieldId} defaultValue={newReviewer.text} onChange={newReviewer.onChange} />
          </Stack>
          <Button
            isDisabled={busy || newReviewer.text.trim() === ''}
            onClick={async () => {
              const name = newReviewer.text.trim();
              const saved = await save(`Added ${name} to ${team.name}`, [
                { kind: 'add-reviewer', team: team.id, displayName: name, accountId: null },
              ]);
              if (saved) newReviewer.replace('');
            }}
          >
            {`Add to ${team.name}`}
          </Button>
        </Inline>
      )}
    </Stack>
  );
};

const TeamsSection = ({ settings, canAct, busy, save }: SectionProps) => {
  const newTeam = useTypedText();
  const teams = settings.teams || [];
  return (
    <Stack space="space.200">
      <Heading as="h3" size="small">
        Teams and reviewers
      </Heading>
      <Text color="color.text.subtle">Each step goes to the first free reviewer in its team&apos;s list, top to bottom.</Text>
      {teams.length === 0 && <Text>No teams yet.</Text>}
      {teams.map((team) => (
        <TeamCard key={team.id} team={team} canAct={canAct} busy={busy} save={save} />
      ))}
      {canAct && (
        <Inline space="space.100" alignBlock="end">
          <Stack space="space.050">
            <Label labelFor="hq-new-team">New team</Label>
            <Textfield key={newTeam.key} id="hq-new-team" defaultValue={newTeam.text} onChange={newTeam.onChange} />
          </Stack>
          <Button
            isDisabled={busy || newTeam.text.trim() === ''}
            onClick={async () => {
              const name = newTeam.text.trim();
              if (await save(`Added the team ${name}`, [{ kind: 'add-team', name }])) newTeam.replace('');
            }}
          >
            Add team
          </Button>
        </Inline>
      )}
    </Stack>
  );
};

// ---------------------------------------------------------------- days off

const AbsenceRow = ({ absence, name, canAct, busy, save }: { absence: AbsenceView; name: string } & Omit<SectionProps, 'settings'>) => {
  const [from, setFrom] = useState(absence.from);
  const [to, setTo] = useState(absence.to);
  useEffect(() => {
    setFrom(absence.from);
    setTo(absence.to);
  }, [absence.from, absence.to]);
  const problem = rangeProblem(from, to);
  const changed = from !== absence.from || to !== absence.to;
  return (
    <Stack space="space.050">
      <Text>{`${name}: ${absenceWords(absence.from, absence.to)}${absence.note ? ` (${absence.note})` : ''}`}</Text>
      {canAct && (
        <Inline space="space.100" alignBlock="end" shouldWrap>
          <Stack space="space.050">
            <Label labelFor={`hq-absence-${absence.id}-from`}>First day out</Label>
            <DatePicker id={`hq-absence-${absence.id}-from`} value={from} onChange={(value) => setFrom(value ?? '')} />
          </Stack>
          <Stack space="space.050">
            <Label labelFor={`hq-absence-${absence.id}-to`}>Last day out</Label>
            <DatePicker id={`hq-absence-${absence.id}-to`} value={to} onChange={(value) => setTo(value ?? '')} />
          </Stack>
          <Button
            isDisabled={busy || !changed || problem !== null}
            onClick={() =>
              void save(`${name}'s day off moved to ${absenceWords(from, to)}`, [{ kind: 'move-absence', absence: absence.id, from, to }])
            }
          >
            {`Save ${name}'s new dates`}
          </Button>
          <Button
            appearance="subtle"
            isDisabled={busy}
            onClick={() => void save(`Removed ${name}'s day off`, [{ kind: 'remove-absence', absence: absence.id }])}
          >
            {`Remove ${name}'s day off`}
          </Button>
        </Inline>
      )}
      {canAct && changed && problem !== null && <Text color="color.text.danger">{problem}</Text>}
    </Stack>
  );
};

const AbsencesSection = ({ settings, canAct, busy, save }: SectionProps) => {
  const reviewers = (settings.teams || []).flatMap((team) => team.reviewers || []);
  const nameOf = (id: string) => reviewers.find((reviewer) => reviewer.id === id)?.displayName ?? 'A former reviewer';
  const absences = [...(settings.absences || [])].sort((a, b) => a.from.localeCompare(b.from) || nameOf(a.reviewer).localeCompare(nameOf(b.reviewer)));
  const [who, setWho] = useState<ReviewerView | null>(null);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const note = useTypedText();
  const problem = rangeProblem(from, to);
  return (
    <Stack space="space.200">
      <Heading as="h3" size="small">
        Days off
      </Heading>
      {absences.length === 0 && <Text>Nobody has a day off planned.</Text>}
      {absences.map((absence) => (
        <AbsenceRow key={absence.id} absence={absence} name={nameOf(absence.reviewer)} canAct={canAct} busy={busy} save={save} />
      ))}
      {canAct && reviewers.length > 0 && (
        <Stack space="space.100">
          <Heading as="h4" size="xsmall">
            Add a day off
          </Heading>
          <Inline space="space.100" alignBlock="end" shouldWrap>
            <Stack space="space.050">
              <Label labelFor="hq-new-absence-who">Who</Label>
              <Select
                inputId="hq-new-absence-who"
                options={reviewers.map((reviewer) => ({ label: reviewer.displayName, value: reviewer.id }))}
                value={who === null ? null : { label: who.displayName, value: who.id }}
                onChange={(option: { value: string } | null) => setWho(reviewers.find((reviewer) => reviewer.id === option?.value) ?? null)}
              />
            </Stack>
            <Stack space="space.050">
              <Label labelFor="hq-new-absence-from">First day out</Label>
              <DatePicker
                id="hq-new-absence-from"
                value={from}
                onChange={(value) => {
                  setFrom(value ?? '');
                  if (to === '') setTo(value ?? '');
                }}
              />
            </Stack>
            <Stack space="space.050">
              <Label labelFor="hq-new-absence-to">Last day out</Label>
              <DatePicker id="hq-new-absence-to" value={to} onChange={(value) => setTo(value ?? '')} />
            </Stack>
            <Stack space="space.050">
              <Label labelFor="hq-new-absence-note">Note (optional)</Label>
              <Textfield key={note.key} id="hq-new-absence-note" defaultValue={note.text} onChange={note.onChange} />
            </Stack>
            <Button
              isDisabled={busy || who === null || problem !== null}
              onClick={async () => {
                if (who === null) return;
                const saved = await save(`${who.displayName} is out ${absenceWords(from, to)}`, [
                  { kind: 'add-absence', reviewer: who.id, from, to, note: note.text.trim() === '' ? null : note.text.trim() },
                ]);
                if (saved) {
                  setWho(null);
                  setFrom('');
                  setTo('');
                  note.replace('');
                }
              }}
            >
              Add day off
            </Button>
          </Inline>
          {from !== '' && to !== '' && problem !== null && <Text color="color.text.danger">{problem}</Text>}
        </Stack>
      )}
    </Stack>
  );
};

// ---------------------------------------------------------------- holidays

const HolidaysSection = ({ settings, canAct, busy, save }: SectionProps) => {
  const holidays: HolidayView[] = [...(settings.holidays || [])].sort((a, b) => a.date.localeCompare(b.date));
  const [date, setDate] = useState('');
  const name = useTypedText();
  return (
    <Stack space="space.200">
      <Heading as="h3" size="small">
        Holidays
      </Heading>
      <Text color="color.text.subtle">Nobody on this desk works on a holiday.</Text>
      {holidays.length === 0 && <Text>No holidays.</Text>}
      {holidays.map((holiday) => (
        <Inline key={holiday.id} space="space.100" alignBlock="center">
          <Text>{`${formatDayWithYear(holiday.date)}: ${holiday.name}`}</Text>
          {canAct && (
            <Button
              spacing="compact"
              appearance="subtle"
              isDisabled={busy}
              onClick={() => void save(`Removed the holiday ${holiday.name}`, [{ kind: 'remove-holiday', holiday: holiday.id }])}
            >
              {`Remove ${holiday.name}`}
            </Button>
          )}
        </Inline>
      ))}
      {canAct && (
        <Inline space="space.100" alignBlock="end" shouldWrap>
          <Stack space="space.050">
            <Label labelFor="hq-new-holiday-date">Day</Label>
            <DatePicker id="hq-new-holiday-date" value={date} onChange={(value) => setDate(value ?? '')} />
          </Stack>
          <Stack space="space.050">
            <Label labelFor="hq-new-holiday-name">Name</Label>
            <Textfield key={name.key} id="hq-new-holiday-name" defaultValue={name.text} onChange={name.onChange} />
          </Stack>
          <Button
            isDisabled={busy || date === '' || name.text.trim() === ''}
            onClick={async () => {
              const saved = await save(`Added the holiday ${name.text.trim()}`, [{ kind: 'add-holiday', date, name: name.text.trim() }]);
              if (saved) {
                setDate('');
                name.replace('');
              }
            }}
          >
            Add holiday
          </Button>
        </Inline>
      )}
    </Stack>
  );
};

// ---------------------------------------------------------------- desk leads

const LeadsSection = ({ settings, canAct, busy, save }: SectionProps) => {
  const backend = useBackend();
  const leads = settings.leads || [];
  const [options, setOptions] = useState<UserOption[]>([]);
  const [searchProblem, setSearchProblem] = useState(false);
  /** Names learned from searches, for a lead the server lists by account only. */
  const known = useRef(new Map<string, string>());
  const lastQuery = useRef(0);
  const searchTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(searchTimer.current), []);
  /** Never a raw account ID: the name, a name learned from a search, or "A desk lead". */
  const nameOf = (lead: UserOption) =>
    lead.displayName !== '' && lead.displayName !== lead.accountId ? lead.displayName : known.current.get(lead.accountId) ?? 'A desk lead';

  const runSearch = async (query: string, mine: number) => {
    const result = await backend.invoke('searchUsers', { deskId: settings.desk.deskId, query });
    if (mine !== lastQuery.current) return;
    if (!result.ok) {
      setSearchProblem(true);
      setOptions([]);
      return;
    }
    setSearchProblem(false);
    for (const user of result.data) known.current.set(user.accountId, user.displayName);
    setOptions(result.data.filter((user) => !leads.some((lead) => lead.accountId === user.accountId)));
  };
  /** Searches once typing pauses for a quarter of a second, not on every key. */
  const search = (query: string) => {
    const mine = ++lastQuery.current;
    clearTimeout(searchTimer.current);
    if (query.trim() === '') {
      setOptions([]);
      setSearchProblem(false);
      return;
    }
    searchTimer.current = setTimeout(() => void runSearch(query, mine), SEARCH_PAUSE_MS);
  };

  return (
    <Stack space="space.200">
      <Heading as="h3" size="small">
        Desk leads
      </Heading>
      <Text color="color.text.subtle">Leads can change the order, accept rush requests and change these settings.</Text>
      {leads.length === 0 && <Text>Nobody is named, so the space&apos;s administrators lead this desk.</Text>}
      {leads.map((lead) => (
        <Inline key={lead.accountId} space="space.100" alignBlock="center">
          <Text>{nameOf(lead)}</Text>
          {canAct && (
            <ConfirmButton
              label={`Remove ${nameOf(lead)}`}
              question={`${nameOf(lead)} is the last named lead. Without one, the space's administrators will lead this desk.`}
              ask={leads.length === 1}
              isDisabled={busy}
              onConfirm={() =>
                void save(`${nameOf(lead)} is no longer a lead`, [
                  { kind: 'set-leads', accountIds: leads.filter((other) => other.accountId !== lead.accountId).map((other) => other.accountId) },
                ])
              }
            />
          )}
        </Inline>
      ))}
      {canAct && (
        <Stack space="space.050">
          <Label labelFor="hq-add-lead">Add a lead</Label>
          <Select
            inputId="hq-add-lead"
            isSearchable
            placeholder="Type a name"
            isDisabled={busy}
            options={options.map((user) => ({ label: user.displayName, value: user.accountId }))}
            value={null}
            onInputChange={(query: string) => search(query)}
            onChange={(option: { label: string; value: string } | null) => {
              if (option === null || leads.some((lead) => lead.accountId === option.value)) return;
              known.current.set(option.value, option.label);
              setOptions([]);
              void save(`${option.label} is now a lead`, [{ kind: 'set-leads', accountIds: [...leads.map((lead) => lead.accountId), option.value] }]);
            }}
          />
          {searchProblem && <Text color="color.text.subtle">Couldn&apos;t search people right now.</Text>}
        </Stack>
      )}
    </Stack>
  );
};

// ---------------------------------------------------------------- which requests

const QueueSection = ({ settings, canAct, busy, save }: SectionProps) => {
  const search = useTypedText(settings.desk.queueJql);
  const { replace } = search;
  // A saved search (here or by another admin) is put back in the box.
  useEffect(() => replace(settings.desk.queueJql), [settings.desk.queueJql, replace]);
  const jql = search.text;
  const changed = jql.trim() !== settings.desk.queueJql;
  return (
    <Stack space="space.150">
      <Heading as="h3" size="small">
        Which requests belong to this desk
      </Heading>
      <Text color="color.text.subtle">A Jira search (JQL). New requests it finds arrive on the desk waiting for a place.</Text>
      {canAct ? (
        <Inline space="space.100" alignBlock="end">
          <Stack space="space.050" grow="fill">
            <Label labelFor="hq-queue-jql">Search</Label>
            <Textfield key={search.key} id="hq-queue-jql" isMonospaced defaultValue={jql} onChange={search.onChange} />
          </Stack>
          <Button
            isDisabled={busy || !changed || jql.trim() === ''}
            onClick={() => void save('Changed which requests belong to this desk', [{ kind: 'set-queue-jql', jql: jql.trim() }])}
          >
            Save search
          </Button>
        </Inline>
      ) : (
        <Text>{settings.desk.queueJql}</Text>
      )}
    </Stack>
  );
};

// ---------------------------------------------------------------- time zone (T-209)

/** Every time zone the browser knows, or a short list when it can't say. */
export function timeZoneNames(): string[] {
  const supported = (Intl as unknown as { supportedValuesOf?: (key: string) => string[] }).supportedValuesOf;
  try {
    if (supported) return supported('timeZone');
  } catch {
    // fall through to the short list
  }
  return ['UTC', 'Europe/London', 'Europe/Berlin', 'Asia/Kolkata', 'Asia/Singapore', 'Australia/Sydney', 'America/New_York', 'America/Chicago', 'America/Los_Angeles'];
}

const TimeZoneSection = ({ settings, canAct, busy, save }: SectionProps) => {
  const names = timeZoneNames();
  const options = (names.includes(settings.timeZone) ? names : [settings.timeZone, ...names]).map((name) => ({ label: name.replace(/_/g, ' '), value: name }));
  return (
    <Stack space="space.150">
      <Heading as="h3" size="small">
        Time zone
      </Heading>
      <Text color="color.text.subtle">The desk's day starts at midnight here, so "today" and every date are in this time zone.</Text>
      {canAct ? (
        <Stack space="space.050">
          <Label labelFor="hq-time-zone">Time zone</Label>
          <Select
            inputId="hq-time-zone"
            isSearchable
            isDisabled={busy}
            options={options}
            value={options.find((option) => option.value === settings.timeZone) ?? null}
            onChange={(option: { label: string; value: string } | null) => {
              if (option === null || option.value === settings.timeZone) return;
              void save(`The desk's time zone is now ${option.label}`, [{ kind: 'set-time-zone', timeZone: option.value }]);
            }}
          />
        </Stack>
      ) : (
        <Text>{settings.timeZone.replace(/_/g, ' ')}</Text>
      )}
    </Stack>
  );
};

// ---------------------------------------------------------------- the screen

/** The settings once they have loaded. Keeps its own copy, so a change shows at once. */
export const SettingsBody = ({ initial, reload }: { initial: DeskSettings; reload: () => void }) => {
  const backend = useBackend();
  const [settings, setSettings] = useState(initial);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => setSettings(initial), [initial]);

  const projectId = settings.desk.projectId;
  const deskId = settings.desk.deskId;
  /** The revision the next save is based on: the latest one this screen knows, updated at once. */
  const revision = useRef(settings.desk.revision);
  useEffect(() => {
    revision.current = settings.desk.revision;
  }, [settings.desk.revision]);
  /** Set while a save is on its way, so a fast double click saves once. */
  const inFlight = useRef(false);
  const readDesk = useCallback(async (): Promise<DeskView | null> => {
    try {
      const result = await backend.invoke('getDesk', { projectId });
      return result.ok ? result.data : null;
    } catch {
      return null;
    }
  }, [backend, projectId]);

  const save = useCallback<Save>(
    async (what, edits) => {
      if (inFlight.current) return false;
      inFlight.current = true;
      setBusy(true);
      try {
        // Read the desk right before the change, so the list of moved dates shows only what this change moved.
        const before = await readDesk();
        const result = await backend.invoke('editDesk', { deskId, edits, expectedRevision: revision.current });
        if (!result.ok) {
          const { error } = result;
          const message = error.message || ERROR_MEANINGS[error.code];
          if (error.code === 'STALE') setNotice({ kind: 'stale' });
          else if (error.code === 'INVALID_INPUT' || error.code === 'NO_PERMISSION') setNotice({ kind: 'refused', message });
          else setNotice({ kind: 'failed', message });
          return false;
        }
        revision.current = result.data.revision;
        const [fresh, deskAfter] = await Promise.all([backend.invoke('getDeskSettings', { deskId }), readDesk()]);
        if (fresh.ok) setSettings(fresh.data);
        else setSettings((current) => ({ ...current, desk: { ...current.desk, revision: result.data.revision } }));
        setNotice({
          kind: 'saved',
          what,
          changes: before !== null && deskAfter !== null ? dateChanges(before, deskAfter) : null,
          behind: !fresh.ok,
        });
        return true;
      } catch {
        setNotice({ kind: 'failed', message: UNREACHABLE_MESSAGE });
        return false;
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
    },
    [backend, deskId, readDesk],
  );

  const canAct = settings.viewer.canAct;
  const sectionProps: SectionProps = { settings, canAct, busy, save };
  return (
    <Stack space="space.300">
      <Heading as="h2" size="medium">
        {`${settings.desk.projectName}: team, calendar and settings`}
      </Heading>
      {!canAct && <Text color="color.text.subtle">Only a desk lead can change these.</Text>}
      {notice?.kind === 'saved' && <SavedNotice what={notice.what} changes={notice.changes} />}
      {notice?.kind === 'saved' && notice.behind === true && (
        <SectionMessage
          appearance="information"
          actions={
            <SectionMessageAction
              onClick={() => {
                setNotice(null);
                reload();
              }}
            >
              Show the latest
            </SectionMessageAction>
          }
        >
          The change is saved, but this page couldn&apos;t read the settings back, so what you see may be behind.
        </SectionMessage>
      )}
      {notice?.kind === 'stale' && (
        <SectionMessage
          appearance="warning"
          actions={
            <SectionMessageAction
              onClick={() => {
                setNotice(null);
                reload();
              }}
            >
              Show the latest
            </SectionMessageAction>
          }
        >
          {STALE_WORDS}
        </SectionMessage>
      )}
      {notice?.kind === 'refused' && (
        <SectionMessage appearance="warning" title="Not saved">
          {notice.message}
        </SectionMessage>
      )}
      {notice?.kind === 'failed' && (
        <Announce urgent><SectionMessage appearance="error" title="Not saved">
          {notice.message}
        </SectionMessage></Announce>
      )}
      <TeamsSection {...sectionProps} />
      <AbsencesSection {...sectionProps} />
      <HolidaysSection {...sectionProps} />
      <LeadsSection {...sectionProps} />
      <QueueSection {...sectionProps} />
      <TimeZoneSection {...sectionProps} />
    </Stack>
  );
};

/** The whole settings screen for one desk: loading, every §9 state, then the settings. */
export const SettingsScreen = ({ deskId }: { deskId: DeskId }) => {
  const { state, reload } = useResolver('getDeskSettings', { deskId });
  return (
    <ResultView state={state} surface="desk" onRetry={reload}>
      {(settings: DeskSettings) => <SettingsBody initial={settings} reload={reload} />}
    </ResultView>
  );
};
