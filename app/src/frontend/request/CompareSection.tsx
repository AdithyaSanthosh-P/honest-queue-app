/**
 * Compare offers and accept one (plan T-306, architecture §5 Flow A).
 *
 *  - "Compare offers" asks once; each offer shows the rush request's date, every request that
 *    moves (press one to see why, under that offer), and what the claim doesn't cover.
 *  - "Choose this offer" opens the reason form. Accept sends one `retryId` per choice and keeps
 *    it until the server gives a definite answer, so a repeated press records once.
 *  - `STALE` never saves: the trade-off as it stands now replaces the old one, with what changed,
 *    the same offer still chosen and the reason kept, so the lead checks and accepts again.
 *  - "Try a calendar change" (Astra final review, A1 and B1) compares again with one what-if edit.
 *    That preview is a simulation only: Accept is hidden while it is shown (the server refuses it
 *    too), and "Use recorded calendar" brings back the real comparison.
 */
import React, { useCallback, useRef, useState } from 'react';
import { Box, Button, Heading, Inline, Label, Lozenge, SectionMessage, Select, Stack, Text, TextArea, xcss } from '@forge/react';
import {
  describeMissing,
  ERROR_MEANINGS,
  formatDay,
  groupSameOffers,
  REASON_CATEGORIES,
  REASON_CATEGORY_LABELS,
  REASON_MAX_LENGTH,
  type AcceptStaleDetails,
  type ComparePreview,
  type DecisionRecord,
  type IncompleteDetails,
  type OfferGroup,
  type ReasonCategory,
  type RequestId,
  type StaleChange,
  type WhatIfEdit,
  isSimulation,
} from '../../../shared';
import { Announce, useBackend } from '../shared';
import { HowItDecides } from '../shared/HowItDecides';
import { DateExplanationView } from '../grid/DateExplanation';
import { SimulationBanner, WhatIfSection, type Simulation } from './WhatIfSection';
import {
  caveatWords,
  compareAnnouncement,
  fairestWords,
  groupBadges,
  groupHeading,
  groupReasons,
  impactWords,
  offerCounts,
  rushWords,
  sideBySide,
  staleChangeWords,
  type SideColumn,
} from './words';

