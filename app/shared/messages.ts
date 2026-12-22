/**
 * The message to a customer whose request moved (wave 2, feature B; CR-4).
 *
 * After a desk lead approves a decision that moves a request, the request panel offers to draft a
 * message to that request's customer: by the Rovo agent (saved through the `save-customer-draft`
 * tool) or, when Rovo is off, from a plain template. The lead edits the draft and presses Send,
 * which posts it as a public comment on the request, as the lead.
 *
 * Everything here is about ONE request and ONE decision. The facts are only what that customer
 * may know: their own request's key, its promised date, its expected finish before and after the
 * decision, the day it moved and the kind of reason. Never another request, another customer, a
 * reviewer or the lead's own written reason. The server checks every draft against that before it
 * sends it.
 */
import { formatDay, weekdayOf, type IsoDate, type IsoDateTime } from './dates';
import { REASON_CATEGORY_LABELS, type DecisionRecord, type ReasonCategory } from './offers';
import type { RequestId } from './scheduler';

/** The facts a message to one customer may use. Nothing else reaches Rovo or the template. */
export interface CustomerFacts {
  /** The customer's own request. */
  requestKey: string;
  promisedDate: IsoDate | null;
  /** Expected finish before the decision, and after it. `null`: no date. */
  finishBefore: IsoDate | null;
  finishAfter: IsoDate | null;
  /** Working days later than before; 0 when unknown. */
  workingDaysLater: number;
  /** Whether it now finishes after its promised date; `null` when there is no date or no promise. */
  lateAfter: boolean | null;
  /** The day the decision was approved, in the desk's time zone. */
  movedOn: IsoDate;
  /** The kind of reason the lead chose; `null` for a reorder that needed none. */
  reasonCategory: ReasonCategory | null;
}

/** Who wrote the draft as it stands. */
export type DraftSource = 'template' | 'rovo' | 'lead';

export type SendState = 'not-sent' | 'sending' | 'sent' | 'failed';

/** The most characters a draft may have. The reference line is added on top when sending. */
export const CUSTOMER_MESSAGE_MAX = 2000;

/** What the request panel shows for one moved request and one decision. */
export interface CustomerMessageView {
  requestId: RequestId;
  decisionId: string;
  facts: CustomerFacts;
  draft: {
    text: string;
    source: DraftSource;
    /** `null` while the draft is the unsaved template. */
    savedAt: IsoDateTime | null;
  };
  /**
   * What is wrong with the draft as it stands, in plain words for the lead (another request
   * named, a date the plan didn't give, ...). Send is refused until this is empty.
   */
  problems: string[];
  send: {
    state: SendState;
    sentAt: IsoDateTime | null;
    /** Display name of the lead who sent it. */
    sentByName: string | null;
    /** The text that was sent, reference line included, once sent. */
    sentText: string | null;
    /** Plain words when the last try failed. */
    problem: string | null;
  };
  /**
   * `false` when a newer decision has touched this request since: the facts are out of date, so
   * nothing can be saved or sent for this decision any more.
   */
  current: boolean;
  /** The prompt the "Draft with Rovo" button opens the agent with. Holds only `facts`. */
  rovoPrompt: string;
  /** The plain draft built from `facts`: the starting text, and what "Use the plain draft" puts back. */
  template: string;
  /**
   * When Rovo's draft replaced one a desk lead had edited: the lead's text, kept so it can be put
   * back (an ordinary save), even after the panel was closed. `null` otherwise.
   */
  replacedLeadDraft: { text: string; savedAt: IsoDateTime; why?: 'rovo' | 'plan-changed' } | null;
  /**
   * Which facts the view shows, as a short key; the send carries it back (final review #6). Set
   * by the server; the stand-in may leave it out.
   */
  factsKey?: string;
  /**
   * Plain words when the plan has changed since the decision (a holiday, a new size, a new promise),
   * so `facts` are today's and the draft was started again from them. `null` or absent otherwise.
   */
  changedSince?: string | null;
  /** The request is on a sample desk: its dates are pinned to the sample's day. */
  sample?: boolean;
  /** Plain words for why nothing can be sent for this decision any more, when `current` is `false`. */
  whyNotCurrent?: string | null;
  /** The desk's time zone, so the panel shows the day a draft was saved or sent as the desk sees it. */
  timeZone?: string;
}

