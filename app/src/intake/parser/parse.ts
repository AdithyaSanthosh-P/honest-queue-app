import {
  PARSER_CONFIDENT,
  type ParseInput,
  type ParseResult,
  type ParsedStep,
  type SourceRef,
  type TextSpan,
  type Unread,
} from '../../../shared/intake';

/**
 * Reads review steps out of a request's text with fixed rules. No AI, no guessing:
 * a step is only proposed where the text names a team the desk has, and a size only
 * counts when it is a plain number of whole working days. Anything doubtful is handed back
 * as "couldn't read this", with the exact words, so the lead settles it.
 *
 * How it reads:
 *  1. It marks every mention of a team, a size ("2 days", "1d", "a day", "x2 days",
 *     "one more day"), a missing size ("size TBD") and a named reviewer ("Ana only",
 *     "has to be Ana", "Priya needs a day with Privacy", "so it has to be him").
 *  2. Each team takes the size written with it: "3 days of Security", or the first size
 *     after the team's name and before the next team's.
 *  3. Steps follow the order written, except where the words say otherwise
 *     ("Legal once Finance have done their 2 days" puts Finance first). Going back to a team
 *     ("back to Legal for one more day", "Security again") is a new step.
 *  4. Comments are read oldest first and correct what came before: a new size for a team
 *     replaces the old one; "sorry, I meant 3 days for the DPIA" corrects the one step it
 *     points at; "has to be Ana for the legal part" names Ana on it; "Privacy is no longer
 *     needed" removes the one Privacy step.
 *
 * What it will not take at face value (each is reported, so confidence drops):
 *  - a team the text rules out ("Skip Legal", "Privacy not needed");
 *  - context rather than this request's steps: work in the past ("took", "last time",
 *    "needed 5 days") and sentences about another ticket ("as in OPS-412");
 *  - conditions ("unless Security raises a concern", "if needed"): a team named in one is
 *    not a step;
 *  - steps "in parallel" (the desk does a request's steps one after another);
 *  - a range ("1-2 days", "2 or 3 days", "a day or two"), a vague size ("a few days"),
 *    a size in hours, weeks or halves, and a size above `MAX_STEP_DAYS`;
 *  - a size in a comment that it can't tie to exactly one step;
 *  - text pointing back at another ticket ("the note on that one reads...") as well as the
 *    sentence holding its key. Planning in the past tense ("I had Legal down for 3 days",
 *    "after Privacy has had two days") is still this request's plan.
 * A comment can add days ("another day on top", "2 more days"), cancel a step ("cancel",
 * "remove", "scrap", "take out", "won't need") or name a return visit ("back to Legal"). Any
 * comment that changes the steps, or that mentions another ticket, keeps confidence below
 * PARSER_CONFIDENT even when the change is applied, so the lead checks every step.
 *  - a team named in lower case that isn't used as a step ("a legal question").
 * Hardened after blind set 3 (only its failure patterns were seen, not its tickets):
 *  - quoted email history (">" lines, "On <date>, X wrote:", a "From:/Sent:" block,
 *    "-----Original Message-----") is not read at all;
 *  - a later comment withdrawing work by its subject ("we no longer need the access review")
 *    drops the one step written about it, and is always flagged;
 *  - "halve", "double", "triple" change a step's size when the result is whole days; "trim" or
 *    "extend" with no number leave it with no size; both are flagged, and a stale size never stays;
 *  - "between 3 and 5 days" is a range;
 *  - a condition reaches to the end of its sentence, and "only if" / "provided" after a step
 *    makes that step conditional;
 *  - a pronoun names a reviewer only when exactly one named person is in reach.
 * Reviewer names are matched exactly as the desk writes them, so "will" is not Will;
 * a short team name in capitals ("IT") is matched only in capitals; "3D" is not 3 days.
 *
 * Each text is read up to `MAX_TEXT_LENGTH` characters, and every step of the work is
 * linear or close to it in the length of the text, so pasted documents stay cheap.
 *
 * Nothing here imports from `@forge/*`, reads a clock or keeps state.
 */

/** Text past this many characters is not read; the parser says where it stopped. */
export const MAX_TEXT_LENGTH = 10_000;

/** A size above this many working days is read as unclear: a typo is likelier than a step that long. */
export const MAX_STEP_DAYS = 30;

/** The most confidence a result can have after a comment changed the steps: below the "check every step" line. */
const HUMBLE_CONFIDENCE = PARSER_CONFIDENT - 0.05;

// ---------------------------------------------------------------- finding things in text

interface Mark {
  start: number;
  end: number;
}

interface TeamMark extends Mark {
  /** The team's name as the desk writes it. */
  team: string;
  /** Written all in lower case though the desk's name has capitals: "the legal part", "a legal question". */
  weak: boolean;
}

type SizeProblem = 'tbd' | 'not-whole-days' | 'range' | 'too-long' | 'vague';

interface SizeMark extends Mark {
  /** Whole working days, or `null` when the text gives something else. */
  days: number | null;
  /** Why there are no whole days. */
  problem: SizeProblem | null;
  /** "1 day each": the size is for every unsized team named just before it in the sentence. */
  each: boolean;
  /** "2 more days", "another day", "an extra day on top", "add a day": days to add, not a new size. */
  additive: boolean;
  /** "knock a day off", "one less day": the days are taken away (hardening round 2). */
  subtract: boolean;
}

interface ReviewerMark extends Mark {
  /** The reviewer's name as the desk writes it, or `null` when the text names someone the desk doesn't have. */
  reviewer: string | null;
  /** For a pronoun ("has to be her"): no named person in reach, or more than one. `dependency`: a
   * person the step waits on ("once Ben signs off"), never its reviewer. */
  pronoun?: 'none' | 'many' | 'dependency';
}

const LETTER = '[\\p{L}\\p{N}]';
const NOT_LETTER = '[^\\p{L}\\p{N}]';

function escapeForPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A pattern that finds any of `names` as whole words, longest first. */
function wholeWords(names: readonly string[], caseSensitive: boolean): RegExp | null {
  const cleaned = [...new Set(names.map((name) => name.trim()).filter((name) => name !== ''))];
  if (cleaned.length === 0) return null;
  cleaned.sort((a, b) => b.length - a.length);
  return new RegExp(
    `(?<!${LETTER})(?:${cleaned.map(escapeForPattern).join('|')})(?!${LETTER})`,
    caseSensitive ? 'gu' : 'giu',
  );
}

/** Short names in capitals ("IT", "HR", "QA") are matched only in capitals, so "it" isn't the IT team. */
function isShortCapitals(name: string): boolean {
  return name.length <= 4 && name === name.toUpperCase() && name !== name.toLowerCase();
}

const NUMBER_WORDS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  another: 1,
};
const NUMBER = `(?:\\d+|${Object.keys(NUMBER_WORDS).join('|')})`;

// `\s*(?:-\s*)?` rather than `\s*-?\s*`: the second is quadratic on a long run of spaces.
const SIZE = new RegExp(
  `(?<!${LETTER}|[.,/])(?:x\\s?)?(\\d+(?:[.,]\\d+)?|half(?:\\s+a)?|${Object.keys(NUMBER_WORDS).join('|')})` +
    `\\s*(?:-\\s*)?(?:(?:more|extra|additional|further|less|fewer)\\s+)?(?:(?:working|business|full)\\s+)?` +
    `(days?|d|weeks?|wks?|w|hours?|hrs?|h)(?!${LETTER})`,
  'giu',
);

const NO_SIZE = new RegExp(
  `(?<!${LETTER})(?:(?:size|sizing|estimate|effort)\\s+(?:is\\s+)?)?` +
    `(?:tbd|tbc|tba|to be (?:decided|determined|confirmed|estimated|sized|agreed)|unsized|` +
    `not (?:yet )?(?:sized|estimated|scoped)|no estimate(?: yet)?|size unknown)(?!${LETTER})`,
  'giu',
);

const VAGUE = new RegExp(
  `(?<!${LETTER})(?:a\\s+)?(?:couple(?:\\s+of)?|few|several|some|many)\\s+(?:more\\s+)?(?:working\\s+)?days?(?!${LETTER})`,
  'giu',
);

/** "1-" or "2 or " just before a size: the size is a range. */
const RANGE_BEFORE = new RegExp(`(?:^|${NOT_LETTER})(${NUMBER}\\s*(?:-|–|—|to|or)\\s*)$`, 'iu');
/** "between 3 and " just before a size. */
const BETWEEN_BEFORE = new RegExp(`(?:^|${NOT_LETTER})between\\s+${NUMBER}\\s*(?:days?\\s+)?and\\s+$`, 'iu');
/** " or two" or " - 3" just after a size. */
const RANGE_AFTER = new RegExp(
  `^\\s*(?:-|–|—|to|or)\\s*${NUMBER}(?=\\s*(?:days?(?!${LETTER})|d(?!${LETTER})|[.,;:)]|$))`,
  'iu',
);
const EACH = new RegExp(`^\\s*(?:each|apiece)(?!${LETTER})`, 'iu');
/** Days to add to what is already planned: "2 more days", "an extra day", "another day ... on top of that". */
const ADDED = new RegExp(`(?<!${LETTER})(?:more|extra|additional|further)(?!${LETTER})`, 'iu');
/** "knock a day off", "take a day off", "one less day", "a day less": days to take away. */
const SUBTRACT_BEFORE = /(?:knock|take|shave|cut|trim|minus)\s+(?:off\s+)?$/iu;
const SUBTRACT_AFTER = new RegExp(`^\\s+(?:off|less|fewer)(?!${LETTER})`, 'iu');
const LESS_IN = new RegExp(`(?<!${LETTER})(?:less|fewer)(?!${LETTER})`, 'iu');
/** "add a day", "plus a day": days to add. */
const ADD_BEFORE = /(?:add|plus)\s+$/iu;
const ON_TOP = new RegExp(`^[^.!?;]*?(?<!${LETTER})(?:on\\s+top|in\\s+addition|added\\s+to)(?!${LETTER})`, 'iu');

