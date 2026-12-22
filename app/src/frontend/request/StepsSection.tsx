/**
 * A request's review steps (plan T-306): what is recorded, where each step came from in the
 * request's text, a proposal waiting for the lead (confirm, change first, or reject), and an
 * editor. Only a desk lead sees the buttons. Every save sends the desk revision it was based on.
 */
import React, { useRef, useState } from 'react';
import { Button, Inline, Label, SectionMessage, Select, Stack, Text, Textfield } from '@forge/react';
import {
  ERROR_MEANINGS,
  type DeskSettings,
  type NameDirectory,
  type Proposal,
  type RequestPanelView,
  type StepDraft,
  type TextSpan,
} from '../../../shared';
import { Announce, useBackend, useResolver } from '../shared';
import { stepWords } from './words';

/** Where a quote came from: "the description" or "a comment". */
function sourceWords(span: TextSpan): string {
  return span.source.kind === 'description' ? 'the description' : 'a comment';
}

const Citations = ({ spans }: { spans: readonly TextSpan[] }) => (
  <>
    {spans.map((span, index) => (
      <Text key={`cite-${index}`} size="small" color="color.text.subtle">
        {`From ${sourceWords(span)}: “${span.text}”`}
      </Text>
    ))}
  </>
);

/** "2" becomes 2; anything but a whole number of days from 0 up is refused. */
export function parseDays(text: string): number | null {
  const trimmed = text.trim();
  return /^\d{1,3}$/.test(trimmed) ? Number(trimmed) : null;
}

export interface StepRow {
  /** Stays with the row when another is removed, so React keeps each row's state (review). */
  id: number;
  team: string | null;
  days: string;
  reviewer: string | null;
}

/** What is wrong with the rows, in a sentence, or `null` when they can be saved. */
export function rowsProblem(rows: readonly Omit<StepRow, 'id'>[]): string | null {
  for (const [index, row] of rows.entries()) {
    if (row.team === null) return `Pick a team for step ${index + 1}.`;
    if (parseDays(row.days) === null) return `Step ${index + 1} needs a whole number of days.`;
  }
  return null;
}