/** `STALE` details on save or send: the view as it is now. */
export interface CustomerMessageStale {
  kind: 'message-stale';
  view: CustomerMessageView;
}

/** `INVALID_INPUT` details on send when the draft has problems. */
export interface CustomerMessageProblems {
  kind: 'message-problems';
  problems: string[];
}

// ---------------------------------------------------------------- words (pure; the server and the stand-in use them)

const knownCategory = (value: unknown): ReasonCategory | null =>
  typeof value === 'string' && Object.hasOwn(REASON_CATEGORY_LABELS, value) ? (value as ReasonCategory) : null;

/**
 * The facts for the customer of `requestId`, or `null` when this decision didn't move it.
 * `movedOn` is the day the decision was approved, in the desk's own time zone.
 */
export function customerFactsOf(record: DecisionRecord, requestId: RequestId, movedOn: IsoDate): CustomerFacts | null {
  const impact = record.impacts.find((candidate) => candidate.requestId === requestId);
  if (impact === undefined) return null;
  return {
    requestKey: impact.key,
    promisedDate: impact.promisedDate,
    finishBefore: impact.finishBefore,
    finishAfter: impact.finishAfter,
    workingDaysLater: Math.max(0, impact.workingDaysLater),
    lateAfter: impact.promisedDate === null || impact.finishAfter === null ? null : impact.lateAfter,
    movedOn,
    reasonCategory: knownCategory(record.reasonCategory),
  };
}

/** "a leadership priority": the label as it reads inside a sentence. */
function reasonInSentence(category: ReasonCategory): string {
  const label = REASON_CATEGORY_LABELS[category];
  return label.charAt(0).toLowerCase() + label.slice(1);
}

const days = (count: number) => `${count} working ${count === 1 ? 'day' : 'days'}`;

// ---------------------------------------------------------------- the template

/** The plain draft used when Rovo is off, and shown until a draft is saved. */
export function templateDraft(facts: CustomerFacts): string {
  const lines: string[] = ['Hello,', ''];
  const opening = 'We want to let you know early that the review of your request';
  if (facts.finishAfter === null) {
    lines.push(`${opening} ${facts.requestKey} will take longer than we planned, and we don't have a new finish date yet.`);
  } else if (facts.finishBefore === null || facts.finishBefore === facts.finishAfter) {
    // Also when today's plan is back on the original date: no "on Tue 5 Jan, not Tue 5 Jan" (Astra's second review, 5.3).
    lines.push(`${opening} ${facts.requestKey} is now expected to finish on ${formatDay(facts.finishAfter)}.`);
  } else {
    lines.push(`${opening} ${facts.requestKey} is now expected to finish on ${formatDay(facts.finishAfter)}, not ${formatDay(facts.finishBefore)} as we had planned.`);
  }
  if (facts.promisedDate !== null && facts.lateAfter === true) {
    const by = facts.workingDaysLater > 0 && facts.finishBefore !== null ? ` That is ${days(facts.workingDaysLater)} later than before.` : '';
    lines.push(`We promised it for ${formatDay(facts.promisedDate)}, so this is later than we promised, and we're sorry.${by}`);
  } else if (facts.promisedDate !== null && facts.lateAfter === false) {
    lines.push(`We promised it for ${formatDay(facts.promisedDate)}, and we still expect to meet that date.`);
  }
  const day = formatDay(facts.movedOn);
  lines.push(facts.reasonCategory === null ? `Our plan changed on ${day}.` : `Our plan changed on ${day} because of ${reasonInSentence(facts.reasonCategory)}.`);
  lines.push('If the new date causes you a problem, reply here and we will look at it with you.', '', 'Thank you for your patience.');
  return lines.join('\n');
}

