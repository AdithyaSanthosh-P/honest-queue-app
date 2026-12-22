/**
 * Get started (plan T-302, jira:adminPage): build the sample desk step by step, or set a desk up
 * on a service space you already have.
 *
 *  - "Create sample desk" runs one short step at a time (`seedSampleDesk`) and shows each as it
 *    finishes, so nothing waits on one long call.
 *  - A failed step says what went wrong and what was created so far, with "Try again" (it
 *    carries on from that step) and "Remove sample data".
 *  - When it is done, it says where the desk is, reloads the page so the checklist ticks from real
 *    state at once, and gives one next action with direct buttons: the queue and the rush request,
 *    named by its real title (final review, 5); once a place is accepted, the moved request whose
 *    customer gets the note (Astra's third review, 4.2).
 *  - The sample always gets its own new service space (Astra's final review, finding 1, the safe
 *    cut): there is no choice of an existing space. "Remove sample data" deletes only the sample's
 *    own requests and says what it left, such as the space, which a Jira admin must check before
 *    deleting: the app never calls it empty (Astra's third review, 3.7).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Button, Heading, Inline, Label, Lozenge, SectionMessage, Select, Stack, Text } from '@forge/react';
import {
  ERROR_MEANINGS,
  SEED_STEP_LABELS,
  SEED_STEPS,
  type SampleDeskState,
  type SeedStepState,
  type ServiceSpace,
  type StartState,
  isSamplePreset,
  SAMPLE_PRESETS,
  type SamplePreset,
} from '../../../shared';
import { Announce, EMPTY_WORDS, ResultView, useBackend, useResolver } from '../shared';
import { checklistSteps, queuePagePath, queuesPath, rushName, type StepState, type StepTarget } from './checklist';
import { MAX_SEED_CALLS, seedPacer, seedTiming } from './seedPace';

/** `removeSampleData` removes a batch per call. */
const MAX_REMOVE_CALLS = 50;

/** A new ID for one run of "Create sample desk". */
function newRunId(): string {
  const random = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID;
  return random ? random.call((globalThis as { crypto: unknown }).crypto) : `run-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/** How one step stands, for its lozenge: "Done", "Working", "Failed", "To do". */
export function stepStatus(step: SeedStepState, working: boolean): { text: string; appearance: 'success' | 'inprogress' | 'removed' | 'default' } {
  if (step.status === 'done') return { text: 'Done', appearance: 'success' };
  if (step.status === 'failed') return { text: 'Failed', appearance: 'removed' };
  return working ? { text: 'Working', appearance: 'inprogress' } : { text: 'To do', appearance: 'default' };
}

/** "Created 18." for a step that made things, or nothing. */
export function createdWords(step: SeedStepState): string {
  return step.created > 0 ? `Created ${step.created}.` : '';
}

/** Where the finished desk is. */
export function deskWhereWords(sample: SampleDeskState): string {
  const space = sample.projectKey === null ? 'the sample service space' : `the ${sample.projectKey} service space`;
  return `Open ${space}, then Queues, Apps, Honest Queue. Its clock is frozen on Mon 4 Jan 2027, so it matches the guide on any day.`;
}

/**
 * The one next action once the desk is ready, following the story as it stands (Astra's third
 * review, 4.2): compare on the rush request, accept a place, then the note to the customer of a
 * request the decision moved. A rush that has a place has no Compare offers button, so the banner
 * never asks for it after an acceptance.
 */
export function nextWords(tour: StartState['tour']): string {
  const accepted = tour?.accepted ?? 'no';
  if (accepted === 'no') {
    return tour?.compared === true
      ? `Next: open ${rushName(tour).inTitle} and accept place 3, marked Fairest, or another offer.`
      : `Next: open the queue, then open ${rushName(tour).inTitle} and press Compare offers.`;
  }
  const message = tour?.message ?? 'none';
  if (message === 'sent') return 'All five steps are done. The record is on both requests, and the customer has your note.';
  if (message === 'drafted') return 'Next: open the request the decision moved, read the note to its customer and send it when you are happy with it.';
  return 'Next: open the request the decision moved and draft a note to its customer.';
}

/** The ready banner's buttons, in order: the first is the next action's page (primary). */
export function readyButtons(tour: StartState['tour'], queueKey: string | null): Array<{ label: string; to: StepTarget; appearance: 'primary' | 'default' }> {
  const queue = queueKey === null ? [] : [{ label: 'Open the queue', to: queuesPath(queueKey) as StepTarget }];
  if ((tour?.accepted ?? 'no') !== 'no' && tour?.movedKey) {
    return [
      { label: 'Open the moved request', to: { target: 'issue', issueKey: tour.movedKey }, appearance: 'primary' },
      ...queue.map((button) => ({ ...button, appearance: 'default' as const })),
    ];
  }
  const rush = tour?.rushKey ? [{ label: rushName(tour).button, to: { target: 'issue' as const, issueKey: tour.rushKey }, appearance: 'default' as const }] : [];
  return [...queue.map((button) => ({ ...button, appearance: 'primary' as const })), ...rush];
}

/**
 * Sample requests Jira may have made without saying so (a lost reply), in plain words: where such a
 * copy would be, that the desk never reads it, and that Remove leaves it alone. Worded by state:
 * "made it again" only once a later try really has; before that, what Try again will do. Empty when none.
 */
export function unconfirmedWords(sample: SampleDeskState): string[] {
  const where = sample.projectKey === null ? 'the sample space' : `the ${sample.projectKey} space`;
  const leftAlone = `Remove sample data leaves it alone, because the app never looks for requests by title; a Jira admin can delete it from ${where}.`;
  // The button the screen shows for an unfinished sample: Try again after a failed step, else Carry on.
  const button = sample.steps.some((step) => step.status === 'failed') ? 'Try again' : 'Carry on';
  return (sample.unconfirmed ?? []).map(({ title, madeAgain }) =>
    madeAgain
      ? `Jira didn't confirm whether it made "${title}", so the sample made it again. If Jira did make the first one, it is in the sample space without the sample label and never joins the desk. ${leftAlone}`
      : `Jira didn't confirm whether it made "${title}". ${button} makes it again. If Jira did make the first one, it stays in the sample space without the sample label and never joins the desk. ${leftAlone}`,
  );
}