/** A new ID for one choice (this preview, this offer, this reason). */
export function newRetryId(): string {
  const random = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID;
  return random ? random.call((globalThis as { crypto: unknown }).crypto) : `retry-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

interface Draft {
  reason: string;
  category: ReasonCategory | null;
}

type Notice = { kind: 'stale'; changes: StaleChange[] } | { kind: 'failed'; message: string };

/** How an accept can end without a new decision, for the panel to show after it reloads. */
export type Settled = { kind: 'already-decided'; decision: DecisionRecord } | { kind: 'unavailable' };

/** A reply that never came may still have been recorded (review). */
export const UNSURE_WORDS = "Couldn't tell whether this was recorded. Press Accept again; it will be recorded only once.";

/** Where a "Why?" was pressed: in the side-by-side or in an offer card, so its answer opens right there. */
type ExplainAt = 'side' | 'card';

/** A date opened up: which request, under which offer, and where it was pressed. */
interface Explaining {
  request: RequestId;
  offerId: string;
  at: ExplainAt;
}

/** The opened explanation, when it belongs exactly here; nothing otherwise. */
type ExplainSlot = (request: RequestId, offerId: string, at: ExplainAt) => React.ReactNode;

const columnStyle = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'border.radius.200',
});

/**
 * The side-by-side that comes first (final review, section 6, A2): one column per place, with the
 * rush request's finish against its own date, each request that becomes late, how many others move
 * and how many existing promises are missed. The columns sit in a row that wraps, so in the narrow
 * Jira request panel they stack one under the other.
 */
const SideBySide = ({
  columns,
  openMoves,
  onToggleMoves,
  onExplain,
  slot,
}: {
  columns: SideColumn[];
  openMoves: string | null;
  onToggleMoves: (offerId: string) => void;
  onExplain: (request: RequestId, offerId: string) => void;
  slot: ExplainSlot;
}) => (
  <Inline space="space.150" shouldWrap alignBlock="start">
    {columns.map((column) => (
      <Box key={column.offerId} padding="space.150" xcss={columnStyle}>
        <Stack space="space.075">
          <Text weight="semibold">{column.title}</Text>
          {column.qualifies !== '' && (
            <Text size="small" color="color.text.subtle">
              {column.qualifies}
            </Text>
          )}
          <Text>{column.rush}</Text>
          {column.late.map((row) => (
            <Stack key={row.request} space="space.050">
              <Inline space="space.100" alignBlock="center" shouldWrap>
                {row.newlyLate && <Lozenge appearance="removed">Late</Lozenge>}
                <Text>{row.text}</Text>
                {row.newlyLate && row.finish !== null && (
                  <Button appearance="subtle" spacing="compact" onClick={() => onExplain(row.request, column.offerId)}>
                    {`Why ${formatDay(row.finish)}?`}
                  </Button>
                )}
              </Inline>
              {slot(row.request, column.offerId, 'side')}
            </Stack>
          ))}
          <Text>{`Other requests that move: ${column.moved}`}</Text>
          <Text weight={column.missed > 0 ? 'semibold' : undefined}>{`Existing promises newly missed: ${column.missed}`}</Text>
          {column.stillMoving.length > 0 && (
            <Button appearance="subtle" spacing="compact" onClick={() => onToggleMoves(column.offerId)}>
              {openMoves === column.offerId ? 'Hide who moves' : 'See who still moves'}
            </Button>
          )}
          {openMoves === column.offerId &&
            column.stillMoving.map((line) => (
              <Text key={line.request} size="small">
                {line.text}
              </Text>
            ))}
        </Stack>
      </Box>
    ))}
  </Inline>
);

const OfferCard = ({
  preview,
  group,
  rushKey,
  chosen,
  canChoose,
  simulation,
  onChoose,
  onExplain,
  slot,
}: {
  preview: ComparePreview;
  /** One offer, or several with the same result shown as one (final review, 6, A2). */
  group: OfferGroup;
  rushKey: string;
  chosen: boolean;
  canChoose: boolean;
  /** A preview with a what-if change: shown to compare, never to choose. */
  simulation: boolean;
  onChoose: () => void;
  /** Opens a date as it would be under this offer. */
  onExplain: (request: RequestId) => void;
  /** The explanation opened in this card, right under the line it belongs to. */
  slot: ExplainSlot;
}) => {
  const offer = group.offer;
  const caveats = caveatWords(offer.caveats, preview.names);
  const reasons = groupReasons(group, preview.names);
  // On its own, the fairest offer says how it was found; merged, the reasons below say it.
  const fairest = reasons.length === 0 ? fairestWords(offer, preview.names) : '';
  return (
    <SectionMessage appearance={chosen ? 'discovery' : offer.newlyLate.length > 0 ? 'warning' : 'information'} title={groupHeading(group, preview.names)}>
      <Stack space="space.100">
        <Inline space="space.100" alignBlock="center">
          {groupBadges(group, preview.names.requests[preview.rushRequestId]?.title).map((badge) => (
            <Lozenge key={badge.text} appearance={badge.appearance}>
              {badge.text}
            </Lozenge>
          ))}
        </Inline>
        {reasons.map((line) => (
          <Text key={line}>{line}</Text>
        ))}
        <Text>{rushWords(offer, rushKey)}</Text>
        {slot(preview.rushRequestId, offer.offerId, 'card')}
        <Text weight="semibold">{offerCounts(offer)}</Text>
        {fairest !== '' && <Text>{fairest}</Text>}
        {offer.impacts.map((impact) => (
          <Stack key={impact.request} space="space.050">
            <Inline space="space.100" alignBlock="center">
              {impact.newlyLate && <Lozenge appearance="removed">Newly late</Lozenge>}
              <Text>{impactWords(impact, preview.names)}</Text>
              <Button appearance="subtle" spacing="compact" onClick={() => onExplain(impact.request)}>
                {`Why ${preview.names.requests[impact.request]?.key || 'this date'}?`}
              </Button>
            </Inline>
            {slot(impact.request, offer.offerId, 'card')}
          </Stack>
        ))}
        {caveats !== '' && (
          <Text size="small" color="color.text.subtle">
            {caveats}
          </Text>
        )}
        {offer.outcome !== 'not-possible' && (
          <Inline space="space.100">
            {offer.rush !== null && (
              <Button appearance="subtle" onClick={() => onExplain(preview.rushRequestId)}>
                {`Why ${rushKey}'s date?`}
              </Button>
            )}
            {!simulation && (
              <Button appearance={chosen ? 'primary' : 'default'} isDisabled={!canChoose || chosen} onClick={onChoose}>
                {chosen ? 'Chosen' : 'Choose this offer'}
              </Button>
            )}
          </Inline>
        )}
      </Stack>
    </SectionMessage>
  );
};