// ---------------------------------------------------------------- the Rovo prompt

/** What the "Draft with Rovo" button sends the agent. Only `facts`; never the record. */
/**
 * The decision ID as the panel's prompt gives it to Rovo: the decision, then `_f` and the key of the
 * facts the prompt lists (Astra's third review, 5.3 #7). The tool's inputs are fixed, so this is how
 * a draft Rovo saves says which facts it was written from: when they no longer hold, it is refused.
 */
export const promptDecisionId = (decisionId: string, factsKey: string): string => `${decisionId}_f${factsKey}`;

/** The decision ID and facts key back from what the prompt gave; a plain decision ID has no key. */
export function splitPromptDecisionId(given: string): { decisionId: string; factsKey: string | null } {
  const match = /^(.+)_f([0-9a-f]{16})$/.exec(given);
  return match === null ? { decisionId: given, factsKey: null } : { decisionId: match[1], factsKey: match[2] };
}

export function rovoPromptFor(facts: CustomerFacts, decisionId: string, factsKey?: string): string {
  const given = factsKey === undefined ? decisionId : promptDecisionId(decisionId, factsKey);
  const promised = facts.promisedDate === null ? 'no promised date' : formatDay(facts.promisedDate);
  const before = facts.finishBefore === null ? 'no date' : formatDay(facts.finishBefore);
  const now =
    facts.finishAfter === null
      ? 'no date yet'
      : `${formatDay(facts.finishAfter)}${facts.lateAfter === true ? ' (later than promised)' : facts.lateAfter === false ? ' (still within the promise)' : ''}`;
  const reason = facts.reasonCategory === null ? 'not given' : reasonInSentence(facts.reasonCategory);
  return [
    `Draft a short, honest message to the customer who raised ${facts.requestKey}, telling them that the review of their request has moved. Use only these facts:`,
    `- Their request: ${facts.requestKey}`,
    `- Promised for: ${promised}`,
    `- Expected before the change: ${before}`,
    `- Expected now: ${now}`,
    `- The plan changed on: ${formatDay(facts.movedOn)}`,
    `- Kind of reason: ${reason}`,
    "Rules: plain, warm words, under 120 words. No other dates. Don't name any other request, customer or reviewer, and don't explain the reason beyond its kind. Don't look anything else up for this.",
    `Then save the draft with the save-customer-draft tool (requestKey ${facts.requestKey}, decisionId ${given}, message: the draft). Don't send anything: the desk lead reviews it and sends it from the request's Honest Queue panel.`,
  ].join('\n');
}

// ---------------------------------------------------------------- the check

/** What a draft must not contain: the desk's other requests, its reviewers and the lead's words. */
export interface DraftGuard {
  /** Keys of every other request the desk or the decision knows. Any key but the customer's own is refused anyway. */
  otherKeys: readonly string[];
  otherTitles: readonly string[];
  reviewerNames: readonly string[];
  /** The lead's own written reason, from the decision. */
  leadReason: string;
  /** This request's own reference line value (`HQ-1A2B3C4D`), allowed even when it looks like a key. */
  reference?: string;
}

export const PROBLEM_WORDS = {
  empty: 'The message is empty.',
  tooLong: `The message is longer than ${CUSTOMER_MESSAGE_MAX.toLocaleString('en-US')} characters.`,
  otherRequest: "It names another request. Only this customer's own request may be named.",
  reviewer: "It names someone on the review team. Leave reviewers' names out.",
  reason: "It repeats the lead's own reason. Say only the kind of reason.",
  date: "It gives a date the plan doesn't, or a time that can't be checked. Use only the dates shown with the draft.",
  encoded: 'It has a long run of letters and digits that could hide something. Take it out.',
  onTime: "It says the request will still be ready by its promised date, but today's plan doesn't say so. Take that out.",
  finish: "It gives a finish date that isn't the one the plan now expects. Use the expected finish shown with the draft.",
} as const;