function findSizes(text: string): SizeMark[] {
  const marks: SizeMark[] = [];
  for (const match of text.matchAll(SIZE)) {
    const amount = match[1].toLowerCase();
    const unit = match[2];
    const isDigits = /^\d/.test(amount);
    // "2d" is a size; "a d" is not, and nor is "3D model".
    if (unit.length === 1 && (!isDigits || unit !== unit.toLowerCase())) continue;
    const number = isDigits ? Number(amount.replace(',', '.')) : NUMBER_WORDS[amount];
    let start = match.index;
    let end = start + match[0].length;
    let problem: SizeProblem | null = null;
    if (!unit.toLowerCase().startsWith('d') || number === undefined || !Number.isInteger(number) || number <= 0) {
      problem = 'not-whole-days';
    } else if (number > MAX_STEP_DAYS) {
      problem = 'too-long';
    }
    // "between 3 and 5 days" is a range too (hardening, pattern 4).
    const between = BETWEEN_BEFORE.exec(text.slice(Math.max(0, start - 24), start));
    const before = RANGE_BEFORE.exec(text.slice(Math.max(0, start - 16), start)) ?? (between === null ? null : ([between[0], between[0]] as unknown as RegExpExecArray));
    const after = RANGE_AFTER.exec(text.slice(end, end + 16));
    if (before !== null || after !== null) {
      problem = 'range';
      if (before !== null) start -= before[1].length;
      if (after !== null) end += after[0].length;
    }
    marks.push({
      start,
      end,
      days: problem === null ? (number as number) : null,
      problem,
      each: EACH.test(text.slice(end, end + 12)),
      additive:
        amount === 'another' ||
        ADDED.test(match[0]) ||
        ON_TOP.test(text.slice(end, end + 48)) ||
        ADD_BEFORE.test(text.slice(Math.max(0, start - 8), start)),
      subtract: LESS_IN.test(match[0]) || SUBTRACT_BEFORE.test(text.slice(Math.max(0, start - 16), start)) || SUBTRACT_AFTER.test(text.slice(end, end + 8)),
    });
  }
  for (const match of text.matchAll(NO_SIZE)) {
    marks.push({ start: match.index, end: match.index + match[0].length, days: null, problem: 'tbd', each: false, additive: false, subtract: false });
  }
  for (const match of text.matchAll(VAGUE)) {
    marks.push({ start: match.index, end: match.index + match[0].length, days: null, problem: 'vague', each: false, additive: false, subtract: false });
  }
  marks.sort((a, b) => a.start - b.start || b.end - a.end);
  // Keep the first of any overlapping pair ("a couple of days" is one vague size, not also "of days").
  const kept: SizeMark[] = [];
  for (const mark of marks) if (kept.length === 0 || mark.start >= kept[kept.length - 1].end) kept.push(mark);
  return kept;
}

const BEFORE_NAME =
  /(?:only|just|must be|(?:has|have|needs?|got) to be|should be|assigned to|(?:done|reviewed|handled|signed off|signed) by)\s+$/iu;
/** A reviewer named as the one doing the work: "Ana only", "Priya needs a day with Privacy", "Ben will review it". */
const AFTER_NAME =
  /^\s+(?:only|must|has to|needs to|should|needs|takes|does|reviews|handles|owns|signs|will (?:need|take|do|review|handle|sign|own)|is (?:doing|taking|reviewing|handling|signing)|to (?:do|review|handle|sign|take|own))(?![\p{L}\p{N}])/iu;
/** A name the step waits on: "once Ben", "after Priya", "until Ana", "as soon as Ben". */
const WAITS_ON_BEFORE = /(?:once|after|when|until|before|as\s+soon\s+as)\s+$/iu;
const NAMED_SOMEONE = new RegExp(
  `(?:must be|(?:has|have|needs?|got) to be|should be|assigned to|(?:done|reviewed|handled) by)\\s+(\\p{Lu}[\\p{L}'-]+)`,
  'gu',
);
/** "...so it has to be him": the reviewer is the one named just before. */
const PRONOUN_CLAIM = new RegExp(
  `(?:(?:(?:has|have|needs?|got) to be|must be|should be)\\s+(?:him|her|them)|` +
    `(?:he|she)\\s+(?:should|must|has\\s+to|needs\\s+to|will|ought\\s+to)\\s+(?:do|take|review|handle|sign|own)\\s+(?:it|this|that)|` +
    `(?:him|her)\\s+personally)(?!${LETTER})`,
  'giu',
);
/** How far back a pronoun looks for the name it stands for. */
const PRONOUN_REACH = 300;
/** Capitalised words that follow "by" or "to be" without being a person. */
const NOT_A_PERSON = new Set(
  ('monday tuesday wednesday thursday friday saturday sunday january february march april may june july august ' +
    'september october november december jan feb mar apr jun jul aug sep sept oct nov dec today tomorrow eod cob ' +
    'end next the this that someone anyone').split(' '),
);

/** Reviewers the text ties a step to. A bare name is not enough. */
function findReviewers(text: string, desk: Desk, sentenceOf: (position: number) => number): ReviewerMark[] {
  const marks: ReviewerMark[] = [];
  const names: Mark[] = [];
  if (desk.reviewerPattern !== null) {
    for (const match of text.matchAll(desk.reviewerPattern)) {
      const start = match.index;
      const end = start + match[0].length;
      names.push({ start, end });
      const before = BEFORE_NAME.exec(text.slice(Math.max(0, start - 24), start));
      // "Could Will in Legal take it", "May from Privacy": a name that is also a word counts when a
      // team of the desk follows it (hardening round 2).
      const after = AFTER_NAME.exec(text.slice(end, end + 32)) ?? (desk.teamAfterName === null ? null : desk.teamAfterName.exec(text.slice(end, end + 40)));
      // "Legal 2 days once Ben signs off": a person this waits on, not this step's reviewer. Flagged,
      // never attached to a step (after blind set 7).
      const waitsOn = WAITS_ON_BEFORE.exec(text.slice(Math.max(0, start - 16), start));
      if (waitsOn !== null) {
        marks.push({ start: start - waitsOn[0].length, end: after === null ? end : end + after[0].length, reviewer: null, pronoun: 'dependency' });
        continue;
      }
      if (before === null && after === null) continue;
      marks.push({
        start: before === null ? start : start - before[0].length,
        end: after === null ? end : end + after[0].length,
        reviewer: match[0],
      });
    }
  }
  for (const match of text.matchAll(NAMED_SOMEONE)) {
    const name = match[1].toLowerCase();
    if (desk.reviewersLower.has(name) || desk.teams.has(name) || NOT_A_PERSON.has(name)) continue;
    marks.push({ start: match.index, end: match.index + match[0].length, reviewer: null });
  }
  for (const match of text.matchAll(PRONOUN_CLAIM)) {
    const end = match.index + match[0].length;
    const name = names[firstFrom(names, match.index) - 1];
    // Resolved only when exactly one named person is in reach: "Ana and Ben ...; he should do it"
    // could be either, so it is flagged, never guessed (hardening, pattern 7).
    const inReach = new Set(
      names.filter((candidate) => candidate.start < match.index && match.index - candidate.start <= PRONOUN_REACH).map((candidate) => text.slice(candidate.start, candidate.end)),
    );
    if (name === undefined || match.index - name.start > PRONOUN_REACH || inReach.size !== 1) {
      marks.push({ start: match.index, end, reviewer: null, pronoun: inReach.size > 1 ? 'many' : 'none' });
      continue;
    }
    const reviewer = text.slice(name.start, name.end);
    const sentence = sentenceOf(name.start);
    // Already tied by "Sam owns..." in the same sentence: one mark is enough.
    if (marks.some((mark) => mark.reviewer === reviewer && sentenceOf(mark.start) === sentence)) continue;
    marks.push({ start: name.start, end, reviewer });
  }
  return marks.sort((a, b) => a.start - b.start);
}

function findTeams(text: string, desk: Desk): TeamMark[] {
  const marks: TeamMark[] = [];
  const patterns: [RegExp | null, boolean][] = [
    [desk.teamPattern, false],
    [desk.capitalTeamPattern, true],
  ];
  for (const [pattern, caseSensitive] of patterns) {
    if (pattern === null) continue;
    for (const match of text.matchAll(pattern)) {
      const written = match[0];
      const team = caseSensitive ? written : (desk.teams.get(written.toLowerCase()) ?? written);
      marks.push({
        start: match.index,
        end: match.index + written.length,
        team,
        weak: written === written.toLowerCase() && team !== team.toLowerCase(),
      });
    }
  }
  marks.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept: TeamMark[] = [];
  for (const mark of marks) if (kept.length === 0 || mark.start >= kept[kept.length - 1].end) kept.push(mark);
  return kept;
}

/** Splits text into pieces at `breaker`. */
function pieces(text: string, breaker: RegExp): Mark[] {
  const found: Mark[] = [];
  let start = 0;
  for (const match of text.matchAll(breaker)) {
    const end = match.index + match[0].length;
    if (end > start) found.push({ start, end });
    start = end;
  }
  if (start < text.length || found.length === 0) found.push({ start, end: text.length });
  return found;
}

/** Index of the last item whose start is at or before `position` (0 when none is). Binary search. */
function indexAt(starts: readonly number[], position: number): number {
  let low = 0;
  let high = starts.length - 1;
  let found = 0;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (starts[middle] <= position) {
      found = middle;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return found;
}

/** Index of the first mark starting at or after `position` (the length when none does). Binary search. */
function firstFrom(marks: readonly Mark[], position: number): number {
  let low = 0;
  let high = marks.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (marks[middle].start < position) low = middle + 1;
    else high = middle;
  }
  return low;
}

// A full stop inside a number ("1.5") does not end a sentence.
const SENTENCE_BREAK = /[.!?]+(?=\s|$)|\n+/g;
const CLAUSE_BREAK = /[.!?,;]+(?=\s|$)|\n+/g;

/** Work described in the past: context, not this request's steps. */
const PAST = new RegExp(
  `(?:^|${NOT_LETTER})(?:took|spent|last\\s+time|previously|used\\s+to|last\\s+(?:week|month|quarter|year))(?!${LETTER})`,
  'iu',
);
/**
 * "needed 5 days", "Security had 4 days": a past size. Not past: "Legal review needed." (no size),
 * "after Privacy has had two days" (an order), and planning words ("I had Legal down for 3 days").
 */