const AcceptForm = ({
  draft,
  onDraft,
  busy,
  error,
  onAccept,
  onCancel,
}: {
  draft: Draft;
  /** Changes part of the draft, on top of whatever it holds by then: key presses can outrun drawing. */
  onDraft: (change: Partial<Draft>) => void;
  busy: boolean;
  error: string | null;
  onAccept: () => void;
  onCancel: () => void;
}) => {
  const length = draft.reason.trim().length;
  const tooLong = length > REASON_MAX_LENGTH;
  const missing = draft.category === null || length === 0;
  const options = REASON_CATEGORIES.map((value) => ({ label: REASON_CATEGORY_LABELS[value], value }));
  return (
    <Stack space="space.100">
      <Text>Say why. The reason and its kind are recorded on this request and on every request this moves; the requester sees only the kind.</Text>
      <Label labelFor="hq-accept-category">Kind of reason</Label>
      <Select
        inputId="hq-accept-category"
        options={options}
        value={draft.category === null ? null : { label: REASON_CATEGORY_LABELS[draft.category], value: draft.category }}
        onChange={(option: { value: ReasonCategory } | null) => onDraft({ category: option?.value ?? null })}
      />
      <Label labelFor="hq-accept-reason">Reason</Label>
      <TextArea
        id="hq-accept-reason"
        defaultValue={draft.reason}
        onChange={(event: { target: { value?: unknown } }) => onDraft({ reason: typeof event.target.value === 'string' ? event.target.value : '' })}
      />
      <Text size="small" color={tooLong ? 'color.text.danger' : 'color.text.subtle'}>
        {`${length} of ${REASON_MAX_LENGTH} characters`}
      </Text>
      {missing && <Text color="color.text.subtle">Pick the kind of reason and write the reason, then accept.</Text>}
      {error !== null && <Text color="color.text.danger">{error}</Text>}
      <Inline space="space.100">
        <Button appearance="primary" isDisabled={busy || missing || tooLong} onClick={onAccept}>
          Accept
        </Button>
        <Button appearance="subtle" isDisabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </Inline>
    </Stack>
  );
};