/**
 * The check is a best effort, not a proof: it catches the usual slips and the easy tricks, and the
 * desk lead reading the draft before pressing Send is the final guard (coord's review of B).
 */
export const CHECK_IS_BEST_EFFORT =
  "Check it before sending: Honest Queue catches the usual slips, such as another request's key or a date the plan didn't give, but your review is the final guard.";

const LETTER = '[\\p{L}\\p{N}]';
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A whole word or phrase, not part of a longer one. */
const wholeWord = (phrase: string, flags: string) => new RegExp(`(?<!${LETTER})${escape(phrase)}(?!${LETTER})`, `${flags}u`);

/** Cyrillic and Greek letters that look like Latin ones, folded to the Latin letter. */
const LOOK_ALIKES: Readonly<Record<string, string>> = {
  А: 'A', В: 'B', Е: 'E', К: 'K', М: 'M', Н: 'H', О: 'O', Р: 'P', С: 'C', Т: 'T', У: 'Y', Х: 'X', І: 'I', Ј: 'J', Ѕ: 'S',
  а: 'a', в: 'b', е: 'e', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', с: 'c', т: 't', у: 'y', х: 'x', і: 'i', ј: 'j', ѕ: 's',
  Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X',
  α: 'a', ε: 'e', ι: 'i', κ: 'k', ν: 'v', ο: 'o', ρ: 'p', τ: 't', υ: 'u', χ: 'x',
};

/**
 * The text as the check reads it: compatibility forms folded (full-width letters and digits become
 * plain ones), every kind of hyphen and dash a plain hyphen, look-alike letters Latin, and
 * invisible characters gone. Only for checking; the draft itself is never changed.
 */
export function foldForCheck(text: string): string {
  return text
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF\u00AD]/g, '')
    .replace(/[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g, '-')
    .replace(/[\u0370-\u03FF\u0400-\u04FF]/g, (letter) => LOOK_ALIKES[letter] ?? letter);
}

/** Lower case, punctuation as spaces, one space between words. */
const normalise = (value: string) =>
  foldForCheck(value)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

const projectOf = (key: string): string | null => {
  const at = key.lastIndexOf('-');
  return at > 0 ? key.slice(0, at).toUpperCase() : null;
};

/**
 * Well-known codes written like keys, never taken for another request: standards and illnesses
 * only (coord's re-check: SOC, PCI, CVE and the like can be real project keys).
 */
const NOT_KEYS = new Set(['ISO', 'IEC', 'COVID', 'SARS', 'RFC']);

/** Project keys that are also ordinary words: written with a space instead of a dash, they count only in capitals. */
const WORD_KEYS = new Set([
  'DESK', 'IT', 'HELP', 'TEAM', 'CASE', 'TASK', 'WORK', 'OPS', 'LEGAL', 'HR', 'LAW', 'SALES', 'ART', 'DATA', 'PLAN', 'RISK', 'PAY', 'SEC',
  'FIN', 'TAX', 'IP', 'PR', 'QA', 'BUG', 'DEV', 'MY', 'ME', 'WE', 'US', 'ON', 'IN', 'AT', 'BY', 'TO', 'NO', 'SO', 'GO', 'DO', 'UP', 'AN', 'OR',
  'SERVICE', 'SUPPORT', 'REVIEW', 'PRIVACY', 'SECURITY', 'FINANCE', 'CONTRACT', 'CONTRACTS', 'INTAKE', 'QUEUE', 'ADMIN', 'OFFICE',
]);
const ANY_KEY = new RegExp(`(?<!${LETTER})([A-Z][A-Z0-9_]*)-(\\d+)(?!${LETTER}|-)`, 'gu');