const PAST_SIZE = new RegExp(
  `(?:^|${NOT_LETTER})(?<!(?:has|have|'ve|will\\s+have)\\s+)(?:needed|required|was|were|had)\\s+(?:[^\\s,.;]+\\s+){0,3}?(?:for\\s+)?${NUMBER}\\s*(?:days?|d)(?!${LETTER})`,
  'iu',
);
const PLANNED = new RegExp(
  `(?<!${LETTER})(?:down\\s+for|pencil(?:l?ed)?\\s+in|planned|booked|scheduled|allowed|allocated|budgeted)(?!${LETTER})`,
  'iu',
);
/** Text pointing back at another ticket named earlier: "that one", "the note on that ticket". */
const BACK_REF = new RegExp(
  `(?<!${LETTER})(?:(?:that|the\\s+other|the\\s+earlier|the\\s+previous|the\\s+old)\\s+(?:one|ticket|request|issue|case)|` +
    `that\\s+ticket's|its\\s+(?:note|description|comment))(?!${LETTER})`,
  'iu',
);
/** Another ticket's key, like "OPS-412": the sentence is about that ticket. */
const TICKET_KEY = /(?<![\p{L}\p{N}])[A-Z][A-Z0-9]{1,9}-\d+(?![\p{L}\p{N}])/u;
/** A condition. A team named after one, in the same clause, is not a step. */
const CONDITION = new RegExp(
  `(?<!${LETTER})(?:unless|if|in\\s+case|provided(?:\\s+that)?|assuming|depending\\s+on|whether)(?!${LETTER})`,
  'iu',
);
/** A restriction that opens the clause after a step: "only if ...", "provided ...", "as long as ...". */
// Only words that restrict the step before them; "unless Security raises a concern" after a step
// is about what happens next, and that step stays (flagged, as before).
const TRAILING_CONDITION = new RegExp(`^\\s*(?:but\\s+|and\\s+)?(?:only\\s+(?:if|when)|provided(?:\\s+that)?|as\\s+long\\s+as|on\\s+condition\\s+that)(?!${LETTER})`, 'iu');
const PARALLEL = new RegExp(
  `(?<!${LETTER})(?:in\\s+parallel|at\\s+the\\s+same\\s+time|simultaneously|concurrently|side\\s+by\\s+side)(?!${LETTER})`,
  'giu',
);
const NEGATION_BEFORE = new RegExp(
  `(?:^|${NOT_LETTER})((?:skip(?:ping)?|no|not|without|except|excluding|exclude|drop(?:ping)?|` +
    `cancel(?:l?ed|l?ing)?|remove|scrap|delete|strike|take\\s+out|forget(?:\\s+about)?|` +
    `(?:won'?t|will\\s+not)\\s+need|(?:do|does|did)(?:n'?t|\\s+not)\\s+need|no\\s+need\\s+for|no\\s+longer\\s+needs?)\\s+(?:the\\s+|any\\s+|a\\s+)?)$`,
  'iu',
);
const NEGATION_AFTER = new RegExp(
  `^\\s*(?:(?:review|sign-?off|check)\\s+)?(?:is\\s+|are\\s+)?(?:not\\s+(?:needed|required|necessary)|` +
    `isn'?t\\s+(?:needed|required)|aren'?t\\s+(?:needed|required)|no\\s+longer\\s+needed|cancell?ed|` +
    `can\\s+be\\s+(?:skipped|dropped|removed|cancell?ed)|unnecessary)(?!${LETTER})`,
  'iu',
);
/** Going back to a team: "back to Legal", "Security again". */
const REPEAT_BEFORE = /(?:back\s+to|return(?:s|ed|ing)?\s+(?:it\s+|this\s+)?to|once\s+more\s+(?:to|with)|another\s+(?:round|pass|look)\s+(?:with|from|by))\s+(?:the\s+)?$/iu;
const REPEAT_AFTER = new RegExp(`^\\s+(?:again|once\\s+more|a\\s+second\\s+time)(?!${LETTER})`, 'iu');
/** Words after a lower-case team name that make it a step: "the legal part", "legal review". */
const STEP_WORD = new RegExp(
  `^\\s+(?:part|review|reviews|step|sign-?off|check|team|work|approval|stage)(?!${LETTER})`,
  'iu',
);
/** A comment correcting what was written: "sorry, I meant...", "correction:", "should be...". */
const CORRECTION = new RegExp(
  `(?<!${LETTER})(?:sorry|i\\s+meant|meant\\s+to\\s+say|correction|typo|should\\s+(?:be|have\\s+said|read)|to\\s+correct|actually|` +
    `make\\s+(?:it|that)|instead|revised|updated?|re-?estimated?|properly|not\\s+${NUMBER})(?!${LETTER})`,
  'iu',
);
/** What a correction is about: "for the DPIA", "on the contract". */
const ABOUT = /^\s+(?:for|on|of)\s+(?:the\s+|our\s+|their\s+)?([\p{L}][\p{L}\p{N}-]*(?:\s+[\p{L}][\p{L}\p{N}-]*){0,2})/u;
const ADJACENT = /^[\s:,(–-]{0,4}$/u;
const OF_JOIN = /^\s+(?:of|for|from|with|to|off)\s+(?:the\s+|our\s+|their\s+)?$/iu;
const AFTER_LEAD = /(?:^|[\s(,;])(?:once|after|when|following|as soon as)\s+(?:the\s+|their\s+|our\s+)?$/iu;

// ---------------------------------------------------------------- reading one piece of text

/** A team mention with the size written for it, if any. */
interface TeamRef {
  mark: TeamMark;
  size: SizeMark | null;
  sentence: number;
  clause: number;
  /** Context, not a step of this request: past work, or a sentence about another ticket. */
  context: boolean;
  /** Named inside a condition ("unless Security raises a concern"). */
  conditional: boolean;
  /** Going back to a team that already has a step ("back to Legal"). */
  repeat: boolean;
  /** The words that rule the team out ("skip", "not needed"), or `null`. */
  negation: Mark | null;
}

interface Reading {
  text: string;
  /** The text as read: quoted email history blanked out, same positions as `text`. */
  scan: string;
  source: SourceRef;
  refs: TeamRef[];
  reviewers: { mark: ReviewerMark; ref: TeamRef | null }[];
  /** Sizes written without a team the desk has. */
  looseSizes: SizeMark[];
  sentences: Mark[];
  /** Where each sentence starts, in order, for binary search. */
  sentenceStartList: number[];
  sentenceStarts: Set<number>;
  clauses: Mark[];
  clauseStarts: number[];
  /** Per clause: context (past work, another ticket) or not. */
  contextClause: boolean[];
  /** Conditions to point the lead at ("unless Security raises a concern", "if needed"). */
  conditions: Mark[];
  /** Where reading stopped, when the text was longer than `MAX_TEXT_LENGTH`. */
  cut: Mark | null;
  /** The text names another ticket's key. */
  mentionsTicket: boolean;
  /** "In parallel" and the like. */
  parallel: Mark[];
}

interface Desk {
  /** Team names, matched whatever the capitals. */
  teamPattern: RegExp | null;
  /** Short team names in capitals, matched only as written. */
  capitalTeamPattern: RegExp | null;
  /** Lower-case name to the desk's spelling. */
  teams: Map<string, string>;
  /** Reviewer names, matched only as written. */
  reviewerPattern: RegExp | null;
  /** " in Legal", " from the Privacy team": a team right after a name. */
  teamAfterName: RegExp | null;
  reviewersLower: Set<string>;
}

function distance(a: Mark, b: Mark): number {
  if (a.end <= b.start) return b.start - a.end;
  if (b.end <= a.start) return a.start - b.end;
  return 0;
}

/** A lower-case team name counts only when it is used as a step: sized right there, or followed by "part", "review"... */
function usedAsStep(text: string, mark: TeamMark, sizes: readonly SizeMark[]): boolean {
  if (STEP_WORD.test(text.slice(mark.end, mark.end + 16))) return true;
  const next = sizes[firstFrom(sizes, mark.end)];
  if (next !== undefined && next.start - mark.end <= 4 && ADJACENT.test(text.slice(mark.end, next.start))) return true;
  const previous = sizes[firstFrom(sizes, mark.start) - 1];
  return previous !== undefined && mark.start - previous.end <= 24 && OF_JOIN.test(text.slice(previous.end, mark.start));
}

function negationAround(text: string, mark: TeamMark, clause: Mark): Mark | null {
  const from = Math.max(clause.start, mark.start - 32);
  const before = NEGATION_BEFORE.exec(text.slice(from, mark.start));
  const after = NEGATION_AFTER.exec(text.slice(mark.end, mark.end + 40));
  if (before === null && after === null) return null;
  return {
    start: before === null ? mark.start : mark.start - before[1].length,
    end: after === null ? mark.end : mark.end + after[0].length,
  };
}

/** A clause without its trailing punctuation and spaces. */
function trimmed(text: string, mark: Mark): Mark {
  let end = mark.end;
  while (end > mark.start && /[\s.,;:!?]/u.test(text[end - 1])) end -= 1;
  return { start: mark.start, end };
}

/**
 * Quoted email history is older text, not this request's steps: lines starting with ">", and
 * everything from an "On <date>, X wrote:" line, an Outlook "From:" header block ("From:" with
 * "Sent:" or "Date:" just below) or a "-----Original Message-----" line onward. It is blanked out
 * with spaces, so every position in the text stays where it was (hardening, pattern 1).
 */
const QUOTE_LINE = /^[ \t]*>.*$/gmu;
const HISTORY_START = new RegExp(
  [
    '^[ \\t]*On\\s[^\\n]{0,160}\\bwrote:[ \\t]*$',
    '^[ \\t]*-{2,}\\s*(?:Original|Forwarded)\\s+Message\\s*-{2,}',
    '^[ \\t]*From:[^\\n]*\\n(?:[^\\n]*\\n){0,2}?[ \\t]*(?:Sent|Date):',
  ].join('|'),
  'mu',
);
export function withoutQuotedHistory(text: string): string {
  const blank = (part: string) => part.replace(/[^\n]/gu, ' ');
  let cleaned = text.replace(QUOTE_LINE, blank);
  const history = HISTORY_START.exec(cleaned);
  if (history !== null) cleaned = cleaned.slice(0, history.index) + blank(cleaned.slice(history.index));
  return cleaned;
}

function read(fullText: string, source: SourceRef, desk: Desk): Reading {
  const text = withoutQuotedHistory(fullText.length > MAX_TEXT_LENGTH ? fullText.slice(0, MAX_TEXT_LENGTH) : fullText);
  const sentences = pieces(text, SENTENCE_BREAK);
  const sentenceStartList = sentences.map((sentence) => sentence.start);
  const sentenceOf = (position: number) => indexAt(sentenceStartList, position);
  const ticketSentence = sentences.map((sentence) => TICKET_KEY.test(text.slice(sentence.start, sentence.end)));
  // A sentence pointing back at a ticket named earlier ("The note on that one reads...") is context too.
  let ticketSeen = false;
  const contextSentence = sentences.map((sentence, index) => {
    const isContext = ticketSentence[index] || (ticketSeen && BACK_REF.test(text.slice(sentence.start, sentence.end)));
    if (ticketSentence[index]) ticketSeen = true;
    return isContext;
  });
  const clauses = pieces(text, CLAUSE_BREAK);
  const clauseStarts = clauses.map((clause) => clause.start);
  const contextClause = clauses.map((clause) => {
    const words = text.slice(clause.start, clause.end);
    const past = (PAST.test(words) || PAST_SIZE.test(words)) && !PLANNED.test(words);
    return past || contextSentence[sentenceOf(clause.start)];
  });
  /**
   * Where a condition starts in each clause, or -1. A condition reaches to the end of its sentence
   * ("If the feed has emails, Privacy needs 1 day": Privacy is conditional though a comma comes
   * between), and one written after a step ("Security 2 days, only if they host our data") makes
   * the clause just before it, in the same sentence, conditional too (hardening, pattern 5).
   */
  const ownCondition = clauses.map((clause) => {
    const match = CONDITION.exec(text.slice(clause.start, clause.end));
    return match === null ? -1 : clause.start + match.index;
  });
  const conditionAt = clauses.map((clause, index) => {
    if (ownCondition[index] !== -1) return ownCondition[index];
    const sentence = sentenceOf(clause.start);
    for (let back = index - 1; back >= 0 && sentenceOf(clauses[back].start) === sentence; back -= 1) {
      if (ownCondition[back] !== -1) return clause.start;
    }
    const nextClause = clauses[index + 1];
    if (nextClause !== undefined && sentenceOf(nextClause.start) === sentence && TRAILING_CONDITION.test(text.slice(nextClause.start, nextClause.end))) {
      return clause.start;
    }
    return -1;
  });

  const sizes = findSizes(text);
  const refs: TeamRef[] = findTeams(text, desk)
    .filter((mark) => !mark.weak || usedAsStep(text, mark, sizes))
    .map((mark) => {
      const clause = indexAt(clauseStarts, mark.start);
      return {
        mark,
        size: null,
        sentence: sentenceOf(mark.start),
        clause,
        context: contextClause[clause],
        conditional: conditionAt[clause] !== -1 && mark.start > conditionAt[clause],
        repeat:
          REPEAT_BEFORE.test(text.slice(Math.max(0, mark.start - 24), mark.start)) ||
          REPEAT_AFTER.test(text.slice(mark.end, mark.end + 16)),
        negation: negationAround(text, mark, clauses[clause]),
      };
    });
  const taken = new Set<SizeMark>();

  // 1. "3 days of Security": a size joined to the team right after it.
  let next = 0;
  for (const size of sizes) {
    while (next < refs.length && refs[next].mark.start < size.end) next += 1;
    const ref = refs[next];
    if (ref === undefined || ref.size !== null || ref.mark.start - size.end > 24) continue;
    const between = text.slice(size.end, ref.mark.start);
    // "a one-day Legal read": a hyphenated size right before the team is that team's size.
    const hyphenated = /^\s+$/u.test(between) && text.slice(size.start, size.end).includes('-');
    if (OF_JOIN.test(between) || hyphenated) {
      ref.size = size;
      taken.add(size);
    }
  }
  // 2. Otherwise the first size after the team's name and before the next team's.
  let from = 0;
  refs.forEach((ref, index) => {
    if (ref.size !== null) return;
    const nextTeam = refs[index + 1]?.mark.start ?? text.length;
    while (from < sizes.length && sizes[from].start < ref.mark.end) from += 1;
    for (let k = from; k < sizes.length && sizes[k].start < nextTeam; k += 1) {
      if (taken.has(sizes[k])) continue;
      let chosen = sizes[k];
      // "Legal (24h SLA) 2 days": hours or weeks first, then whole days before the next team: the
      // whole days are the step's size, and the hours are left over to be flagged (review note L2-11).
      if (chosen.problem === 'not-whole-days') {
        for (let later = k + 1; later < sizes.length && sizes[later].start < nextTeam; later += 1) {
          if (!taken.has(sizes[later]) && sizes[later].problem === null) {
            chosen = sizes[later];
            break;
          }
        }
      }
      ref.size = chosen;
      if (!chosen.each) taken.add(chosen);
      break;
    }
  });
  // 3. "Legal and Privacy, 1 day each": the size also goes to the unsized teams just before it.
  const refStarts = refs.map((ref) => ref.mark.start);
  for (const size of sizes) {
    if (!size.each) continue;
    const sentence = sentenceOf(size.start);
    for (let index = refs.length > 0 ? indexAt(refStarts, size.start) : -1; index >= 0; index -= 1) {
      const ref = refs[index];
      if (ref.mark.start > size.start) continue;
      if (ref.sentence !== sentence) break;
      if (ref.size === size) continue;
      if (ref.size !== null) break;
      ref.size = size;
    }
    taken.add(size);
  }

  // The step a named reviewer belongs to: the nearest step in the same sentence, measured
  // from the step as written, so "Legal 2 days (Ana only), then Privacy" ties Ana to Legal.
  const extent = (ref: TeamRef): Mark =>
    ref.size === null || ref.size.each
      ? ref.mark
      : { start: Math.min(ref.mark.start, ref.size.start), end: Math.max(ref.mark.end, ref.size.end) };
  const reviewers = findReviewers(text, desk, sentenceOf).map((mark) => {
    const sentence = sentenceOf(mark.end - 1);
    const around = refs.length > 0 ? indexAt(refStarts, mark.end) : 0;
    let best: TeamRef | null = null;
    let bestDistance = Infinity;
    for (let index = Math.max(0, around - 2); index <= Math.min(refs.length - 1, around + 2); index += 1) {
      const ref = refs[index];
      if (ref.sentence !== sentence || ref.conditional) continue;
      const gap = distance(extent(ref), mark);
      if (gap < bestDistance) {
        best = ref;
        bestDistance = gap;
      }
    }
    return { mark, ref: best };
  });

  // Conditions worth pointing at: in a sentence that names a team.
  const sentencesWithTeams = new Set(refs.map((ref) => ref.sentence));
  const conditions = clauses
    .map((clause, index) => ({ clause, at: conditionAt[index] }))
    .filter(({ at }) => at !== -1 && sentencesWithTeams.has(sentenceOf(at)))
    .map(({ clause, at }) => trimmed(text, { start: at, end: clause.end }));

  const assigned = new Set(refs.map((ref) => ref.size));
  return {
    text: fullText,
    scan: text,
    source,
    refs,
    reviewers,
    looseSizes: sizes.filter((size) => !taken.has(size) && !assigned.has(size)),
    sentences,
    sentenceStartList,
    sentenceStarts: new Set(sentenceStartList),
    clauses,
    clauseStarts,
    contextClause,
    conditions,
    cut: fullText.length > MAX_TEXT_LENGTH ? { start: MAX_TEXT_LENGTH, end: Math.min(fullText.length, MAX_TEXT_LENGTH + 60) } : null,
    mentionsTicket: ticketSeen,
    parallel: [...text.matchAll(PARALLEL)].map((match) => ({ start: match.index, end: match.index + match[0].length })),
  };
}

function span(reading: Reading, start: number, end: number): TextSpan {
  return { source: reading.source, start, end, text: reading.text.slice(start, end) };
}

function spanOfRef(reading: Reading, ref: TeamRef): TextSpan {
  const start = ref.size === null ? ref.mark.start : Math.min(ref.mark.start, ref.size.start);
  const end = ref.size === null ? ref.mark.end : Math.max(ref.mark.end, ref.size.end);
  return span(reading, start, end);
}

// ---------------------------------------------------------------- the coverage rule

/** A word that changes a size ("off" and "back" are too common to count: "signs off", "back to Legal"). */
const CHANGE_WORD = `(?<!${LETTER})(?:knock|add|added|less|fewer|more|extra|halve|halved|half|double|doubled|twice|triple|trim|cut|reduce|extend|shorten)(?!${LETTER})`;
/** Numbers, number words, words that change a size, and "they": they matter in a sentence about the steps. */
const COVERED_WORDS = new RegExp(
  `(?<!${LETTER})(?:\\d+(?:[.,]\\d+)?|${Object.keys(NUMBER_WORDS)
    .filter((word) => word !== 'a' && word !== 'an')
    .join('|')}|half|couple|few|knock|add|added|halve|halved|less|fewer|more|double|doubled|twice|triple|tripled|extra|trim|they|them)(?!${LETTER})`,
  'giu',
);
/** Pronouns that can only mean one person: they always matter ("we need her signature"). */
const PERSON_PRONOUN = new RegExp(`(?<!${LETTER})(?:she|he|her|hers|his|him)(?!${LETTER})`, 'giu');
/** A word that changes a size: in a flagged sentence about one step, that step keeps no size. */
const CHANGES_SIZE = new RegExp(
  `(?<!${LETTER})(?:knock|off|add|added|less|fewer|more|extra|halve|halved|half|double|doubled|twice|triple|trim|cut|reduce|extend|shorten)(?!${LETTER})`,
  'iu',
);
/** A size unit after a number: the sentence is about time. */
const UNIT_WORD = new RegExp(`(?<!${LETTER})(?:days?|d|weeks?|wks?|w|hours?|hrs?|h)(?!${LETTER})`, 'iu');
const MONTH = '(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*';
/**
 * Numbers that can never be a size: dates, times, years, ticket keys, money, percentages, list
 * markers ("1)", "2."), and the old figure in "3 days, not 2". They are accounted for, not skipped.
 */
const NEVER_A_SIZE = new RegExp(
  [
    // "this one", "the one", "one of": a pronoun, not a number.
    `(?<!${LETTER})(?:this|that|the|which|any|every|each|no|first|last|other|another|same|right|wrong|new|old)\\s+one(?!${LETTER})`,
    `(?<!${LETTER})one\\s+of(?!${LETTER})`,
    // Who wrote a comment: "02/Jan/27 Tara:", "Dana (Sales):" at the start of a line (first, so a date does not take its start).
    `(?:^|(?<=\\n))[ \\t]*(?:\\d{1,2}/\\p{L}{3}/\\d{2,4}[ \\t]+)?\\p{Lu}\\p{L}+(?:[ \\t]+\\p{Lu}\\p{L}+)?(?:[ \\t]*\\([^)\\n]*\\))?:`,
    `\\d{1,2}[/.-](?:\\d{1,2}|${MONTH})[/.-]\\d{2,4}`,
    `\\d{4}-\\d{2}-\\d{2}`,
    `\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}(?:\\s+\\d{4})?`,
    `${MONTH}\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?`,
    `\\d{1,2}[:.]\\d{2}(?:\\s*[ap]\\.?m\\.?)?`,
    `\\d{1,2}\\s*[ap]\\.?m\\.?`,
    `(?<!${LETTER})(?:19|20)\\d{2}(?!${LETTER}|\\d)`,
    `[A-Z][A-Z0-9]+-\\d+`,
    `[$€£₹]\\s?\\d[\\d,.]*(?:\\s*(?:k|m|bn))?`,
    `\\d[\\d,.]*\\s*(?:%|percent|usd|eur|gbp|inr|k\\b)`,
    `(?:^|(?<=\\s))\\d{1,2}[.)](?=\\s)`,
    `,?\\s*(?:not|instead\\s+of|rather\\s+than)\\s+(?:\\d+|${Object.keys(NUMBER_WORDS).join('|')})(?:\\s*(?:days?|d))?(?!${LETTER})`,
  ].join('|'),
  'giu',
);

/** Sorted, merged spans, to ask "is this place covered?" in log time. */
function mergedSpans(quotes: readonly Mark[]): Mark[] {
  const sorted = [...quotes].sort((a, b) => a.start - b.start);
  const merged: Mark[] = [];
  for (const quote of sorted) {
    const last = merged[merged.length - 1];
    if (last !== undefined && quote.start <= last.end) last.end = Math.max(last.end, quote.end);
    else merged.push({ start: quote.start, end: quote.end });
  }
  return merged;
}

/** Only spaces between two places: "Legal 1 day more" - the "more" belongs to the quote it touches. */
const TOUCHING = /^[ \t]{0,3}$/u;

/**
 * The words of `reading` that matter to the steps but that no step uses and no flag quotes: one flag
 * per sentence (or table row) holding them, quoting the whole sentence so the lead sees them in place.
 * Quoted email history is checked too: it is not read, but a step in it is flagged, not lost.
 * Linear in the text: every list is sorted, and each place is found by a binary search.
 */
function uncovered(reading: Reading, desk: Desk, steps: Draft[], unread: Unread[]): Unread[] {
  const text = reading.text.slice(0, MAX_TEXT_LENGTH);
  const key = JSON.stringify(reading.source);
  const same = (quote: TextSpan) => JSON.stringify(quote.source) === key;
  const stepQuotes = steps.flatMap((step) => step.spans.filter(same).map((quote) => ({ quote, team: step.team })));
  const covered = mergedSpans([...stepQuotes.map(({ quote }) => quote), ...unread.map((entry) => entry.span).filter(same)]);
  const never = mergedSpans([...text.matchAll(NEVER_A_SIZE)].map((match) => ({ start: match.index, end: match.index + match[0].length })));
  const within = (spans: Mark[], mark: Mark, touch: boolean): boolean => {
    const at = firstFrom(spans, mark.end) - 1;
    const before = spans[at];
    if (before !== undefined && before.end > mark.start) return true;
    if (!touch) return false;
    if (before !== undefined && TOUCHING.test(text.slice(before.end, mark.start))) return true;
    const after = spans[at + 1];
    return after !== undefined && TOUCHING.test(text.slice(mark.end, after.start));
  };
  const isCovered = (mark: Mark) => within(covered, mark, true);
  const isNever = (mark: Mark) => {
    const at = firstFrom(never, mark.start + 1) - 1;
    return at >= 0 && never[at].start <= mark.start && mark.end <= never[at].end;
  };
  const marksOf = (pattern: RegExp | null): Mark[] =>
    pattern === null ? [] : [...text.matchAll(pattern)].map((match) => ({ start: match.index, end: match.index + match[0].length }));

  const sentences = pieces(text, SENTENCE_BREAK);
  const sentenceOf = (at: number) => Math.max(0, firstFrom(sentences, at + 1) - 1);
  const count = sentences.length;
  const flagged = new Array<boolean>(count).fill(false);
  const aboutSteps = sentences.map((sentence) => UNIT_WORD.test(text.slice(sentence.start, sentence.end)));
  const namedHere = new Array<boolean>(count).fill(false);
  const pronounHere = new Array<boolean>(count).fill(false);
  const maybeHere = new Array<boolean>(count).fill(false);
  /** The teams whose steps quote words in each sentence. */
  const evidence = sentences.map(() => new Set<string>());
  for (const { quote, team } of stepQuotes) {
    for (let index = sentenceOf(quote.start); index < count && sentences[index].start < quote.end; index += 1) evidence[index].add(team);
  }

  // A named person always matters; one a step uses lets "she" in that sentence point at them.
  // A name some step already has as its reviewer is used, wherever it is written again.
  const reviewers = new Set(steps.map((step) => step.reviewer));
  for (const mark of marksOf(desk.reviewerPattern)) {
    const index = sentenceOf(mark.start);
    aboutSteps[index] = true;
    if (isNever(mark)) continue;
    if (isCovered(mark) || reviewers.has(text.slice(mark.start, mark.end))) namedHere[index] = true;
    else flagged[index] = true;
  }
  // A team matters unless the sentence already gives that team's step its evidence.
  for (const mark of [desk.teamPattern, desk.capitalTeamPattern].flatMap(marksOf)) {
    const index = sentenceOf(mark.start);
    aboutSteps[index] = true;
    if (isNever(mark) || isCovered(mark)) continue;
    const written = text.slice(mark.start, mark.end);
    if (!evidence[index].has(desk.teams.get(written.toLowerCase()) ?? written)) flagged[index] = true;
  }
  for (const mark of marksOf(PERSON_PRONOUN)) if (!isCovered(mark)) pronounHere[sentenceOf(mark.start)] = true;
  for (const mark of marksOf(COVERED_WORDS)) if (!isNever(mark) && !isCovered(mark)) maybeHere[sentenceOf(mark.start)] = true;

  const flags: Unread[] = [];
  sentences.forEach((sentence, index) => {
    const matters = flagged[index] || (pronounHere[index] && !namedHere[index]) || (maybeHere[index] && aboutSteps[index]);
    if (!matters) return;
    const words = text.slice(sentence.start, sentence.end);
    const from = sentence.start + (words.length - words.trimStart().length);
    const to = sentence.start + words.trimEnd().length;
    if (to > from) flags.push({ why: 'unclear', span: span(reading, from, to) });
  });
  return flags;
}

/** Days, or a word that changes a size, in a flag: "a day", "2 days", "knock", "add", "halve". */
const SIZE_TOUCH = new RegExp(`${SIZE.source}|${CHANGE_WORD}`, 'giu');
const CHANGE_ONLY = new RegExp(CHANGE_WORD, 'iu');

/**
 * A flag touches a step's size when one of its clauses holds days or a size-change word outside the
 * step's own quotes, and is about that step: it names the step's team, or (naming no team) its
 * sentence names that team or the step's subject, or there is one step and the clause changes a size.
 * Then the step keeps no size: never the old number (final round, after blind set 6). Not for a team
 * the desk doesn't have, or for words about past work or another ticket: those are not this size.
 */
function clearTouchedSize(flag: Unread, steps: Draft[], desk: Desk, readings: Map<string, { reading: Reading; sentences: Mark[] }>): void {
  if (flag.why === 'team-unknown') return;
  const source = JSON.stringify(flag.span.source);
  const found = readings.get(source);
  const reading = found?.reading;
  const sentence = found === undefined ? null : (found.sentences[firstFrom(found.sentences, flag.span.start + 1) - 1] ?? null);
  const sentenceWords = reading === undefined || sentence === null ? flag.span.text : reading.text.slice(sentence.start, sentence.end);
  if (PAST.test(sentenceWords) || new RegExp(TICKET_KEY.source, 'u').test(sentenceWords)) return;
  for (const clause of pieces(flag.span.text, CLAUSE_BREAK)) {
    const words = flag.span.text.slice(clause.start, clause.end);
    const offset = flag.span.start + clause.start;
    const touches = [...words.matchAll(SIZE_TOUCH)].map((match) => ({ start: offset + match.index, end: offset + match.index + match[0].length }));
    if (touches.length === 0) continue;
    let targets: Draft[];
    const teams = new Set(findTeams(words, desk).map((mark) => mark.team));
    if (teams.size > 1) continue;
    if (teams.size === 1) targets = steps.filter((step) => teams.has(step.team));
    else {
      const sentenceTeams = new Set(findTeams(sentenceWords, desk).map((mark) => mark.team));
      if (sentenceTeams.size > 1) continue;
      const subject = sentenceWords
        .toLowerCase()
        .split(/[^\p{L}\p{N}]+/u)
        .filter((word) => word.length >= 4 && !COMMON_WORDS.has(word));
      const bySubject = subject.length === 0 ? [] : steps.filter((step) => subject.some((word) => step.around.includes(word)));
      targets =
        sentenceTeams.size === 1
          ? steps.filter((step) => sentenceTeams.has(step.team))
          : bySubject.length > 0
            ? bySubject
            : steps.length === 1 && CHANGE_ONLY.test(words)
              ? steps
              : [];
      // A new size in a comment that can't be tied to one step ("the review should be three days
      // altogether"): no step keeps a size other than it (after blind set 7).
      if (targets.length === 0 && sentenceTeams.size === 0 && flag.span.source.kind === 'comment') {
        const revised = findSizes(words).find((size) => size.days !== null)?.days ?? null;
        const used = steps.flatMap((step) => step.spans.filter((quote) => JSON.stringify(quote.source) === source));
        const free = touches.some((touch) => !used.some((quote) => quote.start <= touch.start && touch.end <= quote.end));
        if (revised !== null && free) for (const step of steps) if (step.days !== null && step.days !== revised) step.days = null;
        continue;
      }
    }
    // A team with several steps and no way to tell which is meant: none keeps its old size. Found
    // without a team name (subject, or the one step), exactly one step must match.
    if (targets.length === 0 || (teams.size === 0 && targets.length !== 1)) continue;
    // Days some step already took as its size ("back to Legal for one more day" is the new visit's)
    // are not a change to another step.
    const used = steps.flatMap((step) => step.spans.filter((quote) => JSON.stringify(quote.source) === source));
    const free = touches.filter((touch) => !used.some((quote) => quote.start <= touch.start && touch.end <= quote.end));
    if (free.length === 0) continue;
    for (const step of targets) {
      if (step.days === null) continue;
      const own = step.spans.filter((quote) => JSON.stringify(quote.source) === source);
      if (own.some((quote) => quote.start === flag.span.start && quote.end === flag.span.end)) continue;
      step.days = null;
    }
  }
}

/** What an empty answer points at: the description, else the first text there is. */
function noStepsSpan(readings: Reading[]): TextSpan {
  const reading = readings.find((candidate) => candidate.text.trim() !== '') ?? readings[0];
  const start = reading.text.length - reading.text.trimStart().length;
  return span(reading, start, Math.max(start, reading.text.trimEnd().length));
}

// ---------------------------------------------------------------- putting the steps together

interface Draft {
  team: string;
  days: number | null;
  reviewer: string | null;
  spans: TextSpan[];
  /** Why there is no size, for the "couldn't read" list. `null` when there is one. */
  noSize: { why: Unread['why']; span: TextSpan } | null;
  /** The mention it came from, to place it in the order written. */
  ref: TeamRef | null;
  /** The words around it, lower case, to match a comment's "for the DPIA". */
  around: string;
  /** Every size it has had, oldest first, so "the figure I sent first" can be found (round 2). */
  history: number[];
}

function sizeOf(reading: Reading, ref: TeamRef): Pick<Draft, 'days' | 'noSize'> {
  if (ref.size === null) return { days: null, noSize: { why: 'size-missing', span: span(reading, ref.mark.start, ref.mark.end) } };
  if (ref.size.days !== null) return { days: ref.size.days, noSize: null };
  return {
    days: null,
    noSize: {
      why: ref.size.problem === 'tbd' ? 'size-missing' : 'unclear',
      span: span(reading, ref.size.start, ref.size.end),
    },
  };
}

/** A mention that can become a step: not ruled out, not context, not inside a condition. */
const usable = (ref: TeamRef) => ref.negation === null && !ref.context && !ref.conditional;

function clauseText(reading: Reading, ref: TeamRef): string {
  const clause = reading.clauses[ref.clause];
  return reading.text.slice(clause.start, clause.end).toLowerCase();
}

/** Steps written in one piece of text, in the order the words put them. */
function draftsFrom(reading: Reading, includeBare: boolean): { drafts: Draft[]; moved: TextSpan[] } {
  const refs = reading.refs.filter(usable);
  const sizedTeams = new Set(refs.filter((ref) => ref.size !== null).map((ref) => ref.mark.team));
  const bareTeams = new Set<string>();
  const drafts: Draft[] = [];
  for (const ref of refs) {
    if (ref.size === null) {
      // A team named without a size is a step only if the text never sizes that team, or the
      // words say the request goes back to it ("then Security again").
      const seen = sizedTeams.has(ref.mark.team) || bareTeams.has(ref.mark.team);
      if (!includeBare || (seen && !ref.repeat)) continue;
      bareTeams.add(ref.mark.team);
    }
    const sized = sizeOf(reading, ref);
    drafts.push({
      team: ref.mark.team,
      reviewer: null,
      spans: [spanOfRef(reading, ref)],
      ref,
      around: clauseText(reading, ref),
      history: sized.days === null ? [] : [sized.days],
      ...sized,
    });
  }

  const moved: TextSpan[] = [];
  // "Legal once Finance have done theirs", "Legal after Security": the team written after "after"
  // goes just before the team written before it, so "A after B after C" reads C, B, A.
  const written = [...drafts];
  for (let index = 1; index < written.length; index += 1) {
    const later = written[index];
    const ref = later.ref as TeamRef;
    const sentence = reading.sentences[ref.sentence];
    if (!AFTER_LEAD.test(reading.text.slice(Math.max(sentence.start, ref.mark.start - 32), ref.mark.start))) continue;
    const before = written[index - 1];
    if ((before.ref as TeamRef).sentence !== ref.sentence) continue;
    drafts.splice(drafts.indexOf(later), 1);
    drafts.splice(drafts.indexOf(before), 0, later);
    moved.push(later.spans[0]);
  }
  // "Security 1 day, but Legal first".
  for (const first of written) {
    const ref = first.ref as TeamRef;
    if (!/^\s+first(?![\p{L}\p{N}])/iu.test(reading.text.slice(ref.mark.end, ref.mark.end + 12))) continue;
    if (drafts[0] === first) continue;
    drafts.splice(drafts.indexOf(first), 1);
    drafts.unshift(first);
    moved.push(first.spans[0]);
  }
  return { drafts, moved };
}

/** Words in a comment that say the steps may no longer apply. The parser points at them. */
const SECOND_THOUGHTS =
  /(?<![\p{L}\p{N}])(?:withdr[ae]wn?|cancell?ed|no longer needed|no longer need|not needed|duplicate of|on hold|skip|drop|scrap|no need for|doesn'?t need|does not need)(?![\p{L}\p{N}])[^.!?\n]*/giu;

/** A comment withdrawing work by its subject: "we no longer need the access review", "scrap the laptop part". */
const WITHDRAW_WORK =
  /(?<![\p{L}\p{N}])(?:no\s+longer\s+(?:need|want)(?:s|ed)?|(?:do|does|did)(?:n'?t|\s+not)\s+need|won'?t\s+need|no\s+need\s+for|not\s+needed\s+for|scrap(?:ped)?|skip(?:ped)?|cancel(?:l?ed)?|drop(?:ped)?|withdr[ae]wn?|remove|forget(?:\s+about)?|take\s+out|leave\s+out)\s+(?:the\s+|our\s+|that\s+|this\s+|any\s+)?([\p{L}][\p{L}\p{N}-]*(?:\s+[\p{L}][\p{L}\p{N}-]*){0,2})/giu;
/** A withdrawal after its subject: "the DPIA can be dropped", "the vendor review is no longer needed". */
const WITHDRAW_AFTER =
  /(?<![\p{L}\p{N}-])([\p{L}][\p{L}\p{N}-]{0,40}(?:\s+[\p{L}][\p{L}\p{N}-]{0,40}){0,2})\s+(?:is|are|can\s+be|could\s+be|has\s+been|have\s+been|was|were|will\s+be)\s+(?:no\s+longer\s+(?:needed|required)|not\s+(?:needed|required)|cancell?ed|dropped|scrapped|skipped|withdrawn|off)(?![\p{L}\p{N}])/giu;
/** A size changed by a factor: "halve the Security booking", "double it", "cut it in half". */
const MULTIPLY =
  /(?<![\p{L}\p{N}])(halve|halved|double|doubled|triple|tripled|twice\s+as\s+(?:long|much)|cut\s+(?:it\s+|that\s+|them\s+)?in\s+half)(?![\p{L}\p{N}])/iu;
/** Words pointing back at a step already named: "double it", "trim their time", "the booking". */
const POINTS_BACK = /(?<![\p{L}\p{N}])(?:it|them|their|its|the\s+(?:booking|review|step|estimate|time|size))(?![\p{L}\p{N}])/iu;
/** A size changed without a number: "trim their time", "extend the review". */
const ADJUST =
  /(?<![\p{L}\p{N}])(?:trim|cut|reduce|shorten|lower|extend|increase|lengthen|stretch|bump\s+up|more\s+time|less\s+time)(?![\p{L}\p{N}-])/iu;

/** A correction going back to an earlier figure: "the figure I sent first", "the original estimate". */
const BACK_TO_FIRST =
  /(?<![\p{L}\p{N}])(?:(?:figure|number|estimate|size)\s+I\s+(?:sent|gave|said|wrote)\s+(?:first|originally|before)|(?:the\s+)?original\s+(?:figure|estimate|size|number)|go\s+back\s+to\s+(?:the\s+)?(?:first|original)|as\s+I\s+(?:first|originally)\s+(?:said|wrote|sent)|revert(?:\s+to)?)(?![\p{L}\p{N}])/iu;
/** "make that five", "change it to 4": a number with no unit, setting a size. */
const BARE_NUMBER = new RegExp(
  `(?<!${LETTER})(?:make\\s+(?:it|that)|change\\s+(?:it|that)\\s+to|should\\s+be)\\s+(\\d+|${Object.keys(NUMBER_WORDS).filter((word) => word !== 'a' && word !== 'an' && word !== 'another').join('|')})(?![\\s-]*(?:days?|d|hours?|hrs?|h|weeks?|wks?|w|%)(?!${LETTER}))(?![\\p{L}\\p{N}.,])`,
  'iu',
);

/** Words too common to tie a correction to a step. */
const COMMON_WORDS = new Set(['the', 'and', 'for', 'day', 'days', 'one', 'this', 'that', 'part', 'step', 'review', 'work']);

/**
 * Reads the steps of one request. See the top of this file for the rules.
 * Same input, same output; it never throws on odd text.
 */
export function parseSteps(input: ParseInput): ParseResult {
  const normalTeams = input.teamNames.filter((name) => !isShortCapitals(name.trim()));
  const desk: Desk = {
    teamPattern: wholeWords(normalTeams, false),
    capitalTeamPattern: wholeWords(input.teamNames.filter((name) => isShortCapitals(name.trim())), true),
    teams: new Map(normalTeams.map((name) => [name.trim().toLowerCase(), name.trim()])),
    reviewerPattern: wholeWords(input.reviewerNames, true),
    teamAfterName:
      input.teamNames.length === 0
        ? null
        : new RegExp(`^\\s+(?:in|from|on|at)\\s+(?:the\\s+)?(?:${[...input.teamNames].sort((a, b) => b.length - a.length).map((name) => escapeForPattern(name.trim())).join('|')})(?![\\p{L}\\p{N}])`, 'iu'),
    reviewersLower: new Set(input.reviewerNames.map((name) => name.trim().toLowerCase())),
  };
  const unread: Unread[] = [];
  let doubts = 0;
  /**
   * Set when a comment changes the steps (resizes, adds, removes) or mentions another ticket. The
   * change is applied, but confidence stays below PARSER_CONFIDENT so the lead checks every step.
   */
  let humble = false;
  /**
   * What lowered the confidence without being a flag of its own (a comment's change, a reordering,
   * a step read from the summary). Rule: confidence below 1.0 always comes with something to check,
   * so if nothing else is flagged these are (round 2).
   */
  const checks: TextSpan[] = [];
  /** Every desk reviewer named anywhere in the request so far, for "it has to be her" (round 2). */
  const mentioned = new Set<string>();
  const noteNames = (reading: Reading): void => {
    if (desk.reviewerPattern === null) return;
    for (const match of reading.scan.matchAll(desk.reviewerPattern)) mentioned.add(match[0]);
  };

  const nameReviewer = (steps: Draft[], reading: Reading, entry: Reading['reviewers'][number]): void => {
    const where = span(reading, entry.mark.start, entry.mark.end);
    // A pronoun with no name near it: the one person named anywhere in the request, if only one is.
    if (entry.mark.pronoun === 'dependency') {
      unread.push({ why: 'unclear', span: where });
      return;
    }
    const reviewer = entry.mark.reviewer ?? (entry.mark.pronoun === 'none' && mentioned.size === 1 ? [...mentioned][0] : null);
    if (reviewer === null) {
      unread.push({ why: entry.mark.pronoun === undefined ? 'reviewer-unknown' : 'unclear', span: where });
      return;
    }
    const sameMention = steps.filter((step) => step.ref !== null && step.ref === entry.ref);
    const sameTeam = entry.ref === null ? [] : steps.filter((step) => step.team === entry.ref?.mark.team);
    const target =
      sameMention.length === 1
        ? sameMention[0]
        : sameTeam.length === 1
          ? sameTeam[0]
          : entry.ref === null && steps.length === 1
            ? steps[0]
            : null;
    if (target === null) {
      unread.push({ why: 'unclear', span: where });
      return;
    }
    target.reviewer = reviewer;
    target.spans.push(where);
  };

  /** "Compliance 2 days": a size next to a capitalised word that isn't one of the desk's teams. */
  const teamUnknown = (reading: Reading, size: SizeMark): TextSpan | null => {
    const before = /(\p{Lu}[\p{L}-]+)[\s:,(-]*$/u.exec(reading.text.slice(Math.max(0, size.start - 30), size.start));
    const after = /^\s+(?:of|for)\s+(\p{Lu}[\p{L}-]+)/u.exec(reading.text.slice(size.end, size.end + 30));
    const knownTeam = before !== null && (desk.teams.has(before[1].toLowerCase()) || input.teamNames.includes(before[1]));
    if (before !== null && !knownTeam && !reading.sentenceStarts.has(size.start - before[0].length)) {
      return span(reading, size.start - before[0].length, size.end);
    }
    if (after !== null) return span(reading, size.start, size.end + after[0].length);
    return null;
  };

  /** What every piece of text can flag, whatever its source. */
  const flagAlways = (reading: Reading): void => {
    for (const ref of reading.refs) {
      if (ref.negation !== null) {
        const extent = spanOfRef(reading, ref);
        unread.push({
          why: 'unclear',
          span: span(reading, Math.min(ref.negation.start, extent.start), Math.max(ref.negation.end, extent.end)),
        });
      } else if (ref.context && !ref.conditional) {
        unread.push({ why: 'unclear', span: spanOfRef(reading, ref) });
      }
    }
    for (const mark of reading.conditions) unread.push({ why: 'unclear', span: span(reading, mark.start, mark.end) });
    for (const mark of reading.parallel) unread.push({ why: 'unclear', span: span(reading, mark.start, mark.end) });
    if (reading.cut !== null) unread.push({ why: 'unclear', span: span(reading, reading.cut.start, reading.cut.end) });
  };

  // 1. The description says what the steps are.
  const description = read(input.description, { kind: 'description' }, desk);
  /** Every text read, for the coverage pass at the end. */
  const readings: Reading[] = [description];
  const first = draftsFrom(description, true);
  let steps = first.drafts;
  checks.push(...first.moved);
  noteNames(description);
  for (const entry of description.reviewers) nameReviewer(steps, description, entry);
  for (const size of description.looseSizes) {
    unread.push({ why: teamUnknown(description, size) === null ? 'unclear' : 'team-unknown', span: teamUnknown(description, size) ?? span(description, size.start, size.end) });
  }
  flagAlways(description);

  // 2. Comments, oldest first, correct it. Context (past work, other tickets) corrects nothing.
  for (const comment of input.comments) {
    const reading = read(comment.body, { kind: 'comment', commentId: comment.id }, desk);
    readings.push(reading);
    noteNames(reading);
    if (reading.mentionsTicket) {
      humble = true;
      const key = TICKET_KEY.exec(reading.scan);
      if (key !== null) checks.push(span(reading, key.index, key.index + key[0].length));
    }
    for (const ref of reading.refs) {
      const sameTeam = steps.filter((step) => step.team === ref.mark.team);
      if (ref.negation !== null && !ref.context && !ref.conditional) {
        // "Privacy is no longer needed": remove the one Privacy step (it is also flagged).
        if (sameTeam.length === 1) steps = steps.filter((step) => step !== sameTeam[0]);
        humble = true;
        checks.push(spanOfRef(reading, ref));
        continue;
      }
      if (!usable(ref)) continue;
      const evidence = spanOfRef(reading, ref);
      if (ref.repeat) {
        // A return visit ("send it back to Legal for one more day") is a new step, not a change to
        // the one Legal already has. It goes after the step its sentence says it follows
        // ("once Privacy clears it"); if that can't be told, it goes last and the lead is told.
        const visit: Draft = {
          team: ref.mark.team,
          reviewer: null,
          spans: [evidence],
          ref: null,
          around: clauseText(reading, ref),
          history: [],
          ...sizeOf(reading, ref),
        };
        if (visit.days !== null) visit.history.push(visit.days);
        checks.push(evidence);
        const anchor = reading.refs
          .filter((other) => other !== ref && other.sentence === ref.sentence && other.mark.start < ref.mark.start)
          .at(-1);
        const anchorSteps = anchor === undefined ? [] : steps.filter((step) => step.team === anchor.mark.team);
        if (anchorSteps.length === 1) {
          steps.splice(steps.indexOf(anchorSteps[0]) + 1, 0, visit);
        } else {
          steps.push(visit);
          unread.push({ why: 'unclear', span: evidence });
        }
        doubts += 1;
        humble = true;
        continue;
      }
      if (ref.size === null) continue;
      if (sameTeam.length === 0) {
        const added = sizeOf(reading, ref);
        steps.push({ team: ref.mark.team, reviewer: null, spans: [evidence], ref: null, around: clauseText(reading, ref), history: added.days === null ? [] : [added.days], ...added });
        doubts += 1;
        humble = true;
        checks.push(evidence);
      } else if (sameTeam.length === 1 && (ref.size.additive || ref.size.subtract)) {
        // "Legal will need another day on top", "knock a day off Security": add to, or take from, the
        // size already there. A result it can't be sure of leaves no size, never the old one (round 2).
        const step = sameTeam[0];
        const change = ref.size.days === null ? null : ref.size.subtract ? -ref.size.days : ref.size.days;
        const result = step.days === null || change === null ? null : step.days + change;
        if (result !== null && result >= 1 && result <= MAX_STEP_DAYS) {
          step.days = result;
          step.history.push(result);
          checks.push(evidence);
        } else {
          step.days = null;
          step.noSize = { why: 'unclear', span: evidence };
        }
        step.spans.push(evidence);
        doubts += 1;
        humble = true;
      } else if (sameTeam.length === 1) {
        const sized = sizeOf(reading, ref);
        if (sized.days !== sameTeam[0].days || sized.noSize !== null) {
          Object.assign(sameTeam[0], sized);
          if (sized.days !== null) sameTeam[0].history.push(sized.days);
          checks.push(evidence);
          sameTeam[0].spans.push(evidence);
          doubts += 1;
          humble = true;
          // A new size with no word saying it corrects the old one could as well be another visit:
          // keep it, but don't let it pass silently.
          const sentence = reading.sentences[ref.sentence];
          if (!CORRECTION.test(reading.text.slice(sentence.start, sentence.end))) unread.push({ why: 'unclear', span: evidence });
        } else {
          // The same size again ("Confirming Legal 2 days"): it backs the step, so the step quotes it.
          sameTeam[0].spans.push(evidence);
        }
      } else {
        // The team has two steps and the comment doesn't say which one it means.
        unread.push({ why: 'unclear', span: evidence });
      }
    }
    // A size with no team: a correction to the one step it points at, or something to check.
    for (const size of reading.looseSizes) {
      const unknownTeam = teamUnknown(reading, size);
      if (unknownTeam !== null) {
        unread.push({ why: 'team-unknown', span: unknownTeam });
        continue;
      }
      const where = span(reading, size.start, size.end);
      const clause = indexAt(reading.clauseStarts, size.start);
      const sentence = reading.sentences[indexAt(reading.sentenceStartList, size.start)];
      const isCorrection = CORRECTION.test(reading.text.slice(sentence.start, sentence.end));
      // "Another day on top", with no team: which step it adds to can't be told.
      if (size.days === null || size.additive || reading.contextClause[clause] || !isCorrection) {
        unread.push({ why: 'unclear', span: where });
        continue;
      }
      const about = ABOUT.exec(reading.text.slice(size.end, size.end + 60));
      const words = (about?.[1] ?? '')
        .toLowerCase()
        .split(/\s+/u)
        .filter((word) => word.length >= 3 && !COMMON_WORDS.has(word));
      const pointed = words.length === 0 ? [] : steps.filter((step) => words.some((word) => step.around.includes(word)));
      const target = pointed.length === 1 ? pointed[0] : pointed.length === 0 && words.length === 0 && steps.length === 1 ? steps[0] : null;
      if (target === null) {
        unread.push({ why: 'unclear', span: where });
        continue;
      }
      target.days = size.days;
      target.history.push(size.days);
      checks.push(where);
      humble = true;
      target.noSize = null;
      target.spans.push(span(reading, size.start, about === null ? size.end : size.end + about[0].length));
      doubts += 1;
    }
    // Work withdrawn by its subject, not its team (hardening, pattern 2): the one step written about
    // that subject is dropped; if it can't be told which, nothing is dropped. Either way it is flagged.
    for (const match of [...reading.scan.matchAll(WITHDRAW_WORK), ...reading.scan.matchAll(WITHDRAW_AFTER)]) {
      const written = match[1].toLowerCase().split(/\s+/u);
      // A team named in it ("no need for the Privacy check") points at that team's step; otherwise
      // its subject words point at the one step written about them (final round, after blind set 6).
      const teams = new Set(written.map((word) => desk.teams.get(word)).filter((team): team is string => team !== undefined));
      const words = written.filter((word) => word.length >= 3 && !COMMON_WORDS.has(word) && !desk.teams.has(word));
      const pointed =
        teams.size > 0
          ? steps.filter((step) => teams.has(step.team))
          : words.length === 0
            ? []
            : steps.filter((step) => words.some((word) => step.around.includes(word)));
      if (pointed.length === 1) steps = steps.filter((step) => step !== pointed[0]);
      // Flagged whether or not it could tell which step: a cancellation is never passed over.
      if (pointed.length > 0 || teams.size > 0 || words.length > 0) {
        unread.push({ why: 'unclear', span: span(reading, match.index, match.index + match[0].length) });
        humble = true;
      }
    }
    // Sizes changed by a factor, or by words with no number (hardening, pattern 3).
    for (const sentence of reading.sentences) {
      const words = reading.scan.slice(sentence.start, sentence.end);
      const factorMatch = MULTIPLY.exec(words);
      const adjust = factorMatch === null ? ADJUST.exec(words) : null;
      if (factorMatch === null && adjust === null) continue;
      const teamsHere = [...new Set(reading.refs.filter((ref) => usable(ref) && sentence.start <= ref.mark.start && ref.mark.start < sentence.end).map((ref) => ref.mark.team))];
      // "We had to cut costs" is not about a step: with no team named, only "it", "that", "their
      // time"... pointing back at the one step counts (less noise, final round).
      if (teamsHere.length === 0 && !(steps.length === 1 && POINTS_BACK.test(words))) continue;
      const candidates = teamsHere.length === 1 ? steps.filter((step) => step.team === teamsHere[0]) : teamsHere.length === 0 && steps.length === 1 ? steps : [];
      const hit = factorMatch ?? (adjust as RegExpExecArray);
      const where = span(reading, sentence.start + hit.index, sentence.start + hit.index + hit[0].length);
      unread.push({ why: 'unclear', span: where });
      humble = true;
      if (candidates.length !== 1) continue;
      const step = candidates[0];
      step.spans.push(where);
      if (factorMatch !== null) {
        const word = factorMatch[1].toLowerCase();
        const factor = word.startsWith('halve') || word.includes('half') ? 0.5 : word.startsWith('triple') ? 3 : 2;
        const result = step.days === null ? null : step.days * factor;
        if (result !== null && Number.isInteger(result) && result >= 1 && result <= MAX_STEP_DAYS) {
          step.days = result;
          step.history.push(result);
          step.noSize = null;
          continue;
        }
      } else if (findSizes(words).some((size) => size.days !== null)) {
        continue; // a number is given: the size rules above already used it
      }
      // Changed, but not to a number it can be sure of: no size, never the old one (pattern 4).
      step.days = null;
      step.noSize = { why: 'unclear', span: where };
    }
    // A correction of a correction (round 2): "use the figure I sent first" goes back to the first
    // size that step had; "make that five" sets it. Either way the lead is asked to check.
    for (const sentence of reading.sentences) {
      const words = reading.scan.slice(sentence.start, sentence.end);
      const back = BACK_TO_FIRST.exec(words);
      const bare = back === null ? BARE_NUMBER.exec(words) : null;
      if (back === null && bare === null) continue;
      const hit = (back ?? bare) as RegExpExecArray;
      const where = span(reading, sentence.start + hit.index, sentence.start + hit.index + hit[0].length);
      unread.push({ why: 'unclear', span: where });
      humble = true;
      const teamsHere = [...new Set(reading.refs.filter((ref) => usable(ref) && sentence.start <= ref.mark.start && ref.mark.start < sentence.end).map((ref) => ref.mark.team))];
      const candidates = teamsHere.length === 1 ? steps.filter((step) => step.team === teamsHere[0]) : teamsHere.length === 0 && steps.length === 1 ? steps : [];
      if (candidates.length !== 1) continue;
      const step = candidates[0];
      step.spans.push(where);
      const amount = back !== null ? step.history[0] : /^\d+$/u.test(hit[1]) ? Number(hit[1]) : NUMBER_WORDS[hit[1].toLowerCase()];
      if (amount !== undefined && Number.isInteger(amount) && amount >= 1 && amount <= MAX_STEP_DAYS) {
        step.days = amount;
        step.noSize = null;
        step.history.push(amount);
      } else {
        step.days = null;
        step.noSize = { why: 'unclear', span: where };
      }
    }
    for (const entry of reading.reviewers) nameReviewer(steps, reading, entry);
    flagAlways(reading);
    for (const match of reading.scan.matchAll(SECOND_THOUGHTS)) {
      unread.push({ why: 'unclear', span: span(reading, match.index, match.index + match[0].trimEnd().length) });
    }
  }

  // 3. Only if nothing else names a step: the summary, where a team must come with a size.
  let fromSummary = false;
  if (steps.length === 0) {
    const summary = read(input.summary, { kind: 'summary' }, desk);
    const fallback = draftsFrom(summary, false);
    steps = fallback.drafts;
    fromSummary = steps.length > 0;
    checks.push(...fallback.moved);
    if (fromSummary) checks.push(...steps.map((step) => step.spans[0]));
    for (const entry of summary.reviewers) nameReviewer(steps, summary, entry);
    if (fromSummary) {
      flagAlways(summary);
      readings.push(summary);
    }
  }

  for (const step of steps) if (step.noSize !== null) unread.push(step.noSize);
  // The coverage rule (coord, after blind set 5): every team, number, size-change word, name, pronoun
  // and table row is used by a step or flagged with its exact words. Nothing is skipped silently.
  for (const reading of readings) {
    for (const flag of uncovered(reading, desk, steps, unread)) {
      unread.push(flag);
      // A size change it could not read ("knock one off for Security"): never keep the old size.
      if (!CHANGES_SIZE.test(flag.span.text)) continue;
      const named = new Set(findTeams(flag.span.text, desk).map((mark) => mark.team));
      if (named.size !== 1) continue;
      const pointed = steps.filter((step) => named.has(step.team));
      if (pointed.length === 1 && pointed[0].days !== null && !pointed[0].spans.some((quote) => quote.source === flag.span.source && quote.start >= flag.span.start && quote.end <= flag.span.end)) {
        pointed[0].days = null;
      }
    }
  }
  // No steps is never a quiet answer: the lead is asked to add them.
  if (steps.length === 0 && unread.length === 0) unread.push({ why: 'unclear', span: noStepsSpan(readings) });
  // Final round (after blind set 6): any flag that touches a step's size leaves it with no size,
  // unless the flag is the very words the step's size was just taken from.
  {
    // Each text split into sentences once, found by binary search: thousands of flags stay fast.
    const bySource = new Map(readings.map((reading) => [JSON.stringify(reading.source), { reading, sentences: pieces(reading.text, SENTENCE_BREAK) }]));
    for (const flag of unread) clearTouchedSize(flag, steps, desk, bySource);
  }
  // No flag inside another flag of the same kind and text (less noise). One sort and one sweep:
  // tens of thousands of flags on hostile text stay fast.
  {
    const order = unread.map((entry, index) => ({ entry, index, key: `${entry.why}|${JSON.stringify(entry.span.source)}` }));
    order.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : a.entry.span.start - b.entry.span.start || b.entry.span.end - a.entry.span.end));
    const inside = new Set<number>();
    let reach = { key: '', end: -1 };
    for (const { entry, index, key } of order) {
      if (key === reach.key && entry.span.end <= reach.end) inside.add(index);
      else if (key !== reach.key || entry.span.end > reach.end) reach = { key, end: entry.span.end };
    }
    // Of two equal flags the first is kept: the sweep marks only the later one.
    const kept = unread.filter((_, index) => !inside.has(index));
    unread.length = 0;
    unread.push(...kept);
  }
  // No flag twice (round 2).
  const flagKey = (entry: Unread) => `${entry.why}|${JSON.stringify(entry.span.source)}|${entry.span.start}|${entry.span.end}`;
  const seenFlags = new Set<string>();
  for (let index = 0; index < unread.length; index += 1) {
    if (seenFlags.has(flagKey(unread[index]))) unread.splice(index--, 1);
    else seenFlags.add(flagKey(unread[index]));
  }

  const parsed: ParsedStep[] = steps.map(({ team, days, reviewer, spans }) => ({ team, days, reviewer, spans }));
  let confidence =
    // A reordering follows fixed rules from the words ("Legal once Finance have done theirs"): it costs
    // no confidence, since there is nothing for the lead to check (round 2: no silent drops).
    parsed.length === 0 ? 0 : 1 - 0.25 * unread.length - 0.05 * doubts - (fromSummary ? 0.3 : 0);
  if (parsed.length > 0) confidence = Math.max(0.05, Math.round(confidence * 100) / 100);
  if (humble && parsed.length > 0) confidence = Math.min(confidence, HUMBLE_CONFIDENCE);
  // Rule (round 2): confidence below 1.0 always says what to check. If nothing is flagged yet, the
  // changes, reorderings or summary reading that lowered it are.
  if (parsed.length > 0 && confidence < 1 && unread.length === 0) {
    for (const check of checks) {
      const entry: Unread = { why: 'unclear', span: check };
      if (!seenFlags.has(flagKey(entry))) {
        seenFlags.add(flagKey(entry));
        unread.push(entry);
      }
    }
  }
  return { steps: parsed, confidence, unread };
}
