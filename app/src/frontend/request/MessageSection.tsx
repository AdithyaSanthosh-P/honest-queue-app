/**
 * The message to the customer whose request moved (wave 2, feature B), in the request panel of a
 * moved request, for a desk lead. It starts from a plain draft built from that customer's own
 * facts; Rovo can draft it instead. The lead edits it, saves it, and sends it after saying yes
 * once more. The server checks every draft (no other request, no reviewer, none of the lead's
 * written reason, no date the plan didn't give) and sends it once, as a public comment from the
 * lead.
 */
import React, { useState } from 'react';
import { Button, Heading, Inline, Label, SectionMessage, Stack, Text, TextArea } from '@forge/react';
import {
  CHECK_IS_BEST_EFFORT,
  CUSTOMER_MESSAGE_MAX,
  formatDay,
  REASON_CATEGORY_LABELS,
  type CustomerFacts,
  type CustomerMessageProblems,
  type CustomerMessageStale,
  type CustomerMessageView,
  type RequestId,
} from '../../../shared';
import { Announce, Loading, ROVO_DID_NOT_OPEN, useBackend, useResolver } from '../shared';
import { dayIn } from './words';

/** The facts the draft may use, in one line, so the lead sees what the customer will be told. */
export function factsLine(facts: CustomerFacts): string {
  const parts: string[] = [];
  if (facts.promisedDate !== null) parts.push(`Promised ${formatDay(facts.promisedDate)}`);
  if (facts.finishBefore !== null) parts.push(`was expected ${formatDay(facts.finishBefore)}`);
  parts.push(facts.finishAfter === null ? 'no new date yet' : `now expected ${formatDay(facts.finishAfter)}${facts.lateAfter === true ? ', later than promised' : ''}`);
  parts.push(`changed ${formatDay(facts.movedOn)}`);
  if (facts.reasonCategory !== null) parts.push(`kind of reason: ${REASON_CATEGORY_LABELS[facts.reasonCategory].toLowerCase()}`);
  return parts.join(' · ');
}

const SOURCE_WORDS: Readonly<Record<CustomerMessageView['draft']['source'], string>> = {
  template: 'The plain draft, not saved yet.',
  rovo: 'Drafted by Rovo.',
  lead: 'Edited by a desk lead.',
};

export const MESSAGE_WORDS = {
  intro: 'Tell the customer early. The draft may use only their own dates and the kind of reason: never other requests, reviewers or your written reason.',
  rovoWaiting: "Rovo saves its draft here. When Rovo says it has saved it, press Load Rovo's draft.",
  confirmTitle: 'Send this to the customer?',
  confirm: "It is posted on this request as a public comment from you, so the customer sees it. It can't be taken back from here.",
  problemsTitle: 'Change this before it can be sent',
  outOfDate: 'A newer decision has moved this request since, so this message is out of date. The message for the newest decision is the one to send.',
  // No absolute promise (Astra's third review, 8.3): say what a retry does.
  unsure: "It may not have been sent: Honest Queue couldn't confirm. Press Send now again. Before posting again, Honest Queue looks for this message on the request, and stops if it can't read every comment.",
  sendingElsewhere: 'Another send of this message is in progress. Check back in a minute.',
  replaced: "Rovo's draft replaced the draft you edited. Keep Rovo's, or put yours back.",
  setAside: "The plan changed after your draft was written, so it was set aside and the draft below has today's dates. You can put yours back, but check its dates first.",
  changedTitle: 'The plan has changed since this decision',
  sample: 'This request is on the sample desk. Its dates are pinned to the sample\'s day, and the draft says so.',
} as const;