function namesAnotherRequest(text: string, facts: CustomerFacts, guard: DraftGuard): boolean {
  const own = facts.requestKey.toUpperCase();
  const ownProject = projectOf(own);
  const ownNumber = Number(own.slice(own.lastIndexOf('-') + 1));
  const isOwn = (project: string, number: string) => project === ownProject && Number(number) === ownNumber;
  // This request's own reference is fine, and only that exact one.
  const checked = guard.reference ? text.split(guard.reference).join(' ') : text;
  // This desk's project keys: KEY-N in any case; written with a space or no separator only in
  // capitals ('DESK 9', 'DESK9'), so 'help desk 2' or 'it 3 times' are words, not keys.
  const projects = new Set([own, ...guard.otherKeys].map(projectOf).filter((project): project is string => project !== null));
  for (const project of projects) {
    const hyphen = new RegExp(`(?<!${LETTER})${escape(project)}\\s*-\\s*(\\d+)(?!\\d)`, 'giu');
    const spaced = new RegExp(`(?<!${LETTER})${escape(project)}\\s*(\\d+)(?!\\d)`, WORD_KEYS.has(project) ? 'gu' : 'giu');
    for (const pattern of [hyphen, spaced]) {
      for (const match of checked.matchAll(pattern)) if (!isOwn(project, match[1])) return true;
    }
  }
  // Any other project's key in its usual form, KEY-N in capitals, unless it is a well-known code.
  for (const match of checked.matchAll(ANY_KEY)) {
    if (NOT_KEYS.has(match[1]) || projects.has(match[1])) continue;
    if (!isOwn(match[1], match[2])) return true;
  }
  const words = ` ${normalise(checked)} `;
  return guard.otherTitles.some((title) => {
    const whole = normalise(title);
    // "RUSH: Acquisition NDA" is also found as "Acquisition NDA".
    const untagged = whole.replace(/^(?:rush|urgent|asap|priority|p1|fyi)\s+/, '');
    return [whole, untagged].some((phrase) => {
      // A one-word title shorter than 8 letters ("Review") is too likely to be an ordinary word.
      if (phrase === '' || (!phrase.includes(' ') && phrase.length < 8)) return false;
      return words.includes(` ${phrase} `);
    });
  });
}

/** First names that are also everyday words: matched only when written as a name, with a capital. */
const EVERYDAY_NAMES = new Set([
  'may', 'will', 'mark', 'rose', 'grace', 'hope', 'faith', 'joy', 'june', 'april', 'august', 'bill', 'art', 'dawn', 'max', 'sue', 'ray',
  'pat', 'rich', 'sky', 'summer', 'amber', 'ruby', 'jade', 'honey', 'sunny', 'chase', 'drew', 'frank', 'gene', 'guy', 'jack', 'lane',
  'miles', 'page', 'reed', 'sandy', 'case', 'young', 'long', 'bell', 'brook', 'hall', 'king', 'wood', 'nick', 'rob', 'don', 'van',
]);

function namesAReviewer(raw: string, guard: DraftGuard): boolean {
  // Dates win over first names (a reviewer called Jan must not block "Thu 7 Jan"), but never over a
  // full name: "7 Jan Novak" still names Jan Novak (coord's re-check).
  const text = raw.replace(DAY_MONTH, ' ').replace(MONTH_DAY, ' ');
  return guard.reviewerNames.some((name) => {
    const full = foldForCheck(name).trim();
    if (full.length < 2) return false;
    const parts = full.split(/\s+/);
    // The full name in any case, in the text as written; a first name in any case too, unless it
    // is also an everyday word, in the text with its dates taken out.
    if (parts.length > 1 && wholeWord(full, 'i').test(raw)) return true;
    const first = parts[0];
    if (first.length < 2) return false;
    return EVERYDAY_NAMES.has(first.toLowerCase()) ? wholeWord(first.charAt(0).toUpperCase() + first.slice(1).toLowerCase(), '').test(text) : wholeWord(first, 'i').test(text);
  });
}