/** The warning's heading: "made twice" only once a request really has been made again. */
export function unconfirmedTitle(sample: SampleDeskState): string {
  return (sample.unconfirmed ?? []).some((entry) => entry.madeAgain) ? 'A request may have been made twice' : 'Jira may have made a request without saying so';
}

/** One line for anyone not looking at the lozenges: "Step 4 of 7 did not finish: Sample requests. 3 of 7 done." */
export function progressWords(sample: SampleDeskState, running: boolean): string {
  const total = SEED_STEPS.length;
  const done = sample.steps.filter((step) => step.status === 'done').length;
  if (sample.done) return `All ${total} steps done.`;
  const failedAt = sample.steps.findIndex((step) => step.status === 'failed');
  if (failedAt >= 0) return `Step ${failedAt + 1} of ${total} did not finish: ${SEED_STEP_LABELS[sample.steps[failedAt].name]}. ${done} of ${total} done.`;
  const next = sample.steps.findIndex((step) => step.status !== 'done');
  if (running && next >= 0) return `Step ${next + 1} of ${total} working: ${SEED_STEP_LABELS[sample.steps[next].name]}. ${done} of ${total} done.`;
  return `${done} of ${total} done.`;
}

const STEP_BADGES: Readonly<Record<StepState, { text: string; appearance: 'success' | 'inprogress' | 'default' }>> = {
  done: { text: 'Done', appearance: 'success' },
  next: { text: 'Next', appearance: 'inprogress' },
  todo: { text: 'To do', appearance: 'default' },
};

/** Goes to a step's page. The bridge is loaded only when a button is pressed. */
async function goTo(to: StepTarget): Promise<void> {
  const { router, view } = await import('@forge/bridge');
  // The queue button goes to the Honest Queue page itself, which needs this environment's ID.
  const environmentId = typeof to === 'string' ? await view.getContext().then((context) => context.environmentId, () => undefined) : undefined;
  await router.navigate(queuePagePath(to, environmentId) as never);
}

