/**
 * Plain words for the request panel (plan T-306): offers, what moves, what changed since a
 * comparison, the decision record and where it has been copied. Built on the shared wording, so
 * the panel, the internal note and the tools say the same thing. No Forge imports.
 */
import {
  describePlacement,
  fairestDetail,
  fairestHeadline,
  formatDay,
  ordinal,
  REASON_CATEGORY_LABELS,
  type ComparePreview,
  type DecisionImpact,
  type OfferGroup,
  type DecisionRecord,
  type Impact,
  type IsoDate,
  type MirrorStatus,
  type NameDirectory,
  type OfferView,
  type ReasonCategory,
  type RequestId,
  type StaleChange,
  type StepView,
} from '../../../shared';
import { moveWords, requestInSentence, requestText } from '../shared';

const keyOf = (names: NameDirectory, id: RequestId): string => names.requests[id]?.key || 'another request';
/** "Globex - Data sharing agreement (DESK-102)": the name first, so a reader knows it at a glance (final review, 4).
 *  A request the reader can't open comes masked with an empty key: show its masked title alone. */
export const nameOf = (names: NameDirectory, id: RequestId): string => {
  const request = names.requests[id];
  if (request === undefined) return 'another request';
  const title = request.title.trim();
  if (request.key === '') return title || 'another request';
  return title === '' ? request.key : `${title} (${request.key})`;
};
const plural = (count: number, one: string, many: string): string => (count === 1 ? one : many.replace('#', String(count)));

const PLACE_WORDS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'];
/** Place 0 is "first", 2 is "third"; past the tenth, "11th". */
export const placeWord = (position: number): string => PLACE_WORDS[position] ?? ordinal(position + 1);
const COUNT_WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
/** 1 is "one", 4 is "four"; past ten, the figure. */
const countWord = (count: number): string => COUNT_WORDS[count] ?? String(count);
const capital = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/**
 * A short name for the request on its own panel: "Acquisition NDA (DESK-119)" for "RUSH: CEO
 * office - Acquisition NDA", the part after the last dash. A request the reader can't open keeps
 * its masked title, lower case inside a sentence ("a request you can't open").
 */
function shortName(request: { key: string; title: string } | undefined): string {
  if (request === undefined) return 'this request';
  const title = request.title.trim();
  if (request.key === '') return title === '' ? 'another request' : title.charAt(0).toLowerCase() + title.slice(1);
  const tail = title.split(' - ').at(-1)?.trim() ?? '';
  return tail === '' ? request.key : `${tail} (${request.key})`;
}