export const MessageSection = ({
  requestId,
  decisionId,
  rovoEnabled,
  openRovo,
}: {
  requestId: RequestId;
  decisionId: string;
  rovoEnabled: boolean;
  openRovo: (prompt: string) => unknown;
}) => {
  const backend = useBackend();
  const { state, reload } = useResolver('getCustomerMessage', { requestId, decisionId });
  /** The newest view the server gave after a save, a send or a load; wins over the first load. */
  const [latest, setLatest] = useState<CustomerMessageView | null>(null);
  /** What the box shows when drawn, and a counter that redraws it (boxes keep what is typed themselves). */
  const [box, setBox] = useState<{ text: string | null; draw: number }>({ text: null, draw: 0 });
  /** What has been typed since the box was last drawn; `null` when nothing was. */
  const [typed, setTyped] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[] | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [askedRovo, setAskedRovo] = useState(false);

  const loaded = state.status === 'ok' ? state.data : null;
  const view = latest ?? loaded;

  if (view === null) {
    if (state.status === 'loading') return <Loading surface="request" label="Loading the message to the customer…" />;
    if (state.status === 'error') {
      // No message for this decision and request: nothing to show.
      if (state.error.code === 'NOT_FOUND') return null;
      return (
        <Stack space="space.050">
          <Text color="color.text.danger">{state.error.message || "The message to the customer couldn't be loaded."}</Text>
          <Button appearance="subtle" onClick={reload}>
            Try again
          </Button>
        </Stack>
      );
    }
    return null;
  }

  /** Shows a view the server gave, and draws the box afresh with its draft. */
  const adopt = (next: CustomerMessageView) => {
    setLatest(next);
    setBox((previous) => ({ text: null, draw: previous.draw + 1 }));
    setTyped(null);
    setProblems(null);
  };
  const current = typed ?? box.text ?? view.draft.text;

  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setNotice(null);
    try {
      await work();
    } catch {
      setNotice(MESSAGE_WORDS.unsure);
    } finally {
      setBusy(false);
    }
  };

  const saveText = (text: string) =>
    run(async () => {
      // The facts the lead read go with the text: if the plan changed since, the server keeps the words aside and gives a new draft.
      const result = await backend.invoke('saveCustomerMessage', { requestId, decisionId, text, ...(view.factsKey === undefined ? {} : { factsKey: view.factsKey }) });
      if (result.ok) return adopt(result.data);
      if (result.error.code === 'STALE' && result.error.details) return adopt((result.error.details as CustomerMessageStale).view);
      setNotice(result.error.message || "The draft couldn't be saved. Try again.");
    });
  const save = () => saveText(current);

  const loadSaved = () =>
    run(async () => {
      const result = await backend.invoke('getCustomerMessage', { requestId, decisionId });
      if (result.ok) return adopt(result.data);
      setNotice(result.error.message || "The draft couldn't be loaded. Try again.");
    });

  const send = () =>
    run(async () => {
      setConfirming(false);
      // The facts the lead read go with the text: if the plan changed since, the server refuses and gives a new draft.
      const result = await backend.invoke('sendCustomerMessage', { requestId, decisionId, text: current, ...(view.factsKey === undefined ? {} : { factsKey: view.factsKey }) });
      if (result.ok) {
        adopt(result.data);
        if (result.data.send.state === 'sending') setNotice(MESSAGE_WORDS.sendingElsewhere);
        return;
      }
      const { error } = result;
      if (error.code === 'STALE' && error.details) return adopt((error.details as CustomerMessageStale).view);
      if (error.code === 'INVALID_INPUT' && error.details) return setProblems((error.details as CustomerMessageProblems).problems);
      // A failure Jira explained is definite; one with no words may have been sent with the reply lost.
      setNotice(error.code === 'FAILED' && !error.message ? MESSAGE_WORDS.unsure : `${error.message} You can try again: before posting, Honest Queue looks for this message on the request.`);
    });

  const askRovo = async () => {
    setNotice(null);
    try {
      await openRovo(view.rovoPrompt);
      setAskedRovo(true);
    } catch {
      setNotice(ROVO_DID_NOT_OPEN);
    }
  };

  const heading = (
    <Heading as="h3" size="small">
      Message to the customer
    </Heading>
  );

  if (view.send.state === 'sent') {
    const sentOn = view.send.sentAt === null ? null : dayIn(view.send.sentAt, view.timeZone);
    return (
      <Stack space="space.100">
        {heading}
        <Announce><SectionMessage appearance="success" title="Sent to the customer">
          <Text>{`Sent${sentOn === null ? '' : ` ${sentOn}`}${view.send.sentByName === null ? '' : ` by ${view.send.sentByName}`}, as a public comment on this request.`}</Text>
          {view.send.sentText !== null && <Text>{view.send.sentText}</Text>}
        </SectionMessage></Announce>
      </Stack>
    );
  }

  if (!view.current) {
    return (
      <Stack space="space.100">
        {heading}
        <SectionMessage appearance="information">
          <Text>{typeof view.whyNotCurrent === 'string' ? view.whyNotCurrent : MESSAGE_WORDS.outOfDate}</Text>
        </SectionMessage>
      </Stack>
    );
  }

  const shownProblems = problems ?? view.problems;
  const length = current.length;
  const savedOn = view.draft.savedAt === null ? '' : ` Saved ${dayIn(view.draft.savedAt, view.timeZone)}.`;
  return (
    <Stack space="space.100">
      {heading}
      <Text color="color.text.subtle">{MESSAGE_WORDS.intro}</Text>
      {view.sample === true && (
        <SectionMessage appearance="information">
          <Text>{MESSAGE_WORDS.sample}</Text>
        </SectionMessage>
      )}
      {typeof view.changedSince === 'string' && (
        <SectionMessage appearance="warning" title={MESSAGE_WORDS.changedTitle}>
          <Text>{view.changedSince}</Text>
        </SectionMessage>
      )}
      <Text>{factsLine(view.facts)}</Text>
      {rovoEnabled && (
        <Inline space="space.100">
          <Button appearance="rovo" isDisabled={busy} onClick={() => void askRovo()}>
            Draft with Rovo
          </Button>
          {askedRovo && (
            <Button appearance="subtle" isDisabled={busy} onClick={() => void loadSaved()}>
              {"Load Rovo's draft"}
            </Button>
          )}
        </Inline>
      )}
      {askedRovo && <Text color="color.text.subtle">{MESSAGE_WORDS.rovoWaiting}</Text>}
      <Text size="small" color="color.text.subtle">{`${SOURCE_WORDS[view.draft.source]}${savedOn}`}</Text>
      {view.replacedLeadDraft !== null && (
        <SectionMessage appearance="information">
          <Text>{view.replacedLeadDraft.why === 'plan-changed' ? MESSAGE_WORDS.setAside : MESSAGE_WORDS.replaced}</Text>
          <Button appearance="subtle" isDisabled={busy} onClick={() => view.replacedLeadDraft !== null && void saveText(view.replacedLeadDraft.text)}>
            Put my draft back
          </Button>
        </SectionMessage>
      )}
      <Label labelFor="hq-customer-message">Message</Label>
      <TextArea
        key={`draft-${box.draw}`}
        id="hq-customer-message"
        defaultValue={box.text ?? view.draft.text}
        onChange={(event: { target: { value?: unknown } }) => setTyped(typeof event.target.value === 'string' ? event.target.value : '')}
      />
      <Text size="small" color={length > CUSTOMER_MESSAGE_MAX ? 'color.text.danger' : 'color.text.subtle'}>
        {`${length} of ${CUSTOMER_MESSAGE_MAX} characters`}
      </Text>
      {shownProblems.length > 0 && (
        <SectionMessage appearance="warning" title={MESSAGE_WORDS.problemsTitle}>
          {shownProblems.map((problem) => (
            <Text key={problem}>{problem}</Text>
          ))}
        </SectionMessage>
      )}
      {notice !== null && <Text color="color.text.danger">{notice}</Text>}
      <Text size="small" color="color.text.subtle">{CHECK_IS_BEST_EFFORT}</Text>
      {confirming ? (
        <SectionMessage appearance="information" title={MESSAGE_WORDS.confirmTitle}>
          <Text>{MESSAGE_WORDS.confirm}</Text>
          <Inline space="space.100">
            <Button appearance="primary" isDisabled={busy} onClick={() => void send()}>
              Send now
            </Button>
            <Button appearance="subtle" isDisabled={busy} onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </Inline>
        </SectionMessage>
      ) : (
        <Inline space="space.100">
          <Button appearance="primary" isDisabled={busy || current.trim() === ''} onClick={() => setConfirming(true)}>
            Send to the customer
          </Button>
          <Button isDisabled={busy} onClick={() => void save()}>
            Save draft
          </Button>
          <Button
            appearance="subtle"
            isDisabled={busy}
            onClick={() => {
              setBox((previous) => ({ text: view.template, draw: previous.draw + 1 }));
              setTyped(null);
              setProblems(null);
            }}
          >
            Use the plain draft
          </Button>
        </Inline>
      )}
    </Stack>
  );
};