/** Words of the lead's reason this many in a row, in the draft, count as repeating it. */
const REASON_RUN = 5;

function repeatsReason(text: string, reason: string): boolean {
  const said = ` ${normalise(text)} `;
  const own = normalise(reason);
  if (own.length >= 12 && said.includes(` ${own} `)) return true;
  const words = own.split(' ').filter((word) => word !== '');
  for (let start = 0; start + REASON_RUN <= words.length; start += 1) {
    if (said.includes(` ${words.slice(start, start + REASON_RUN).join(' ')} `)) return true;
  }
  return false;
}

/** A run this long of letters, digits and base64 signs, with no space, could be encoded text. */
const ENCODED_RUN = /[A-Za-z0-9+/_-]{24,}={0,2}/g;
/**
 * A long run that looks encoded: mixed case with digits or base64 signs. Links are read too, path
 * and query included, so nothing can be hidden in one (coord's re-check); an ordinary link, all
 * small letters and dashes, doesn't look encoded, and neither does a plain hyphenated word.
 */
function looksEncoded(text: string): boolean {
  for (const match of text.matchAll(ENCODED_RUN)) {
    const run = match[0];
    if (/[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9+/=]/.test(run)) return true;
  }
  return false;
}

const MONTHS: Record<string, number> = {
  january: 1, jan: 1, february: 2, feb: 2, march: 3, mar: 3, april: 4, apr: 4, may: 5, june: 6, jun: 6,
  july: 7, jul: 7, august: 8, aug: 8, september: 9, sept: 9, sep: 9, october: 10, oct: 10, november: 11, nov: 11, december: 12, dec: 12,
};
const MONTH = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');
const FULL_MONTH = 'january|february|march|april|may|june|july|august|september|october|november|december';
const ORDINAL = '(?:st|nd|rd|th)?';
const DAY_MONTH = new RegExp(`(?<!${LETTER})(\\d{1,2})${ORDINAL}\\s+(?:of\\s+)?(${MONTH})\\.?(?:,?\\s+(\\d{4}))?(?!${LETTER})`, 'giu');
const MONTH_DAY = new RegExp(`(?<!${LETTER})(${MONTH})\\.?\\s+(\\d{1,2})${ORDINAL}(?:,?\\s+(\\d{4}))?(?!${LETTER})`, 'giu');
const ISO = new RegExp(`(?<!${LETTER})(\\d{4})-(\\d{2})-(\\d{2})(?!${LETTER})`, 'gu');
const SLASHED = new RegExp(`(?<!${LETTER}|/)(\\d{1,2})/(\\d{1,2})(?:/(\\d{2}|\\d{4}))?(?!${LETTER}|/)`, 'gu');
/** "15.12" or "07.01.2027": read either way round, like a slashed date. "2.5" is blocked too: unsure. */
const DOTTED = new RegExp(`(?<!${LETTER}|[./])(\\d{1,2})\\.(\\d{1,2})(?:\\.(\\d{2}|\\d{4}))?(?!${LETTER}|[./]?\\d|\\s*(?:working\\s+|business\\s+)?(?:days?|hours?|weeks?|months?|per\\b|%))`, 'gu');
/** "the 15th", "7th": a day of the month without a month. */
const ORDINAL_DAY = new RegExp(`(?<!${LETTER})(\\d{1,2})(?:st|nd|rd|th)(?!${LETTER})(?!\\s+(?!of\\b)\\p{L})`, 'giu');
const WEEKDAYS: Array<[RegExp, number]> = [
  ['monday', 'mon'], ['tuesday', 'tue', 'tues'], ['wednesday', 'wed'], ['thursday', 'thu', 'thur', 'thurs'], ['friday', 'fri'], ['saturday', 'sat'], ['sunday', 'sun'],
].flatMap(([full, ...short], index) => [
  [wholeWord(full, 'gi'), index + 1] as [RegExp, number],
  // Short forms only written as names ("Thu"), so "sat" and "sun" in a sentence don't count.
  ...short.map((word) => [wholeWord(word.charAt(0).toUpperCase() + word.slice(1), 'g'), index + 1] as [RegExp, number]),
]);
const COUNT = '(?:\\d+|a|an|one|two|three|four|five|six|seven|eight|nine|ten|a few|a couple of|few|several)';
/** Times that can't be checked against the plan's dates: relative, vague, or a holiday by name. Blocked. */
const UNCHECKABLE = [
  /\b(tomorrow|yesterday|tonight|next week|next month|this week|this weekend|next weekend|end of (?:the |this )?(?:week|month))\b/i,
  new RegExp(`\\b(?:in|within)\\s+(?:the\\s+next\\s+)?${COUNT}\\s+(?:more\\s+)?(?:working\\s+|business\\s+)?(?:days?|weeks?|months?)\\b`, 'i'),
  new RegExp(`\\b(?:early|mid|late|end of|the end of|beginning of|start of)[\\s-]*(?:${FULL_MONTH})\\b`, 'i'),
  // A holiday only when it sets a time ("by Christmas", "after the holidays"), not "Happy new year".
  /\b(?:by|before|after|until|till|over|around|during|from|on|for|at|near)\s+(?:the\s+)?(?:christmas|xmas|new year|easter|thanksgiving|diwali|deepavali|eid|hanukkah|boxing day|good friday|holi|pongal|onam|lunar new year|ramadan|holidays?|year[- ]end|quarter[- ]end)\b/i,
];