/** The step editor: a team, a size and, if one person must do it, that reviewer, per step. */
const StepsEditor = ({
  deskId,
  initial,
  saveLabel,
  onSave,
  onCancel,
}: {
  deskId: string;
  initial: readonly StepDraft[];
  saveLabel: string;
  /** Saves the steps; answers a problem in plain words, or `null` when saved. */
  onSave: (steps: StepDraft[]) => Promise<string | null>;
  onCancel: () => void;
}) => {
  const settings = useResolver('getDeskSettings', { deskId });
  const nextId = useRef(initial.length);
  const [rows, setRows] = useState<StepRow[]>(() =>
    initial.map((step, index) => ({ id: index, team: step.team, days: step.days === null ? '' : String(step.days), reviewer: step.reviewer })),
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  if (settings.state.status === 'loading') return <Text>Loading the desk's teams…</Text>;
  if (settings.state.status === 'error') {
    return <Announce urgent><SectionMessage appearance="error">{settings.state.error.message || ERROR_MEANINGS.FAILED}</SectionMessage></Announce>;
  }
  const teams: DeskSettings['teams'] = settings.state.data.teams;
  const teamOptions = teams.map((team) => ({ label: team.name, value: team.id }));
  const set = (index: number, change: Partial<StepRow>) =>
    setRows((current) => current.map((row, at) => (at === index ? { ...row, ...change } : row)));
  const problem = rowsProblem(rows);
  return (
    <Stack space="space.100">
      {rows.map((row, index) => {
        const team = teams.find((candidate) => candidate.id === row.team);
        const reviewerOptions = [
          { label: 'Anyone on the team', value: '' },
          ...(team?.reviewers ?? []).map((reviewer) => ({ label: reviewer.displayName, value: reviewer.id })),
        ];
        const reviewer = team?.reviewers.find((candidate) => candidate.id === row.reviewer);
        return (
          <Inline key={`row-${row.id}`} space="space.100" alignBlock="end">
            <Stack space="space.050">
              <Label labelFor={`hq-step-team-${index}`}>{`Step ${index + 1} team`}</Label>
              <Select
                inputId={`hq-step-team-${index}`}
                options={teamOptions}
                value={team === undefined ? null : { label: team.name, value: team.id }}
                onChange={(option: { value: string } | null) => set(index, { team: option?.value ?? null, reviewer: null })}
              />
            </Stack>
            <Stack space="space.050">
              <Label labelFor={`hq-step-days-${index}`}>Working days</Label>
              <Textfield
                id={`hq-step-days-${index}`}
                defaultValue={row.days}
                onChange={(event: { target: { value?: unknown } }) =>
                  set(index, { days: typeof event.target.value === 'string' ? event.target.value : '' })
                }
              />
            </Stack>
            <Stack space="space.050">
              <Label labelFor={`hq-step-reviewer-${index}`}>Only this person</Label>
              <Select
                inputId={`hq-step-reviewer-${index}`}
                options={reviewerOptions}
                value={reviewer === undefined ? reviewerOptions[0] : { label: reviewer.displayName, value: reviewer.id }}
                onChange={(option: { value: string } | null) => set(index, { reviewer: option?.value ? option.value : null })}
              />
            </Stack>
            <Button appearance="subtle" onClick={() => setRows((current) => current.filter((_, at) => at !== index))}>
              {`Remove step ${index + 1}`}
            </Button>
          </Inline>
        );
      })}
      <Inline space="space.100">
        <Button
          onClick={() => {
            nextId.current += 1;
            setRows((current) => [...current, { id: nextId.current, team: null, days: '', reviewer: null }]);
          }}
        >
          Add a step
        </Button>
      </Inline>
      {problem !== null && <Text color="color.text.subtle">{problem}</Text>}
      {error !== null && <Text color="color.text.danger">{`Not saved: ${error}`}</Text>}
      <Inline space="space.100">
        <Button
          appearance="primary"
          isDisabled={busy || problem !== null}
          onClick={async () => {
            if (saving.current) return;
            saving.current = true;
            setBusy(true);
            try {
              setError(await onSave(rows.map((row) => ({ team: row.team, days: parseDays(row.days), reviewer: row.reviewer }))));
            } finally {
              saving.current = false;
              setBusy(false);
            }
          }}
        >
          {saveLabel}
        </Button>
        <Button appearance="subtle" isDisabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </Inline>
    </Stack>
  );
};

/** "Step 1. Legal, 2 days" for a proposed step, with the text it came from. */
export function proposedStepWords(step: Proposal['steps'][number], index: number, names: NameDirectory): string {
  const team = step.team === null ? `${step.teamName} (not a team on this desk)` : (names.teams[step.team] ?? step.teamName);
  const days = step.days === null ? 'no size found' : step.days === 1 ? '1 day' : `${step.days} days`;
  const only = step.reviewer !== null ? `, ${names.reviewers[step.reviewer] ?? step.reviewerName ?? 'someone'} only` : '';
  return `Step ${index + 1}. ${team}, ${days}${only}`;
}

const ProposalView = ({ proposal, names }: { proposal: Proposal; names: NameDirectory }) => (
  <Stack space="space.100">
    {proposal.steps.length === 0 && <Text>No steps were found in the request's text.</Text>}
    {proposal.steps.map((step, index) => (
      <Stack key={`proposed-${index}`} space="space.025">
        <Text>{proposedStepWords(step, index, names)}</Text>
        <Citations spans={step.citations} />
      </Stack>
    ))}
    {proposal.unread.map((unread, index) => (
      <Text key={`unread-${index}`} size="small" color="color.text.subtle">{`Not understood: “${unread.span.text}”`}</Text>
    ))}
  </Stack>
);

type Message = { appearance: 'error' | 'warning' | 'success'; text: string };

export const StepsSection = ({ panel, onChanged }: { panel: RequestPanelView; onChanged: () => void }) => {
  const backend = useBackend();
  const [editing, setEditing] = useState<'steps' | 'proposal' | null>(null);
  const [message, setMessage] = useState<Message | null>(null);
  const [busy, setBusy] = useState(false);
  /** Set while a change is on its way, so a fast double press sends it once (review). */
  const inFlight = useRef(false);
  const request = panel.request;
  if (request === null) return null;
  const canAct = panel.viewer.canAct;
  const proposal = panel.proposal;
  const steps = request.steps;
  const problemOf = (error: { code: keyof typeof ERROR_MEANINGS; message: string }) => error.message || ERROR_MEANINGS[error.code];

  const run = async (work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await work();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const saveSteps = async (drafts: StepDraft[]): Promise<string | null> => {
    const result = await backend.invoke('editDesk', {
      deskId: panel.desk.deskId,
      edits: [{ kind: 'set-steps', request: request.requestId, steps: drafts }],
      expectedRevision: panel.desk.revision,
    });
    if (result.ok) {
      setEditing(null);
      setMessage({ appearance: 'success', text: 'Steps saved.' });
      onChanged();
      return null;
    }
    if (result.error.code === 'STALE') {
      // Keep the editor and what was typed; the panel reloads, so saving again uses the new revision (review).
      onChanged();
      return 'Someone changed this desk while you were editing, so the steps were not saved. Your rows are kept: check them and save again.';
    }
    return problemOf(result.error);
  };

  const confirm = async (proposalId: string, drafts?: StepDraft[]): Promise<string | null> => {
    const result = await backend.invoke('confirmProposal', drafts === undefined ? { proposalId } : { proposalId, steps: drafts });
    if (result.ok) {
      setEditing(null);
      setMessage({ appearance: 'success', text: 'Steps confirmed. This request is planned from them now.' });
      onChanged();
      return null;
    }
    return problemOf(result.error);
  };

  return (
    <Stack space="space.100">
      {message !== null && <Announce urgent={message.appearance === 'error'}><SectionMessage appearance={message.appearance}>{message.text}</SectionMessage></Announce>}
      {steps.length === 0 ? (
        <Text>No review steps yet.</Text>
      ) : (
        steps.map((step) => (
          <Stack key={`step-${step.index}`} space="space.025">
            <Text>{stepWords(step, panel.names)}</Text>
            <Citations spans={step.citations} />
          </Stack>
        ))
      )}
      {!request.inputsConfirmed && steps.length > 0 && <Text color="color.text.subtle">Nobody has confirmed these steps yet.</Text>}

      {proposal !== null && (
        <SectionMessage
          appearance="discovery"
          title={
            proposal.source === 'agent'
              ? 'Steps suggested by the Rovo agent'
              : proposal.source === 'ai'
                ? "Steps suggested by AI from the request's text. Check each one."
                : "Steps suggested from the request's text"
          }
        >
          <Stack space="space.100">
            <ProposalView proposal={proposal} names={panel.names} />
            {canAct && editing !== 'proposal' && (
              <Inline space="space.100">
                <Button
                  appearance="primary"
                  isDisabled={busy || proposal.steps.length === 0}
                  onClick={() =>
                    void run(async () => {
                      const problem = await confirm(proposal.id);
                      if (problem !== null) setMessage({ appearance: 'error', text: `Not confirmed: ${problem}` });
                    })
                  }
                >
                  Confirm these steps
                </Button>
                <Button isDisabled={busy} onClick={() => setEditing('proposal')}>
                  Change first
                </Button>
                <Button
                  appearance="subtle"
                  isDisabled={busy}
                  onClick={() =>
                    void run(async () => {
                      const result = await backend.invoke('rejectProposal', { proposalId: proposal.id });
                      if (result.ok) {
                        setMessage({ appearance: 'success', text: 'Suggestion rejected. It stays on record.' });
                        onChanged();
                      } else setMessage({ appearance: 'error', text: problemOf(result.error) });
                    })
                  }
                >
                  Reject
                </Button>
              </Inline>
            )}
            {canAct && editing === 'proposal' && (
              <StepsEditor
                deskId={panel.desk.deskId}
                initial={proposal.steps.map((step) => ({ team: step.team, days: step.days, reviewer: step.reviewer }))}
                saveLabel="Confirm these steps"
                onSave={(drafts) => confirm(proposal.id, drafts)}
                onCancel={() => setEditing(null)}
              />
            )}
          </Stack>
        </SectionMessage>
      )}

      {canAct && editing === 'steps' && (
        <StepsEditor
          deskId={panel.desk.deskId}
          initial={steps.map((step) => ({ team: step.team, days: step.daysTotal, reviewer: step.reviewer }))}
          saveLabel="Save steps"
          onSave={saveSteps}
          onCancel={() => setEditing(null)}
        />
      )}
      {canAct && editing === null && (
        <Inline space="space.100">
          <Button isDisabled={busy} onClick={() => setEditing('steps')}>
            {steps.length === 0 ? 'Add steps' : 'Edit steps'}
          </Button>
          {proposal === null && (
            <Button
              isDisabled={busy}
              onClick={() =>
                void run(async () => {
                  const result = await backend.invoke('proposeSteps', { requestId: request.requestId, source: 'parser' });
                  if (result.ok) onChanged();
                  else setMessage({ appearance: 'error', text: problemOf(result.error) });
                })
              }
            >
              Suggest steps from the text
            </Button>
          )}
        </Inline>
      )}
    </Stack>
  );
};