export const CompareSection = ({
  requestId,
  rushKey,
  onAccepted,
  onSettled,
}: {
  requestId: RequestId;
  rushKey: string;
  /** After a decision is recorded: the panel reloads to show it. */
  onAccepted: (decision: DecisionRecord) => void;
  /** Someone already decided, or the request left the queue: the panel says so and reloads. */
  onSettled: (outcome: Settled) => void;
}) => {
  const backend = useBackend();
  const [preview, setPreview] = useState<ComparePreview | null>(null);
  /** The last comparison on the recorded inputs, shown alongside a preview (never accepted from). */
  const [recorded, setRecorded] = useState<ComparePreview | null>(null);
  const [chosen, setChosen] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>({ reason: '', category: null });
  const [notice, setNotice] = useState<Notice | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [incomplete, setIncomplete] = useState<IncompleteDetails | null>(null);
  /** A date opened up, under the offer it was pressed in, where it was pressed. */
  const [explaining, setExplaining] = useState<Explaining | null>(null);
  /** The side-by-side column whose "See who still moves" is open. */
  const [openMoves, setOpenMoves] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** What the simulation on screen assumes, in words; `null` on the recorded calendar. */
  const [simulation, setSimulation] = useState<Simulation | null>(null);
  const inFlight = useRef(false);
  /** The retry ID for the choice on screen, and what it was made for. */
  const retry = useRef<{ id: string; for: string } | null>(null);

  const once = useCallback(async (work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      await work();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }, []);

  /** Compares on the recorded inputs, or with what-if edits as a simulation only. */
  const run = (whatIf: WhatIfEdit[], trying: Simulation | null) =>
    once(async () => {
      setNotice(null);
      setIncomplete(null);
      setExplaining(null);
      setOpenMoves(null);
      const result = await backend.invoke('compareOffers', whatIf.length > 0 ? { requestId, whatIf } : { requestId });
      if (result.ok) {
        setPreview(result.data);
        // The comparison on the recorded inputs, kept while a preview shows, so the side-by-side can
        // still name who the recorded one made late (Astra's second review, 5.2).
        if (!isSimulation(result.data)) setRecorded(result.data);
        setSimulation(isSimulation(result.data) ? trying : null);
        setChosen(null);
        setFormError(null);
        return;
      }
      if (result.error.code === 'INCOMPLETE' && result.error.details !== undefined) setIncomplete(result.error.details as IncompleteDetails);
      else setNotice({ kind: 'failed', message: result.error.message || ERROR_MEANINGS[result.error.code] });
    });

  /** "Compare again" keeps the change being tried; "Use recorded calendar" drops it. */
  const compare = () => run(preview?.whatIf ?? [], simulation);
  const backToRecorded = () => run([], null);

  const accept = () =>
    once(async () => {
      // A simulation is never accepted: the server refuses it, and the screen doesn't offer it.
      if (preview === null || chosen === null || draft.category === null || isSimulation(preview)) return;
      const offer = preview.offers.find((candidate) => candidate.offerId === chosen);
      if (!offer) return;
      const reason = draft.reason.trim();
      const choice = JSON.stringify([preview.previewId, offer.offerId, offer.position, reason, draft.category]);
      if (retry.current?.for !== choice) retry.current = { id: newRetryId(), for: choice };
      const result = await backend.invoke('acceptOffer', {
        previewId: preview.previewId,
        offerId: offer.offerId,
        position: offer.position,
        reason,
        reasonCategory: draft.category,
        retryId: retry.current.id,
      });
      // A failure to reach the server is not an answer: keep the retry ID, so trying again can't record twice.
      // It may have been recorded with the reply lost, so say exactly that (review).
      if (!result.ok && result.error.code === 'FAILED') {
        setFormError(UNSURE_WORDS);
        return;
      }
      retry.current = null;
      if (result.ok) {
        // Nothing of the old comparison stays on screen to be pressed again (review).
        setPreview(null);
        setChosen(null);
        setDraft({ reason: '', category: null });
        setExplaining(null);
        setNotice(null);
        setFormError(null);
        onAccepted(result.data.decision);
        return;
      }
      const { error } = result;
      if (error.code === 'STALE' && error.details !== undefined) {
        const details = error.details as AcceptStaleDetails;
        setExplaining(null);
        setFormError(null);
        if (details.kind === 'changed') {
          // Keep the choice only if that offer still exists and is still possible (review).
          const still = details.comparison.offers.find((candidate) => candidate.offerId === details.chosenOfferId);
          setPreview(details.comparison);
          // The fresh comparison is the new "before" for any later preview (Astra's third review, 4.3).
          if (!isSimulation(details.comparison)) setRecorded(details.comparison);
          setChosen(still !== undefined && still.outcome !== 'not-possible' ? still.offerId : null);
          setNotice({ kind: 'stale', changes: details.changes });
        } else {
          setPreview(null);
          setChosen(null);
          onSettled(details.kind === 'already-decided' ? { kind: 'already-decided', decision: details.decision } : { kind: 'unavailable' });
        }
        return;
      }
      setFormError(`Not accepted: ${error.message || ERROR_MEANINGS[error.code]}`);
    });

  const names = preview?.names;
  const simulated = preview !== null && isSimulation(preview);
  const groups = preview === null ? [] : groupSameOffers(preview.offers);
  const columns = preview === null ? [] : sideBySide(preview, groups, simulated ? recorded : null);
  /** The opened explanation goes right under the outcome it belongs to, not after every card (final review, 6, A2). */
  const slot: ExplainSlot = (request, offerId, at) =>
    preview !== null && explaining !== null && explaining.request === request && explaining.offerId === offerId && explaining.at === at ? (
      <DateExplanationView
        key={`${preview.previewId}-${offerId}-${request}-${at}`}
        requestId={request}
        preview={{ previewId: preview.previewId, offerId }}
        surface="request"
        showClock={false}
        onClose={() => setExplaining(null)}
      />
    ) : null;
  return (
    <Stack space="space.150">
      <Inline space="space.100" alignBlock="center">
        <Button appearance={preview === null ? 'primary' : 'default'} isDisabled={busy} onClick={() => void compare()}>
          {preview === null ? 'Compare offers' : 'Compare again'}
        </Button>
      </Inline>
      <HowItDecides />
      {preview !== null && (
        <WhatIfSection
          deskId={preview.deskId}
          requestId={requestId}
          start={preview.effectiveDate}
          busy={busy}
          onTry={(edits, trying) => void run(edits, trying)}
        />
      )}

      {incomplete !== null && (
        <SectionMessage appearance="information" title="Fill these in before comparing">
          <Stack space="space.050">
            {incomplete.missing.map((missing, index) => (
              <Text key={`missing-${index}`}>{`${describeMissing(missing)}.`}</Text>
            ))}
          </Stack>
        </SectionMessage>
      )}
      {notice?.kind === 'failed' && <Announce urgent><SectionMessage appearance="error">{notice.message}</SectionMessage></Announce>}
      {notice?.kind === 'stale' && names !== undefined && (
        <SectionMessage appearance="warning" title="This changed since you compared, so nothing was saved">
          <Stack space="space.050">
            {notice.changes.map((change, index) => (
              <Text key={`change-${index}`}>{staleChangeWords(change, names)}</Text>
            ))}
            <Text>
              {chosen === null
                ? 'Here is the trade-off as it stands now. Choose an offer again.'
                : 'Here is the trade-off as it stands now, with your offer still chosen and your reason kept. Check it and accept again.'}
            </Text>
          </Stack>
        </SectionMessage>
      )}

      {preview !== null && (
        <Stack space="space.150">
          <Heading as="h3" size="small">
            {simulated ? 'Offers in this preview' : 'Offers'}
          </Heading>
          {simulated && <SimulationBanner simulation={simulation} busy={busy} onReset={() => void backToRecorded()} />}
          {/* A live region: a screen reader hears who would be newly late as soon as the comparison lands (accessibility pass). */}
          <Box role="status">
            <Text>{compareAnnouncement(groups.map((group) => group.offer), preview.names, simulated)}</Text>
          </Box>
          {columns.length > 0 && (
            <SideBySide
              columns={columns}
              openMoves={openMoves}
              onToggleMoves={(offerId) => setOpenMoves((open) => (open === offerId ? null : offerId))}
              onExplain={(request, offerId) => setExplaining({ request, offerId, at: 'side' })}
              slot={slot}
            />
          )}
          {groups.map((group) => (
            <OfferCard
              key={group.offer.offerId}
              preview={preview}
              group={group}
              rushKey={rushKey}
              // A stale reply can keep an offer that now shares a card and is not its lead offer (review).
              chosen={group.members.some((member) => member.offerId === chosen)}
              canChoose={!busy && !simulated}
              simulation={simulated}
              onChoose={() => {
                setChosen(group.offer.offerId);
                setFormError(null);
              }}
              onExplain={(request) => setExplaining({ request, offerId: group.offer.offerId, at: 'card' })}
              slot={slot}
            />
          ))}
          {chosen !== null && !simulated && (
            <AcceptForm
              draft={draft}
              onDraft={(change) => setDraft((current) => ({ ...current, ...change }))}
              busy={busy}
              error={formError}
              onAccept={() => void accept()}
              onCancel={() => {
                setChosen(null);
                setFormError(null);
              }}
            />
          )}
          <Text size="small" color="color.text.subtle">
            {preview.basis}
          </Text>
        </Stack>
      )}
    </Stack>
  );
};