interface WrittenDate {
  month: number | null;
  day: number;
  year: number | null;
}

const fullYear = (text: string | undefined): number | null => (text === undefined ? null : text.length === 2 ? 2000 + Number(text) : Number(text));

function writtenDates(text: string): WrittenDate[][] {
  const found: WrittenDate[][] = [];
  for (const match of text.matchAll(DAY_MONTH)) found.push([{ day: Number(match[1]), month: MONTHS[match[2].toLowerCase()], year: fullYear(match[3]) }]);
  for (const match of text.matchAll(MONTH_DAY)) found.push([{ day: Number(match[2]), month: MONTHS[match[1].toLowerCase()], year: fullYear(match[3]) }]);
  for (const match of text.matchAll(ISO)) found.push([{ year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) }]);
  // 7/1 and 7.1 could be either way round: fine if either reading is a given date.
  for (const pattern of [SLASHED, DOTTED]) {
    for (const match of text.matchAll(pattern)) {
      const year = fullYear(match[3]);
      const [a, b] = [Number(match[1]), Number(match[2])];
      found.push([
        { day: a, month: b, year },
        { day: b, month: a, year },
      ]);
    }
  }
  for (const match of text.matchAll(ORDINAL_DAY)) found.push([{ day: Number(match[1]), month: null, year: null }]);
  return found;
}

function givesAnotherDate(text: string, facts: CustomerFacts): boolean {
  const given = [facts.promisedDate, facts.finishBefore, facts.finishAfter, facts.movedOn].filter((date): date is IsoDate => date !== null);
  const parts = given.map((date) => {
    const [year, month, day] = date.split('-').map(Number);
    return { year, month, day };
  });
  const isGiven = (written: WrittenDate) =>
    parts.some((part) => (written.month === null || part.month === written.month) && part.day === written.day && (written.year === null || written.year === part.year));
  if (writtenDates(text).some((readings) => !readings.some(isGiven))) return true;
  const weekdays = new Set(given.map((date) => weekdayOf(date) as number));
  for (const [pattern, weekday] of WEEKDAYS) {
    pattern.lastIndex = 0;
    if (pattern.test(text) && !weekdays.has(weekday)) return true;
  }
  return UNCHECKABLE.some((pattern) => pattern.test(text));
}

