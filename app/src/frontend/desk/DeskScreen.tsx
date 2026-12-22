/**
 * The desk view (plan T-303): the queue in the app's order with each request's earliest finish,
 * promise and badges; drag to reorder; new requests waiting for a place, each with "Place it".
 * A lead can change the order; anyone else who can see the desk sees it read-only.
 *
 * Every write names the revision it was based on. If someone changed the desk meanwhile, nothing
 * is saved and the screen says so. A new order that makes someone newly miss a promise asks
 * for a reason first, showing who would move and how.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button,
  DynamicTable,
  EmptyState,
  Frame,
  Heading,
  Inline,
  Label,
  Lozenge,
  SectionMessage,
  SectionMessageAction,
  Select,
  Stack,
  Text,
  TextArea,
} from '@forge/react';
import {
  ERROR_MEANINGS,
  REASON_CATEGORIES,
  REASON_CATEGORY_LABELS,
  REASON_MAX_LENGTH,
  type DeskView,
  type ReasonCategory,
  type RequestId,
  type WouldMove,
} from '../../../shared';
import {
  Announce,
  AskRovoButton,
  ClockBanner,
  dateBadgeElements,
  dateBadges,
  DateBasis,
  EMPTY_WORDS,
  finishWords,
  moveWords,
  promisedWords,
  requestText,
  ResultView,
  rowDateFacts,
  useBackend,
  useResolver,
} from '../shared';
import { ExplanationModal } from '../grid/DateExplanation';
import { DayGridSection } from '../grid/DayGrid';
import { moveRow, type RankDrop } from './order';
import { deskStatus } from './status';
import { HowItDecides } from '../shared/HowItDecides';
import { useDragPreview } from './useDragPreview';

/** What the screen is telling the lead after a change, if anything. */
type Notice =
  | { kind: 'stale' }
  /** `error`: why the last try to keep this order failed; the form stays open with the lead's reason. */
  | { kind: 'needs-reason'; order: RequestId[]; wouldMove: WouldMove; error?: string }
  | { kind: 'place-would-move'; requestId: RequestId; wouldMove: WouldMove }
  | { kind: 'saved'; moved: number }
  | { kind: 'failed'; message: string };

const STALE_WORDS = 'Someone changed this desk while you were looking, so your change was not saved.';

/** Under an empty queue: where requests come from (design pass). */
export const EMPTY_DESK_HINT = 'Open requests in this service space appear here once the desk reads them from Jira. New ones wait for a place first.';

/** "DESK-102 Globex vendor contract" for a request ID, from the names that came with the view. */
function nameOf(view: DeskView, id: RequestId): string {
  const name = view.names.requests[id];
  return name === undefined ? 'A request' : requestText(name);
}

/** One line per request a change would move. */
const WouldMoveList = ({ view, wouldMove }: { view: DeskView; wouldMove: WouldMove }) => (
  <Stack space="space.050">
    {(wouldMove.impacts || []).map((impact) => (
      <Text key={impact.request}>{`${nameOf(view, impact.request)} ${moveWords(impact)}.`}</Text>
    ))}
  </Stack>
);

/** Asks why, before a new order that makes someone newly miss a promise is saved. */
/** What the lead has typed into the reason form; kept by the desk so a failed try doesn't lose it. */
interface ReasonDraft {
  reason: string;
  category: ReasonCategory | null;
}

const EMPTY_DRAFT: ReasonDraft = { reason: '', category: null };