function joinWords(parts: readonly string[]): string {
  if (parts.length <= 1) return parts.join('');
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

// ---------------------------------------------------------------- steps

/** "Step 1. Legal, 2 days, Maya only" / "Step 2. Privacy, 1 of 3 days left, started by Noor". */
export function stepWords(step: StepView, names: NameDirectory): string {
  const team = step.team === null ? 'No team yet' : (names.teams[step.team] ?? 'A team no longer on the desk');
  const parts = [team];
  if (step.daysTotal === null) parts.push('no size yet');
  else if (step.daysRemaining !== null && step.daysRemaining !== step.daysTotal) {
    parts.push(`${step.daysRemaining} of ${plural(step.daysTotal, '1 day', '# days')} left`);
  } else parts.push(plural(step.daysTotal, '1 day', '# days'));
  if (step.owner !== null) parts.push(`started by ${names.reviewers[step.owner] ?? 'someone'}`);
  else if (step.reviewer !== null) parts.push(`${names.reviewers[step.reviewer] ?? 'Someone'} only`);
  return `Step ${step.index + 1}. ${parts.join(', ')}`;
}

// ---------------------------------------------------------------- offers

/** "At the top of the queue", and the plain "No place keeps every promise" when there is none. */
export function offerHeading(offer: OfferView, names: NameDirectory): string {
  if (offer.outcome === 'not-possible') return offer.searched === undefined ? 'No place keeps every promise' : `No place found in the ${offer.searched.checked} checked`;
  if (offer.outcome === 'placed' && offer.position !== null && offer.placement.kind === 'no-new-missed-promises') {
    return `At place ${offer.position + 1}: the highest where nobody newly misses a promise`;
  }
  if (offer.outcome === 'placed' && offer.position !== null && offer.placement.kind === 'fairest') {
    return fairestHeadline(offer.position, offer.newlyLate.length, offer.fairest?.dependsOn.length ?? 0, offer.fairest);
  }
  return describePlacement(offer.placement, names);
}

/** For the fairest offer: how many places were tried and what the winner costs. Empty for any other offer. */
export function fairestWords(offer: OfferView, names: NameDirectory): string {
  return offer.fairest === undefined ? '' : fairestDetail(offer.fairest, names);
}

/**
 * What a preview with a calendar change is, everywhere it shows. Not "nothing is saved": the
 * preview itself is stored; the calendar and the estimates are not changed (Astra's second review, 8).
 */
export const PREVIEW_ONLY_DETAIL = 'Your calendar and estimates are unchanged. You cannot accept a preview.';
export const PREVIEW_ONLY_WORDS = `Preview only. ${PREVIEW_ONLY_DETAIL}`;

/**
 * One line that sums a comparison up for a screen reader (accessibility pass): "4 offers compared.
 * Newly late: At the top of the queue, DESK-102." or "... No offer makes anyone newly late."
 */
export function compareAnnouncement(offers: readonly OfferView[], names: NameDirectory, simulated = false): string {
  const count = offers.length === 1 ? '1 offer compared.' : `${offers.length} offers compared.`;
  const late = offers.filter((offer) => offer.newlyLate.length > 0);
  // The short name of each place ("At the fairest place"), not the card's whole headline.
  const result =
    late.length === 0
      ? `${count} No offer makes anyone newly late.`
      : `${count} Newly late: ${late.map((offer) => `${describePlacement(offer.placement, names)}, ${offer.newlyLate.map((id) => nameOf(names, id)).join(' and ')}`).join('; ')}.`;
  // A preview with a calendar change is said to be one first, so a screen reader never hears it as the real comparison.
  return simulated ? `${PREVIEW_ONLY_WORDS} ${result}` : result;
}

/** The rush request's own date under one offer. */
export function rushWords(offer: OfferView, rushKey: string): string {
  if (offer.outcome === 'not-possible') {
    return offer.searched === undefined
      ? `Every place for ${rushKey} makes someone miss a promise.`
      : `Each of the first ${offer.searched.checked} of ${offer.searched.total} places for ${rushKey} makes someone miss a promise; there was no time to check the rest.`;
  }
  if (offer.outcome === 'deferred' || offer.rush === null) return `${rushKey} is not taken now and waits for a place.`;
  const promise = offer.rush.promisedDate === null ? '' : `, promised ${formatDay(offer.rush.promisedDate)}`;
  return offer.rush.earliestFinish === null
    ? `${rushKey} would have no date yet${promise}.`
    : `${rushKey} would finish ${formatDay(offer.rush.earliestFinish)}${promise}${offer.rush.late ? ', late' : ''}.`;
}

/** "Moves 3 requests. 1 would newly miss its promise." / "Moves nobody." */
export function offerCounts(offer: OfferView): string {
  if (offer.impacts.length === 0) return 'Moves nobody.';
  const moved = plural(offer.impacts.length, 'Moves 1 request.', 'Moves # requests.');
  if (offer.newlyLate.length === 0) return `${moved} Nobody newly misses a promise.`;
  return `${moved} ${plural(offer.newlyLate.length, '1 would newly miss its promise.', '# would newly miss their promise.')}`;
}

/** "Globex - Data sharing agreement (DESK-102) would finish Thu 7 Jan instead of Tue 5 Jan, after its promised Wed 6 Jan." */
export function impactWords(impact: Impact, names: NameDirectory): string {
  return `${nameOf(names, impact.request)} ${moveWords(impact)}.`;
}

/** What the "who becomes late" claim doesn't cover, or empty when it covers everything. */
export function caveatWords(caveats: OfferView['caveats'], names: NameDirectory): string {
  const parts: string[] = [];
  if (caveats.noDate.length > 0) {
    parts.push(`${joinWords(caveats.noDate.map((id) => keyOf(names, id)))} ${caveats.noDate.length === 1 ? 'has' : 'have'} no date`);
  }
  if (caveats.uncertain.length > 0) {
    parts.push(`${joinWords(caveats.uncertain.map((id) => keyOf(names, id)))} could change`);
  }
  return parts.length === 0 ? '' : `Not covered by this: ${parts.join('; ')}.`;
}

// ---------------------------------------------------------------- offers shown as one (final review, 6, A2)

/** Why one offer's place qualifies, as a phrase inside a sentence. */
function reasonPhrase(offer: OfferView, names: NameDirectory): string {
  switch (offer.placement.kind) {
    case 'top':
      return 'the top of the queue';
    case 'no-new-missed-promises':
      return 'the highest place where nobody newly misses a promise';
    case 'fairest':
      // A search cut short by its time limit never claims more than the places it checked.
      return offer.fairest !== undefined && offer.fairest.checked < offer.fairest.total ? `the fairest of the ${offer.fairest.checked} places checked` : 'the fairest place';
    default: {
      const where = describePlacement(offer.placement, names);
      return where.charAt(0).toLowerCase() + where.slice(1);
    }
  }
}

/** The card's heading: the offer's own, or for offers merged into one, the place and every reason it qualifies. */
export function groupHeading(group: OfferGroup, names: NameDirectory): string {
  if (group.members.length === 1 || group.offer.position === null) return offerHeading(group.offer, names);
  if (group.offer.position === 0) return `At the top of the queue, which is also ${joinWords(group.members.filter((offer) => offer.placement.kind !== 'top').map((offer) => reasonPhrase(offer, names)))}`;
  const reasons = group.members.map((offer) => reasonPhrase(offer, names));
  return `At place ${group.offer.position + 1}: ${reasons.slice(0, -1).join(', ')}, and ${reasons[reasons.length - 1]}`;
}

/**
 * For offers merged into one: a line per reason the place qualifies, the fairest with how it was
 * found. Empty for an offer on its own (its heading and details already say it).
 */
export function groupReasons(group: OfferGroup, names: NameDirectory): string[] {
  if (group.members.length < 2) return [];
  return group.members.map((offer, index) => {
    const lead = index === 0 ? 'Why this place: it is' : 'It is also';
    if (offer.placement.kind === 'fairest' && offer.fairest !== undefined) return `${lead} ${reasonPhrase(offer, names)}: ${fairestDetail(offer.fairest, names)}`;
    return `${lead} ${reasonPhrase(offer, names)}.`;
  });
}

/** The badges for a card, with "Fairest" when any offer merged into it is the fairest. */
export function groupBadges(group: OfferGroup, rushTitle?: string): ReturnType<typeof offerBadges> {
  const fairest = group.members.find((offer) => offer.placement.kind === 'fairest');
  return offerBadges(fairest ?? group.offer, rushTitle);
}

/** One request's line in a column of the side-by-side. */
export interface ColumnRequest {
  request: RequestId;
  text: string;
  /** Newly late under this place: its line gets a "Why <date>?". */
  newlyLate: boolean;
  /** The finish under this place, for the "Why <date>?" button. */
  finish: IsoDate | null;
}

/** One place in the side-by-side. */
export interface SideColumn {
  offerId: string;
  /** "Put first", "Put third". */
  title: string;
  /** The reasons it qualifies, when it is not simply the top: "The highest place where nobody newly misses a promise, and the fairest place." */
  qualifies: string;
  /** "Acquisition NDA (DESK-119): Tue 5 Jan, meets its date Wed 6 Jan". */
  rush: string;
  /** Every request that becomes late under any place shown, with its date under this one. */
  late: ColumnRequest[];
  moved: number;
  missed: number;
  /**
   * The other requests that move, in sentences, for "See who still moves". Each keeps its request ID,
   * because two requests the lead can't open can read word for word the same.
   */
  stillMoving: Array<{ request: RequestId; text: string }>;
}

function finishLine(name: string, finish: IsoDate | null, promised: IsoDate | null, late: boolean | null, firm: boolean): string {
  if (finish === null) return `${name}: no date yet`;
  const day = formatDay(finish);
  if (late === true) return promised === null ? `${name}: ${day}, late` : `${name}: ${day}, late (promised ${formatDay(promised)})`;
  // "On time" only for a date the plan is sure of (wave 1).
  if (!firm) return `${name}: ${day}, could change`;
  if (promised === null) return `${name}: ${day}`;
  return `${name}: ${day}, on time`;
}

/**
 * The side-by-side that comes first after a comparison: one column per place the rush request
 * could take (offers with the same result already merged), with the rush request's finish and
 * whether it meets its own date, each request that becomes late, how many others move and how
 * many existing promises are missed. Built only from the preview, so a masked request stays masked.
 */
export function sideBySide(preview: ComparePreview, groups: readonly OfferGroup[], recorded: ComparePreview | null = null): SideColumn[] {
  const names = preview.names;
  const placed = groups.filter((group) => group.offer.outcome === 'placed' && group.offer.position !== null);
  const lateIds: RequestId[] = [];
  for (const group of placed) for (const id of group.offer.newlyLate) if (!lateIds.includes(id)) lateIds.push(id);
  // In a preview, the requests the recorded comparison made late stay in view even when the change
  // keeps them on time, with what they were at that place (Astra's second review, 5.2: Globex).
  // Only a "before" worked out on the same desk revision, plan day and Jira inputs as the preview: an
  // older one could call a date late that no longer was (Astra's third review, 4.3).
  const earlier =
    recorded !== null &&
    recorded !== preview &&
    recorded.rushRequestId === preview.rushRequestId &&
    recorded.deskId === preview.deskId &&
    recorded.deskRevision === preview.deskRevision &&
    recorded.effectiveDate === preview.effectiveDate &&
    recorded.jiraFingerprint === preview.jiraFingerprint
      ? recorded
      : null;
  const earlierLate = new Set<RequestId>();
  if (earlier !== null) {
    for (const offer of earlier.offers) {
      if (offer.outcome !== 'placed') continue;
      for (const id of offer.newlyLate) if (!lateIds.includes(id)) earlierLate.add(id);
    }
  }
  /** "(was Thu 7 Jan, late at this place)" when the recorded comparison made it late at this place. */
  const wasAt = (position: number, id: RequestId): string => {
    const before = earlier?.offers.find((offer) => offer.outcome === 'placed' && offer.position === position)?.impacts.find((impact) => impact.request === id);
    if (before === undefined || !before.newlyLate) return '';
    return ` (was ${before.finishAfter === null ? 'no date' : formatDay(before.finishAfter)}, late at this place)`;
  };
  const rushName = capital(shortName(names.requests[preview.rushRequestId]));
  return placed.map((group) => {
    const offer = group.offer;
    const rush = offer.rush;
    let rushLine = `${rushName}: no date yet`;
    if (rush !== null && rush.earliestFinish !== null) {
      const day = formatDay(rush.earliestFinish);
      if (rush.promisedDate === null) rushLine = `${rushName}: ${day}`;
      else if (rush.late === true) rushLine = `${rushName}: ${day}, misses its date ${formatDay(rush.promisedDate)}`;
      else if (rush.late === false && rush.status === 'firm') rushLine = `${rushName}: ${day}, meets its date ${formatDay(rush.promisedDate)}`;
      else rushLine = `${rushName}: ${day}, could change (wanted by ${formatDay(rush.promisedDate)})`;
    }
    const late = lateIds.map((id): ColumnRequest => {
      const impact = offer.impacts.find((candidate) => candidate.request === id);
      const today = preview.baseline.find((row) => row.requestId === id);
      const finish = impact !== undefined ? impact.finishAfter : (today?.earliestFinish ?? null);
      const promised = impact !== undefined ? impact.promisedDate : (today?.promisedDate ?? null);
      const isLate = impact !== undefined ? impact.lateAfter : (today?.late ?? null);
      const firm = (impact !== undefined ? impact.statusAfter : today?.status) === 'firm';
      return { request: id, text: finishLine(nameOf(names, id), finish, promised, isLate, firm), newlyLate: offer.newlyLate.includes(id), finish };
    });
    for (const id of earlierLate) {
      const impact = offer.impacts.find((candidate) => candidate.request === id);
      const today = preview.baseline.find((row) => row.requestId === id);
      const finish = impact !== undefined ? impact.finishAfter : (today?.earliestFinish ?? null);
      const promised = impact !== undefined ? impact.promisedDate : (today?.promisedDate ?? null);
      const isLate = impact !== undefined ? impact.lateAfter : (today?.late ?? null);
      const firm = (impact !== undefined ? impact.statusAfter : today?.status) === 'firm';
      late.push({ request: id, text: `${finishLine(nameOf(names, id), finish, promised, isLate, firm)}${wasAt(offer.position as number, id)}`, newlyLate: false, finish });
    }
    const position = offer.position as number;
    const reasons = group.members.filter((member) => member.placement.kind !== 'top').map((member) => reasonPhrase(member, names));
    return {
      offerId: offer.offerId,
      title: `Put ${placeWord(position)}`,
      qualifies: reasons.length === 0 ? '' : `${capital(reasons.length === 1 ? reasons[0] : `${reasons.slice(0, -1).join(', ')}, and ${reasons[reasons.length - 1]}`)}.`,
      rush: rushLine,
      late,
      moved: offer.impacts.length,
      missed: offer.newlyLate.length,
      stillMoving: offer.impacts
        .filter((impact) => !lateIds.includes(impact.request) && !earlierLate.has(impact.request))
        .map((impact) => ({ request: impact.request, text: impactWords(impact, names) })),
    };
  });
}

// ---------------------------------------------------------------- stale

/** One thing that changed since the comparison, in a sentence. */
export function staleChangeWords(change: StaleChange, names: NameDirectory): string {
  switch (change.kind) {
    case 'desk-changed':
      return 'Someone changed the desk since you compared.';
    case 'request-left':
      return `${keyOf(names, change.request)} left the queue.`;
    case 'request-arrived':
      return `${keyOf(names, change.request)} joined the queue.`;
    case 'request-changed':
      return `${keyOf(names, change.request)} has a new promised date.`;
    case 'date-moved':
      return `The plan now starts ${formatDay(change.to)}, not ${formatDay(change.from)}.`;
    case 'preview-expired':
      return 'The comparison was too old to accept.';
  }
}

// ---------------------------------------------------------------- the record

export function reasonCategoryWords(category: ReasonCategory | null): string | null {
  if (category === null || !Object.hasOwn(REASON_CATEGORY_LABELS, category)) return null;
  return REASON_CATEGORY_LABELS[category];
}

/**
 * The day of an instant in the desk's time zone, as "Tue 5 Jan": the one formatter the request
 * panel uses for moments (never the UTC date cut from the string). 20:00 UTC on 4 Jan is 5 Jan in
 * India. An unknown or missing zone reads as UTC.
 */
export function dayIn(dateTime: string, timeZone: string | undefined): string {
  const at = new Date(dateTime);
  if (Number.isNaN(at.getTime())) return formatDay(dateTime.slice(0, 10) as IsoDate);
  let zone = 'UTC';
  try {
    if (typeof timeZone === 'string' && timeZone !== '') {
      new Intl.DateTimeFormat('en-US', { timeZone });
      zone = timeZone;
    }
  } catch {
    zone = 'UTC';
  }
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(at);
  const part = (type: string) => parts.find((candidate) => candidate.type === type)?.value ?? '';
  return formatDay(`${part('year')}-${part('month')}-${part('day')}` as IsoDate);
}

const dayOf = (record: DecisionRecord): string => dayIn(record.approvedAt, record.clock?.timeZone);

/** "Dana Lead took DESK-119 at the top of the queue on Mon 4 Jan." */
export function decisionHeadline(record: DecisionRecord): string {
  const who = record.approvedBy.displayName || 'A desk lead';
  const day = dayOf(record);
  if (record.kind === 'reorder' || record.rush === null) return `${who} changed the queue order on ${day}.`;
  if (record.chosen === null || record.chosen.outcome !== 'placed') return `${who} decided not to take ${requestInSentence(record.rush)} now, on ${day}.`;
  const where = describePlacement(record.chosen.placement, record.names).replace(/^At/, 'at').replace(/^Just/, 'just');
  return `${who} took ${requestInSentence(record.rush)} ${where} on ${day}.`;
}

/**
 * For a sample desk's record, the day its plan is dated: "Sample plan dated Mon 4 Jan 2027." Shown
 * next to the real approval day in the headline (Astra's second review, 3.2). `null` on a real desk.
 */
export function samplePlanWords(record: Pick<DecisionRecord, 'clock' | 'effectiveDate'>): string | null {
  if (record.clock?.mode !== 'frozen' || typeof record.effectiveDate !== 'string') return null;
  return `Sample plan dated ${formatDay(record.effectiveDate)} ${record.effectiveDate.slice(0, 4)}.`;
}

/**
 * "DESK-102 Globex - Data sharing agreement: Tue 5 Jan to Thu 7 Jan, after its promised Wed 6 Jan."
 * A sure date that now lands on the promise itself says so, so a lost buffer shows (Astra's third
 * review, 4.5): "Stark ...: Fri 8 Jan to Wed 13 Jan. Promised Wed 13 Jan, no working days to spare."
 */
export function recordImpactWords(impact: DecisionImpact): string {
  const before = impact.finishBefore === null ? 'no date' : formatDay(impact.finishBefore);
  const after = impact.finishAfter === null ? 'no date' : formatDay(impact.finishAfter);
  const late = impact.newlyLate && impact.promisedDate !== null ? `, after its promised ${formatDay(impact.promisedDate)}` : '';
  const onPromise =
    !impact.newlyLate && impact.lateAfter === false && impact.statusAfter === 'firm' && impact.promisedDate !== null && impact.finishAfter === impact.promisedDate
      ? ` Promised ${formatDay(impact.promisedDate)}, no working days to spare.`
      : '';
  return `${requestText(impact)}: ${before} to ${after}${late}.${onPromise}`;
}

const promises = (count: number, kind: 'existing promise' | 'newly missed promise'): string => `${countWord(count)} ${kind}${count === 1 ? '' : 's'}`;

/**
 * Why the lead's place, from the saved record alone (final review, section 6, A3): what each other
 * place on the table would have broken, what the chosen one did, and how many others still moved.
 * "Why third place? Putting Acquisition NDA (DESK-119) first would have broken one existing promise.
 * Third place met Acquisition NDA (DESK-119)'s date with no newly missed promises. Four other
 * requests still moved." It names no request but the rush request, and that one masked when the
 * reader can't open it. `null` when there was nothing else on the table (a reorder).
 */
export function recordWhyWords(record: DecisionRecord): { title: string; lines: string[] } | null {
  const { rush, chosen } = record;
  if (record.kind !== 'accept' || rush === null || chosen === null || record.considered.length === 0) return null;
  const name = shortName(rush);
  const dateOf = rush.key === '' ? `the date of ${name}` : `${name}'s date`;
  const sameAsChosen = (offer: { outcome: string; position: number | null }) => offer.outcome === chosen.outcome && offer.position === chosen.position;
  const seen = new Set<string>();
  const others = record.considered.filter((offer) => {
    if (offer.chosen || sameAsChosen(offer)) return false;
    const id = `${offer.outcome}:${offer.position}`;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
  if (others.length === 0) return null;

  const placedLines = others
    .filter((offer) => offer.outcome === 'placed' && offer.position !== null)
    .map((offer) => {
      const where = offer.position === 0 ? 'first' : `in ${placeWord(offer.position as number)} place`;
      if (offer.newlyLateCount > 0) return `Putting ${name} ${where} would have broken ${promises(offer.newlyLateCount, 'existing promise')}.`;
      if (offer.rushFinish === null) return `Putting ${name} ${where} would have broken no existing promise.`;
      const after = rush.promisedDate !== null && offer.rushFinish > rush.promisedDate ? `, after ${rush.key === '' ? 'its date' : 'its own date'}` : '';
      // Kept with the offer since 23 Dec 2026: a date there that could still change says so.
      const unsure = offer.rushStatus !== undefined && offer.rushStatus !== 'firm' ? ', a date that could still change' : '';
      return `Putting ${name} ${where} would have broken no existing promise, with it finishing ${formatDay(offer.rushFinish)}${after}${unsure}.`;
    });
  const restLines = others
    .filter((offer) => offer.outcome !== 'placed' || offer.position === null)
    .map((offer) => {
      if (offer.outcome === 'deferred') return 'Not taking it now was also an option.';
      if (offer.placement.kind === 'no-new-missed-promises') return 'No place was found where nobody newly misses a promise.';
      return `${describePlacement(offer.placement, record.names)} was not possible.`;
    });

  const missed = record.impacts.filter((impact) => impact.newlyLate).length;
  let title: string;
  let chosenLine: string;
  if (chosen.outcome === 'placed' && chosen.position !== null) {
    const place = placeWord(chosen.position);
    title = `Why ${place} place?`;
    const cost = missed === 0 ? 'no newly missed promises' : promises(missed, 'newly missed promise');
    if (rush.earliestFinish === null) chosenLine = `${capital(place)} place gave ${name} no date yet, with ${cost}.`;
    else if (rush.promisedDate === null || rush.late === null) chosenLine = `${capital(place)} place gave ${name} ${formatDay(rush.earliestFinish)}, with ${cost}.`;
    // A date that could still change is never "met" or "missed" (Astra's second review, 5.3). A record
    // from before the status was kept doesn't say, so it is worded as the plan, never as kept or missed
    // (Astra's third review, 5.3 #3).
    else if (rush.status === undefined)
      chosenLine = `${capital(place)} place planned ${name} for ${formatDay(rush.earliestFinish)} (its date is ${formatDay(rush.promisedDate)}), with ${cost}.`;
    else if (rush.status !== 'firm')
      chosenLine = `${capital(place)} place gave ${name} ${formatDay(rush.earliestFinish)}, a date that could still change (its date is ${formatDay(rush.promisedDate)}), with ${cost}.`;
    else chosenLine = `${capital(place)} place ${rush.late ? 'missed' : 'met'} ${dateOf} with ${cost}.`;
  } else {
    title = 'Why not now?';
    chosenLine = `Not taking it now broke ${missed === 0 ? 'no existing promise' : promises(missed, 'existing promise')}.`;
  }
  const moved = record.impacts.length;
  const movedLine = moved === 0 ? 'Nothing else moved.' : `${capital(countWord(moved))} other ${moved === 1 ? 'request' : 'requests'} ${chosen.outcome === 'placed' ? 'still moved' : 'moved'}.`;
  return { title, lines: [...placedLines, chosenLine, movedLine, ...restLines] };
}

/** Whether the record reached one Jira request: "Recorded on DESK-102." */
export function mirrorWords(status: MirrorStatus, names: NameDirectory): { text: string; appearance: 'success' | 'inprogress' | 'removed' } {
  const key = keyOf(names, status.requestId);
  if (status.property === 'failed' || status.note === 'failed') {
    const problem = (status.problem ?? 'it will be tried again').replace(/[.\s]+$/, '');
    return { text: `Not copied to ${key} yet: ${problem}.`, appearance: 'removed' };
  }
  if (status.property === 'pending' || status.note === 'pending') return { text: `Being copied to ${key}.`, appearance: 'inprogress' };
  return { text: `Recorded on ${key}, with an internal note.`, appearance: 'success' };
}

/** The longest short name a badge takes before it says "This request" instead. */
const BADGE_NAME_MAX = 24;

/**
 * A short name for the rush request on a badge: "CEO office - Acquisition NDA" gives "Acquisition
 * NDA" (the part after the last dash); a long title, or none, gives "This request" (the badge is on
 * that request's own panel).
 */
export function badgeName(title: string | undefined): string {
  const whole = (title ?? '').trim();
  const tail = whole.split(' - ').at(-1)?.trim() ?? '';
  if (tail !== '' && tail.length <= BADGE_NAME_MAX) return tail;
  return whole !== '' && whole.length <= BADGE_NAME_MAX ? whole : 'This request';
}

type Badge = { text: string; appearance: 'success' | 'removed' | 'default' | 'new' };

/**
 * The badges at the top of an offer card (design pass): at a glance, how many existing promises
 * would be missed, and, apart from that, whether the rush request meets its own deadline (final
 * review, 3: one green "Nobody newly late" read as "everything is on time" even when the rush was not).
 */
export function offerBadges(offer: Pick<OfferView, 'outcome' | 'newlyLate' | 'placement'> & { rush?: OfferView['rush'] }, rushTitle?: string): Badge[] {
  if (offer.outcome === 'not-possible') return [{ text: 'Not possible', appearance: 'default' }];
  if (offer.outcome === 'deferred') return [{ text: 'Not taken now', appearance: 'default' }];
  const late = offer.newlyLate.length;
  const badges: Badge[] = [
    ...(offer.placement.kind === 'fairest' ? [{ text: 'Fairest', appearance: 'new' as const }] : []),
    {
      // Only promises this offer newly breaks (Astra's second review, 5.3).
      text: late === 1 ? '1 existing promise newly missed' : `${late} existing promises newly missed`,
      appearance: late === 0 ? 'success' : 'removed',
    },
  ];
  const rush = offer.rush ?? null;
  if (rush !== null && rush.earliestFinish !== null && rush.promisedDate !== null) {
    const misses = rush.late === true || (rush.late === null && rush.earliestFinish > rush.promisedDate);
    const name = badgeName(rushTitle);
    // A green "meets" only for a date the plan is sure of (Astra's second review, 5.3).
    badges.push(
      misses
        ? { text: `${name} misses ${formatDay(rush.promisedDate)}`, appearance: 'removed' }
        : rush.status === 'firm'
          ? { text: `${name} meets ${formatDay(rush.promisedDate)}`, appearance: 'success' }
          : { text: `${name} could still miss ${formatDay(rush.promisedDate)}`, appearance: 'default' },
    );
  }
  return badges;
}