/** Words that say the promise still holds. */
const ON_TIME = [
  /\bstill (?:expect|plan|hope|intend)s? to (?:meet|keep|hit)\b/i,
  /\b(?:meet|keep|hit|make)s? (?:that|the|this|our|your) (?:promised )?(?:date|promise|deadline)\b/i,
  /\bon time\b/i,
  /\b(?:within|inside) (?:the|our|its|your) (?:promise|promised date)\b/i,
  /\b(?:as|like) (?:we )?promised\b/i,
  /\bon (?:track|schedule)\b/i,
];
/** Said just before one of those words, they turn it round ("won't be on time"). */
const NEGATION = /(?:\b(?:not|no longer|never|unable|cannot)\b|n['\u2019]t\b)[^.!?\n]{0,30}$/i;

function promisesOnTime(text: string): boolean {
  return ON_TIME.some((pattern) => {
    const global = new RegExp(pattern.source, 'gi');
    for (const match of text.matchAll(global)) {
      if (!NEGATION.test(text.slice(Math.max(0, (match.index ?? 0) - 40), match.index))) return true;
    }
    return false;
  });
}

/** "expected to finish on Tue 5 Jan", "should be done by 7/1": the finish date the words give. */
const FINISH_SAID = /\b(?:expected|expect it|due|planned|scheduled|should|will|now set) (?:to )?(?:finish|be (?:done|finished|ready|complete|completed))\s+(?:on|by)\s+/gi;

function givesAnotherFinish(text: string, facts: CustomerFacts): boolean {
  for (const match of text.matchAll(FINISH_SAID)) {
    const after = text.slice((match.index ?? 0) + match[0].length, (match.index ?? 0) + match[0].length + 40).split(/[,;.!?\n](?!\d)/)[0];
    const readings = writtenDates(after);
    if (readings.length === 0) continue;
    if (facts.finishAfter === null) return true;
    const [year, month, day] = facts.finishAfter.split('-').map(Number);
    const isFinish = (written: WrittenDate) => written.day === day && (written.month === null || written.month === month) && (written.year === null || written.year === year);
    if (readings.some((reading) => !reading.some(isFinish))) return true;
  }
  return false;
}

/**
 * Every problem with a draft, in plain words that repeat nothing it found. Empty: it may be sent.
 * A best effort (see `CHECK_IS_BEST_EFFORT`): the text is folded first, so full-width letters,
 * odd dashes and look-alike letters don't get past it.
 */
export function draftProblems(raw: string, facts: CustomerFacts, guard: DraftGuard): string[] {
  if (raw.trim() === '') return [PROBLEM_WORDS.empty];
  const text = foldForCheck(raw);
  const problems: string[] = [];
  if (raw.length > CUSTOMER_MESSAGE_MAX) problems.push(PROBLEM_WORDS.tooLong);
  if (namesAnotherRequest(text, facts, guard)) problems.push(PROBLEM_WORDS.otherRequest);
  if (namesAReviewer(text, guard)) problems.push(PROBLEM_WORDS.reviewer);
  if (guard.leadReason.trim() !== '' && repeatsReason(text, guard.leadReason)) problems.push(PROBLEM_WORDS.reason);
  if (givesAnotherDate(text, facts)) problems.push(PROBLEM_WORDS.date);
  if (looksEncoded(text)) problems.push(PROBLEM_WORDS.encoded);
  // Words written for an older plan (final review R-D): a promise kept that no longer is, or a finish date that moved.
  if (facts.lateAfter !== false && promisesOnTime(text)) problems.push(PROBLEM_WORDS.onTime);
  // A date the plan never gave is already said above; this is for a given date used as the finish.
  if (!problems.includes(PROBLEM_WORDS.date) && givesAnotherFinish(text, facts)) problems.push(PROBLEM_WORDS.finish);
  return problems;
}