const ReasonForm = ({
  view,
  wouldMove,
  error,
  draft,
  onDraft,
  draftKey,
  busy,
  onConfirm,
  onCancel,
}: {
  view: DeskView;
  wouldMove: WouldMove;
  error: string | undefined;
  draft: ReasonDraft;
  /** Changes part of the draft, on top of whatever it holds by then: key presses can outrun drawing. */
  onDraft: (change: Partial<ReasonDraft>) => void;
  /** Changes when the draft is cleared, so the reason box is drawn afresh and empty. */
  draftKey: number;
  busy: boolean;
  onConfirm: (reason: string, category: ReasonCategory) => void;
  onCancel: () => void;
}) => {
  const { reason, category } = draft;
  const tooLong = reason.length > REASON_MAX_LENGTH;
  const options = REASON_CATEGORIES.map((value) => ({ label: REASON_CATEGORY_LABELS[value], value }));
  const late = (wouldMove.newlyLate || []).length;
  return (
    <SectionMessage
      appearance="warning"
      title={late === 1 ? 'This order makes one request miss its promise' : `This order makes ${late} requests miss their promise`}
    >
      <Stack space="space.150">
        <WouldMoveList view={view} wouldMove={wouldMove} />
        <Text>To keep this order, say why. The reason is recorded on every request it moves.</Text>
        <Label labelFor="hq-reorder-category">Why this comes first</Label>
        <Select
          inputId="hq-reorder-category"
          options={options}
          value={category === null ? null : { label: REASON_CATEGORY_LABELS[category], value: category }}
          onChange={(option: { value: ReasonCategory } | null) => onDraft({ category: option?.value ?? null })}
        />
        <Label labelFor="hq-reorder-reason">Reason</Label>
        <TextArea
          key={draftKey}
          id="hq-reorder-reason"
          defaultValue={reason}
          onChange={(event: { target: { value?: unknown } }) => onDraft({ reason: typeof event.target.value === 'string' ? event.target.value : '' })}
        />
        <Text size="small" color={tooLong ? 'color.text.danger' : 'color.text.subtle'}>
          {`${reason.length} of ${REASON_MAX_LENGTH} characters`}
        </Text>
        {error !== undefined && <Text color="color.text.danger">{`Not saved: ${error}`}</Text>}
        <Inline space="space.100">
          <Button
            appearance="warning"
            isDisabled={busy || category === null || reason.trim() === '' || tooLong}
            onClick={() => category !== null && onConfirm(reason.trim(), category)}
          >
            Keep this order
          </Button>
          <Button appearance="subtle" isDisabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        </Inline>
      </Stack>
    </SectionMessage>
  );
};

const HEAD = {
  cells: [
    { key: 'place', content: 'Place' },
    { key: 'request', content: 'Request' },
    { key: 'finish', content: 'Earliest finish' },
    { key: 'promise', content: 'Promise' },
    { key: 'status', content: 'Status' },
  ],
};

/** For a desk lead, one more column: moving a row by keyboard, as a drag does (T-804). */
const LEAD_HEAD = { cells: [...HEAD.cells, { key: 'move', content: 'Move' }] };