/** The five steps of the sample desk's story, ticked from real state, each with a button to its page. */
const FirstRunChecklist = ({ sampleDone, tour }: { sampleDone: boolean; tour: StartState['tour'] }) => (
  <Stack space="space.100">
    <Heading as="h3" size="small">
      Try it in five steps
    </Heading>
    {checklistSteps({ sampleDone, tour }).map((step) => (
      <Stack key={step.title} space="space.050">
        <Inline space="space.100" alignBlock="center">
          <Lozenge appearance={STEP_BADGES[step.state].appearance}>{STEP_BADGES[step.state].text}</Lozenge>
          <Text weight="semibold">{step.title}</Text>
        </Inline>
        <Text size="small" color="color.text.subtle">
          {step.detail}
        </Text>
        {step.link !== null && (
          <Inline space="space.100">
            <Button appearance={step.state === 'next' ? 'primary' : 'subtle'} onClick={() => void goTo((step.link as NonNullable<typeof step.link>).to)}>
              {step.link.label}
            </Button>
          </Inline>
        )}
      </Stack>
    ))}
  </Stack>
);

const SeedProgress = ({ sample, running }: { sample: SampleDeskState; running: boolean }) => (
  <Stack space="space.050">
    {/* A live region: a screen reader hears each step as it changes (accessibility pass). */}
    <Box role="status">
      <Text>{progressWords(sample, running)}</Text>
    </Box>
    {sample.steps.map((step) => {
      const status = stepStatus(step, running && sample.nextStep === step.name);
      return (
        <Stack key={step.name} space="space.025">
          <Inline space="space.100" alignBlock="center">
            <Lozenge appearance={status.appearance}>{status.text}</Lozenge>
            <Text>{SEED_STEP_LABELS[step.name]}</Text>
            {createdWords(step) !== '' && (
              <Text size="small" color="color.text.subtle">
                {createdWords(step)}
              </Text>
            )}
          </Inline>
          {step.problem !== null && <Text color="color.text.danger">{step.problem}</Text>}
        </Stack>
      );
    })}
  </Stack>
);

type Message = { appearance: 'error' | 'success' | 'warning'; text: string };

export const StartBody = ({
  initial,
  reload,
  message,
  setMessage,
}: {
  initial: StartState;
  reload: () => void;
  /** Kept by the page, not the body: the body starts afresh when the sample goes, and the message must stay (on site, T-701). */
  message: Message | null;
  setMessage: (message: Message | null) => void;
}) => {
  const backend = useBackend();
  const [sample, setSample] = useState<SampleDeskState | null>(initial.sample);
  const [running, setRunning] = useState(false);
  /** Which sample desk to build: the legal and privacy desk unless another is picked (wave 2). */
  const [preset, setPreset] = useState<SamplePreset>('legal');
  /** A desk set up but not yet shown by a reload: its button stays off meanwhile (review, 4). */
  const [settingUpDesk, setSettingUpDesk] = useState<string | null>(null);
  useEffect(() => setSettingUpDesk(null), [initial]);
  const inFlight = useRef(false);
  /** One run ID from the first press until the sample is done or removed, even if a reply is lost (review, 1). */
  const runId = useRef<string | null>(initial.sample !== null && !initial.sample.done ? initial.sample.runId : null);

  const once = useCallback(async (work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setRunning(true);
    try {
      await work();
    } finally {
      inFlight.current = false;
      setRunning(false);
    }
  }, []);

  /** Runs steps until the desk is done or a step fails. An unfinished run carries on where it stopped. */
  const seed = () =>
    once(async () => {
      setMessage(null);
      if (sample !== null && !sample.done) runId.current = sample.runId;
      if (runId.current === null) runId.current = newRunId();
      const run = runId.current;
      // Always a new space of its own; an unfinished run carries on in the space it already has (the server holds to it).
      const target = { kind: 'create' as const };
      // When Jira's search lags a call comes back with nothing new: wait a little longer each time,
      // and only ask after a minute with no progress (demo site, 14 Dec).
      const pace = seedPacer(seedTiming.now);
      for (let call = 0; call < MAX_SEED_CALLS; call += 1) {
        // A run already started keeps its own desk (the server holds to it anyway).
        const result = await backend.invoke('seedSampleDesk', { runId: run, space: target, preset: sample !== null && !sample.done ? sample.preset : preset });
        if (!result.ok) {
          setMessage({ appearance: 'error', text: result.error.message || ERROR_MEANINGS[result.error.code] });
          return;
        }
        setSample(result.data);
        if (result.data.done) {
          runId.current = null;
          // The tour only comes with the page's state: ask for it again, so the checklist and the
          // buttons below point at the new desk straight away (final review, 5).
          reload();
          return;
        }
        if (result.data.steps.some((step) => step.status === 'failed')) return;
        const next = pace.after(result.data);
        if (next.kind === 'ask') break;
        if (next.kind === 'wait') await seedTiming.sleep(next.ms);
      }
      // No step failed, so the button below reads "Carry on" (Astra's second review, 3.1).
      setMessage({ appearance: 'warning', text: 'This is taking longer than it should. Press Carry on to keep going.' });
    });

  const remove = () =>
    once(async () => {
      setMessage(null);
      let removed = 0;
      let remaining = 0;
      let done = false;
      const problems: string[] = [];
      const leftBehind: string[] = [];
      for (let call = 0; call < MAX_REMOVE_CALLS; call += 1) {
        const result = await backend.invoke('removeSampleData');
        if (!result.ok) {
          setMessage({ appearance: 'error', text: result.error.message || ERROR_MEANINGS[result.error.code] });
          reload(); // what was removed before the failure shows (review, 5)
          return;
        }
        removed += result.data.removed;
        remaining = result.data.remaining;
        problems.push(...result.data.problems);
        leftBehind.push(...(result.data.leftBehind ?? []));
        if (result.data.done) {
          done = true;
          break;
        }
      }
      if (!done) {
        setMessage({ appearance: 'warning', text: `Removed ${removed} so far. ${remaining === 1 ? '1 thing is' : `${remaining} things are`} still to remove. Press Remove sample data again.` });
        reload();
        return;
      }
      setSample(null);
      runId.current = null;
      const left = leftBehind.length === 0 ? '' : ` ${leftBehind.join(' ')}`;
      setMessage(
        problems.length === 0
          ? { appearance: 'success', text: `${removed === 1 ? 'Removed 1 thing the sample desk created.' : `Removed ${removed} things the sample desk created.`}${left}` }
          : { appearance: 'warning', text: `Removed ${removed}. Not removed: ${problems.join(' ')}${left}` },
      );
      reload();
    });

  const createDesk = (space: ServiceSpace) =>
    once(async () => {
      setMessage(null);
      const result = await backend.invoke('createDesk', { projectId: space.projectId });
      if (result.ok) {
        setSettingUpDesk(space.projectId);
        setMessage({ appearance: 'success', text: `The desk for ${space.name} is set up. Open it from the space's Queues, Apps, Honest Queue.` });
        reload();
      } else setMessage({ appearance: 'error', text: result.error.message || ERROR_MEANINGS[result.error.code] });
    });

  const failed = sample?.steps.some((step) => step.status === 'failed') ?? false;
  const tour = initial.tour;
  const queueKey = tour?.projectKey ?? sample?.projectKey ?? null;
  const presetOptions = SAMPLE_PRESETS.map((option) => ({ label: option.title, value: option.id }));

  return (
    <Stack space="space.200">
      <Heading as="h2">Get started with Honest Queue</Heading>
      <Text>See whose promise slips before you accept a rush request.</Text>
      <FirstRunChecklist sampleDone={sample?.done ?? false} tour={tour} />
      {message !== null && (
        // Announced when it appears: an alert when something failed, otherwise a polite status (accessibility pass).
        <Box role={message.appearance === 'error' ? 'alert' : 'status'}>
          <SectionMessage appearance={message.appearance}>{message.text}</SectionMessage>
        </Box>
      )}

      <Stack space="space.100">
        <Heading as="h3" size="small">
          Sample desk
        </Heading>
        {sample === null && (
          <Stack space="space.100">
            <Text>
              A new service space of its own, with about 18 requests marked as sample data, a team with days off and a holiday, and one rush request. You can
              remove the sample requests afterwards. The space stays; before a Jira admin deletes it, they must check that nothing in it is needed.
            </Text>
            <Stack space="space.050">
              <Label labelFor="hq-sample-preset">Which sample desk</Label>
              <Select
                inputId="hq-sample-preset"
                options={presetOptions}
                value={presetOptions.find((option) => option.value === preset) ?? presetOptions[0]}
                onChange={(option: { value: string } | null) => setPreset(option !== null && isSamplePreset(option.value) ? option.value : 'legal')}
              />
              <Text size="small" color="color.text.subtle">
                {SAMPLE_PRESETS.find((option) => option.id === preset)?.description ?? ''}
              </Text>
            </Stack>
            {!initial.canCreateSpace && (
              <Text color="color.text.subtle">The sample desk gets a new service space of its own, and only a Jira admin can create one. Ask a Jira admin to create the sample desk.</Text>
            )}
            <Inline space="space.100">
              <Button appearance="primary" isDisabled={running || !initial.canCreateSpace} onClick={() => void seed()}>
                Create sample desk
              </Button>
            </Inline>
          </Stack>
        )}
        {sample !== null && (
          <Stack space="space.100">
            {sample.done ? (
              <Announce><SectionMessage appearance="success" title="The sample desk is ready">
                <Stack space="space.100">
                  <Text>{deskWhereWords(sample)}</Text>
                  <Text>{nextWords(tour)}</Text>
                  {readyButtons(tour, queueKey).length > 0 && (
                    <Inline space="space.100">
                      {readyButtons(tour, queueKey).map((button) => (
                        <Button key={button.label} appearance={button.appearance} onClick={() => void goTo(button.to)}>
                          {button.label}
                        </Button>
                      ))}
                    </Inline>
                  )}
                </Stack>
              </SectionMessage></Announce>
            ) : failed ? (
              <SectionMessage appearance="warning" title="One step didn't finish">
                <Text>
                  {sample.createdCount === 0
                    ? 'Nothing was created yet. Try again, or remove the sample.'
                    : `So far it created ${sample.createdCount} things. Try again to carry on from that step, or remove what was created.`}
                </Text>
              </SectionMessage>
            ) : (
              !running && <Text>A sample desk was started but not finished. Carry on, or remove what was created.</Text>
            )}
            {unconfirmedWords(sample).length > 0 && (
              <SectionMessage appearance="warning" title={unconfirmedTitle(sample)}>
                <Stack space="space.050">
                  {unconfirmedWords(sample).map((line) => (
                    <Text key={line}>{line}</Text>
                  ))}
                </Stack>
              </SectionMessage>
            )}
            <SeedProgress sample={sample} running={running} />
            <Inline space="space.100">
              {!sample.done && (
                <Button appearance="primary" isDisabled={running} onClick={() => void seed()}>
                  {failed ? 'Try again' : 'Carry on'}
                </Button>
              )}
              <Button appearance={sample.done ? 'default' : 'subtle'} isDisabled={running} onClick={() => void remove()}>
                Remove sample data
              </Button>
            </Inline>
          </Stack>
        )}
      </Stack>

      <Stack space="space.100">
        <Heading as="h3" size="small">
          Your service spaces
        </Heading>
        {initial.spaces.length === 0 ? (
          <Text>{EMPTY_WORDS.start}</Text>
        ) : (
          initial.spaces.map((space) => (
            <Inline key={space.projectId} space="space.150" alignBlock="center">
              <Text>{`${space.name} (${space.projectKey})`}</Text>
              {space.deskId !== null ? (
                <Lozenge appearance="success">Has a desk</Lozenge>
              ) : (
                <Button isDisabled={running || settingUpDesk === space.projectId} onClick={() => void createDesk(space)}>
                  Set up a desk
                </Button>
              )}
            </Inline>
          ))
        )}
      </Stack>
    </Stack>
  );
};

/** The whole page: loading, every §9 state (no permission: "Ask a Jira admin to set this up."), then the page. */
export const StartScreen = () => {
  const { state, reload } = useResolver('getStartState');
  const [message, setMessage] = useState<Message | null>(null);
  return (
    <ResultView state={state} surface="start" onRetry={reload}>
      {/* A different sample (or none) after a reload starts the body afresh (review, 7). */}
      {(start) => <StartBody key={start.sample?.runId ?? 'no-sample'} initial={start} reload={reload} message={message} setMessage={setMessage} />}
    </ResultView>
  );
};