/** The desk once it has loaded. Keeps its own copy, so a change shows at once. */
export const DeskBody = ({
  initial,
  reload,
  rovoEnabled,
  openRovo,
}: {
  initial: DeskView;
  reload: () => void;
  rovoEnabled: boolean;
  openRovo: (prompt: string) => void;
}) => {
  const backend = useBackend();
  const [view, setView] = useState(initial);
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<ReasonDraft>(EMPTY_DRAFT);
  const [draftKey, setDraftKey] = useState(0);
  const clearDraft = useCallback(() => {
    setDraft(EMPTY_DRAFT);
    setDraftKey((current) => current + 1);
  }, []);
  /** Moves when a drag doesn't save, so the table drops the order it drew and shows the saved one (T-006). */
  const [unsavedDrags, setUnsavedDrags] = useState(0);
  /** The request whose date is opened up (plan T-304), if any. */
  const [explaining, setExplaining] = useState<RequestId | null>(null);
  /** Set while a change is on its way, so a fast double click or drop sends it once. */
  const inFlight = useRef(false);
  useEffect(() => setView(initial), [initial]);

  /** Runs one change at a time; a second call while one is on its way is ignored. */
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

  const canAct = view.viewer.canAct;
  const queue = view.requests || [];
  const unplaced = view.unplaced || [];

  const reorder = useCallback(
    (order: RequestId[], reason?: string, reasonCategory?: ReasonCategory) =>
      once(async () => {
        const fromForm = reason !== undefined;
        const result = await backend.invoke('reorderRequests', {
          deskId: view.desk.deskId,
          expectedRevision: view.desk.revision,
          order,
          ...(fromForm ? { reason, reasonCategory } : {}),
        });
        if (result.ok) {
          setView(result.data.desk);
          clearDraft();
          const moved = result.data.decision?.impacts.length ?? 0;
          setNotice(moved > 0 ? { kind: 'saved', moved } : null);
          return;
        }
        // Not saved, whatever the reason: the table goes back to the saved order (T-006).
        setUnsavedDrags((count) => count + 1);
        const { error } = result;
        const message = error.message || ERROR_MEANINGS[error.code];
        const wouldMove = error.code === 'INVALID_INPUT' && error.details !== undefined ? (error.details as WouldMove) : null;
        if (error.code === 'STALE') setNotice({ kind: 'stale' });
        else if (fromForm) {
          // Keep the form and what the lead typed; say why inside it.
          setNotice((current) => ({
            kind: 'needs-reason',
            order,
            wouldMove: wouldMove ?? (current?.kind === 'needs-reason' ? current.wouldMove : { impacts: [], newlyLate: [] }),
            error: message,
          }));
        } else if (wouldMove !== null) {
          clearDraft();
          setNotice({ kind: 'needs-reason', order, wouldMove });
        } else setNotice({ kind: 'failed', message });
      }),
    [backend, clearDraft, once, view.desk.deskId, view.desk.revision],
  );

  const place = useCallback(
    (requestId: RequestId) =>
      once(async () => {
        const result = await backend.invoke('placeAtBottom', { deskId: view.desk.deskId, requestId });
        if (result.ok) {
          setView(result.data);
          setNotice(null);
          return;
        }
        const { error } = result;
        if (error.code === 'INVALID_INPUT' && error.details !== undefined) {
          setNotice({ kind: 'place-would-move', requestId, wouldMove: error.details as WouldMove });
        } else setNotice({ kind: 'failed', message: error.message || ERROR_MEANINGS[error.code] });
      }),
    [backend, once, view.desk.deskId],
  );

  const sync = useCallback(
    () =>
      once(async () => {
        const result = await backend.invoke('syncDesk', { deskId: view.desk.deskId });
        if (result.ok) {
          setView(result.data);
          setNotice(null);
        } else
          setNotice({
            kind: 'failed',
            message: `Couldn't read the requests from Jira just now. The desk shows what it last read. ${result.error.message || ERROR_MEANINGS[result.error.code]}`.trim(),
          });
      }),
    [backend, once, view.desk.deskId],
  );

  /** The reason form is open: other changes wait until it is kept or cancelled. */
  const formOpen = notice?.kind === 'needs-reason';

  const canMove = canAct && !busy && !formOpen && notice?.kind !== 'stale';
  // The live drag preview (wave 2, C): opt-in for leads; the table and its keyboard Move buttons stay the default.
  const [livePreview, setLivePreview] = useState(false);
  const preview = useDragPreview({ enabled: livePreview && canAct, view, onDrop: (order) => reorder(order) });
  /** Moves the row at `index` one place up (-1) or down (1), through the same path as a drag. */
  const step = (index: number, by: -1 | 1) => {
    const order = moveRow(
      queue.map((row) => row.requestId),
      { sourceIndex: index, destination: { index: index + by } },
    );
    if (order !== null) void reorder(order);
  };

  const rows = queue.map((row, index) => ({
    key: row.requestId,
    cells: [
      { key: 'place', content: <Text>{String(index + 1)}</Text> },
      { key: 'request', content: <Text>{requestText(row)}</Text> },
      {
        key: 'finish',
        // Pressing the date opens it up: the steps, who may do each, and every wait (T-304).
        content: (
          <Button appearance="subtle" spacing="compact" onClick={() => setExplaining(row.requestId)}>
            {finishWords(rowDateFacts(row))}
          </Button>
        ),
      },
      { key: 'promise', content: <Text>{promisedWords(row.promisedDate)}</Text> },
      {
        key: 'status',
        content: dateBadges(rowDateFacts(row)).length === 0 ? <Text>On time</Text> : dateBadgeElements(rowDateFacts(row)),
      },
      // Moving one place by keyboard, the same change as a drag (T-804). UI Kit elements only in a row.
      ...(canMove
        ? [
            {
              key: 'move',
              content: (
                <Inline space="space.050">
                  <Button spacing="compact" isDisabled={index === 0} onClick={() => step(index, -1)}>
                    Move up
                  </Button>
                  <Button spacing="compact" isDisabled={index === queue.length - 1} onClick={() => step(index, 1)}>
                    Move down
                  </Button>
                </Inline>
              ),
            },
          ]
        : []),
    ],
  }));

  return (
    <Stack space="space.200">
      <ClockBanner clock={view.desk.clock} />
      <Inline spread="space-between" alignBlock="center">
        <Heading as="h2" size="medium">
          {`${view.desk.projectName}: review desk`}
        </Heading>
        <AskRovoButton enabled={rovoEnabled} open={() => openRovo(`List the ${view.desk.projectKey} review desk.`)} />
      </Inline>
      {/* The desk at a glance: in the queue, late, without a date, waiting for a place (design pass). */}
      <Inline space="space.100" alignBlock="center">
        {deskStatus(view).map((badge) => (
          <Lozenge key={badge.text} appearance={badge.appearance}>
            {badge.text}
          </Lozenge>
        ))}
      </Inline>
      <HowItDecides />

      {view.desk.needsSync ? (
        <SectionMessage
          appearance="information"
          actions={formOpen ? undefined : <SectionMessageAction onClick={() => void sync()}>Read from Jira</SectionMessageAction>}
        >
          {formOpen
            ? 'Requests changed in Jira since this desk last read them. Keep or cancel the new order first.'
            : 'Requests changed in Jira since this desk last read them.'}
        </SectionMessage>
      ) : (
        // Always there (final review, section 4 #8): when the desk last read Jira, and a way to read it now.
        <Inline space="space.100" alignBlock="center">
          <Text>{view.desk.lastReadProblem ?? lastReadWords(view.desk.lastSyncedAt, view.desk.clock.timeZone)}</Text>
          <Button appearance="subtle" isDisabled={busy || formOpen} onClick={() => void sync()}>
            Read from Jira
          </Button>
        </Inline>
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
      {notice?.kind === 'failed' && <Announce urgent><SectionMessage appearance="error">{notice.message}</SectionMessage></Announce>}
      {notice?.kind === 'saved' && (
        <Announce><SectionMessage appearance="success">
          {notice.moved === 1
            ? 'Saved. The new order moved one date, and that is recorded on the request.'
            : `Saved. The new order moved ${notice.moved} dates, and that is recorded on each request.`}
        </SectionMessage></Announce>
      )}
      {notice?.kind === 'needs-reason' && (
        <ReasonForm
          view={view}
          wouldMove={notice.wouldMove}
          error={notice.error}
          draft={draft}
          onDraft={(change) => setDraft((current) => ({ ...current, ...change }))}
          draftKey={draftKey}
          busy={busy}
          onConfirm={(reason, category) => void reorder(notice.order, reason, category)}
          onCancel={() => {
            clearDraft();
            setNotice(null);
            setUnsavedDrags((count) => count + 1);
          }}
        />
      )}

      {unplaced.length > 0 && (
        <Stack space="space.100">
          <Heading as="h3" size="small">
            Waiting for a place
          </Heading>
          <Text color="color.text.subtle">
            {canAct
              ? 'Open it and press Compare offers to see whose promise would slip at each place, before you choose one.'
              : 'A desk lead opens it and presses Compare offers to see whose promise would slip at each place.'}
          </Text>
          {notice?.kind === 'place-would-move' && (
            <SectionMessage appearance="warning" title="Placing it at the bottom would move other dates">
              <Stack space="space.100">
                <WouldMoveList view={view} wouldMove={notice.wouldMove} />
                <Text>{`Open ${nameOf(view, notice.requestId)} and compare offers to choose its place.`}</Text>
              </Stack>
            </SectionMessage>
          )}
          {unplaced.map((row) => (
            <Inline key={row.requestId} space="space.150" alignBlock="center">
              <Text>{requestText(row)}</Text>
              {canAct && (
                <Button isDisabled={busy || formOpen} onClick={() => void place(row.requestId)}>
                  Place it
                </Button>
              )}
            </Inline>
          ))}
        </Stack>
      )}

      {canAct && queue.length > 1 && (
        <Inline space="space.100" alignBlock="center">
          <Button appearance="subtle" isDisabled={busy} onClick={() => setLivePreview((on) => !on)}>
            {livePreview ? 'Back to the table' : 'Drag with live preview'}
          </Button>
          {!livePreview && <Text size="small" color="color.text.subtle">See every date change while you drag, before you drop.</Text>}
        </Inline>
      )}
      {livePreview && canAct ? (
        <Stack space="space.100">
          {preview.kind === 'out-of-step' && (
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
              The desk changed since this page loaded. Show the latest to drag the queue as it is now.
            </SectionMessage>
          )}
          {preview.kind === 'failed' && <SectionMessage appearance="error">{preview.message}</SectionMessage>}
          {/* Full width: left to size itself the Frame grew to its widest row and the dates fell off
              the page (demo site, 14 Dec). Height still follows the content. */}
          <Frame resource="drag-preview" width="100%" />
        </Stack>
      ) : (
        <DynamicTable
          key={`queue-${view.desk.revision}-${unsavedDrags}`}
          label="Requests in this desk's queue, in order"
          head={canMove ? LEAD_HEAD : HEAD}
          rows={rows}
          isRankable={canMove}
          isLoading={busy}
          onRankEnd={(drop: RankDrop) => {
            const order = moveRow(
              queue.map((row) => row.requestId),
              drop,
            );
            if (order !== null) void reorder(order);
          }}
          // UI Kit's own EmptyState: our components can't sit in a prop slot on a site (T-006).
          emptyView={<EmptyState header={EMPTY_WORDS.desk} description={EMPTY_DESK_HINT} />}
        />
      )}
      <DateBasis />
      <Text size="small" color="color.text.subtle">Choose a date to see why it is that day.</Text>
      {!canAct && <Text color="color.text.subtle">Only a desk lead can change the order.</Text>}

      {/* Opens over the page, where the lead pressed, with the desk's own banner shown once (review). */}
      <ExplanationModal
        key={`${explaining ?? ''}-${view.desk.revision}`}
        requestId={explaining}
        onClose={() => setExplaining(null)}
        expectedRevision={view.desk.revision}
        onShowLatest={() => {
          setExplaining(null);
          setNotice(null);
          reload();
        }}
        showClock={false}
      />

      <Stack space="space.100">
        <Heading as="h3" size="small">
          Reviewers by day
        </Heading>
        <DayGridSection
          deskId={view.desk.deskId}
          onOpen={setExplaining}
          revision={view.desk.revision}
          onShowLatest={() => {
            setNotice(null);
            reload();
          }}
        />
      </Stack>
    </Stack>
  );
};

/** While the desk loads: the table's frame with its own loading overlay (§9: skeleton rows). */
export const DeskSkeleton = () => (
  <DynamicTable label="Loading the desk" head={HEAD} rows={[]} isLoading emptyView={<Text>Loading the desk…</Text>} />
);

/** The whole desk view for one service space: loading, every §9 state, then the desk. */
export const DeskScreen = ({
  projectId,
  rovoEnabled,
  openRovo,
}: {
  projectId: string;
  rovoEnabled: boolean;
  openRovo: (prompt: string) => void;
}) => {
  const { state, reload } = useResolver('getDesk', { projectId });
  if (state.status === 'loading') return <DeskSkeleton />;
  return (
    <ResultView state={state} surface="desk" onRetry={reload}>
      {(view: DeskView) => <DeskBody initial={view} reload={reload} rovoEnabled={rovoEnabled} openRovo={openRovo} />}
    </ResultView>
  );
};

/** When the desk last read its requests from Jira, in the desk's own time zone. */
export function lastReadWords(at: string | null, timeZone?: string): string {
  if (at === null) return "This desk hasn't read its requests from Jira yet.";
  const when = new Date(at);
  if (Number.isNaN(when.getTime())) return 'Last read from Jira: time not known.';
  try {
    const words = new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: timeZone ?? 'UTC' }).format(when);
    return `Last read from Jira: ${words}.`;
  } catch {
    return `Last read from Jira: ${at.slice(0, 16).replace('T', ' ')} UTC.`;
  }
}
