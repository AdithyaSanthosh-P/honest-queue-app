/**
 * The agent's authority boundary, in the words it is given (final review, B2 and bonus strategy).
 * The agent has no tool that accepts, places, reorders or changes a calendar; these tests pin
 * that the prompt and both skills say so, name who can (a desk lead, in the request's panel),
 * and offer what the agent can do instead. Plus the tool counts every file states, read from
 * the manifest, and the six-step demo the agent is shown with.
 * Verify: `npx vitest run test/actions/authority.test.ts`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';

const app = join(__dirname, '..', '..');
const read = (file: string) => readFileSync(join(app, file), 'utf8').replace(/\r\n/g, '\n');
/** Prose wraps at any space: compare with every run of spaces and line breaks as one space. */
const flat = (file: string) => read(file).replace(/\s+/g, ' ');

const manifest = parse(read('manifest.yml')) as { modules: Record<string, Array<{ actions?: string[]; tools?: string[] }>> };
const agentActions = manifest.modules['rovo:agent'][0].actions ?? [];
const mcpTools = manifest.modules['rovo:mcp'][0].tools ?? [];
const WORDS = ['no', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];

const PROMPT = 'rovo/agent/prompt.txt';
const SKILL = 'rovo/skills/rush-request-triage/SKILL.md';
const OPEN_SKILL = '../skills-open/honest-queue/skill.md';
const SCRIPT = 'rovo/agent/scripted-questions.md';

/** The refusal section: from its heading words to the next blank line or heading. */
function refusal(file: string): string {
  const text = read(file);
  const start = text.search(/asked to accept, place, reorder or change a calendar/i);
  expect(start, `${file} has the refusal rule`).toBeGreaterThanOrEqual(0);
  const rest = text.slice(start);
  const end = rest.search(/\n\s*\n|\n---|\n#/);
  return (end < 0 ? rest : rest.slice(0, end)).replace(/\s+/g, ' ');
}

describe('the authority boundary (final review, B2)', () => {
  it('the manifest gives the agent no tool that accepts, places or reorders', () => {
    for (const key of agentActions) expect(key).not.toMatch(/accept|place|reorder|approve|calendar|absence/);
  });

  for (const file of [PROMPT, SKILL, OPEN_SKILL]) {
    it(`${file}: asked to accept, place, reorder or change a calendar, it says it can't, who can, and what it can do instead`, () => {
      const rule = refusal(file);
      expect(rule).toMatch(/can(no|')t/i);
      expect(rule).toMatch(/only a desk lead can approve/i);
      expect(rule).toMatch(/request's Honest Queue panel in Jira/i);
      expect(rule).toMatch(/compare/i);
      expect(rule).toMatch(/explain/i);
      expect(rule).toMatch(/draft/i);
      // Never pretends: no "done", no "I've placed", no promise to do it later.
      expect(rule).toMatch(/never say[^.]*(done|accepted|placed)/i);
    });

    it(`${file}: answers come from tool results, and no date is invented`, () => {
      const text = flat(file);
      expect(text).toMatch(/(only from (what )?(your |the )?tool|from tool (replies|results)|every date comes from the tools)/i);
      expect(text).toMatch(/never [^.]*invent[^.]*date/i);
    });
  }

  // Wave 2 follow-up: the draft offered after a refusal is text in the chat. There is no decision
  // yet and the person may not be a lead, so it must never lead to `save-customer-draft`.
  for (const file of [PROMPT, SKILL, OPEN_SKILL]) {
    it(`${file}: the draft it offers instead is written in the chat, and nothing is saved or sent`, () => {
      const rule = refusal(file);
      expect(rule).toMatch(/in the chat/i);
      expect(rule).toMatch(/nothing is saved or sent/i);
    });
  }

  it('the prompt keeps save-customer-draft for section F, never for a refusal', () => {
    expect(refusal(PROMPT)).toMatch(/`save-customer-draft` is only for section F/);
  });
});

describe("explain-date is the current plan only (Astra's second review, section 9)", () => {
  for (const file of [PROMPT, SKILL, OPEN_SKILL]) {
    it(`${file}: a date in an offer comes from compare-offers, never from explain-date`, () => {
      const text = flat(file);
      expect(text).toMatch(/plan as it is now|current plan/i);
      expect(text).toMatch(/Never (answer a question about an offer with|use) `explain-date`/);
    });
  }

  it('the prompt has Rovo\'s review card before save-customer-draft runs (docs/spikes/T-007.md)', () => {
    expect(flat(PROMPT)).toMatch(/review card[^.]*runs only once they confirm/i);
  });
});

describe('tool counts match the manifest (final review, section 5)', () => {
  it('the manifest declares seven agent actions and five MCP tools', () => {
    expect(agentActions).toHaveLength(7);
    expect(mcpTools).toHaveLength(5);
  });

  it('the files that state a count state the right one, and none states a wrong one', () => {
    expect(flat(SCRIPT)).toContain(`${WORDS[agentActions.length]} actions`);
    expect(flat(SCRIPT)).toContain(`${WORDS[mcpTools.length]} of them are also MCP tools`);
    expect(flat(OPEN_SKILL)).toMatch(new RegExp(`${WORDS[mcpTools.length]} tools`, 'i'));
    const wrong = WORDS.filter((_, n) => n !== agentActions.length && n !== mcpTools.length && n !== agentActions.length - mcpTools.length).join('|');
    for (const file of [PROMPT, SKILL, OPEN_SKILL, SCRIPT, 'src/handlers/actions.ts', 'shared/actions.ts']) {
      expect(flat(file), file).not.toMatch(new RegExp(`\\b(${wrong}) (read-only )?(MCP )?(tools|actions)\\b`, 'i'));
    }
  });
});

describe('the six-step demo (final review, B2)', () => {
  const script = read(SCRIPT);

  it('has the six steps in order, each with its expected tool', () => {
    const steps = [...script.matchAll(/^### Step (\d)\b.*$/gm)].map((match) => Number(match[1]));
    expect(steps).toEqual([1, 2, 3, 4, 5, 6]);
    const tools = ['`compare-offers`', 'no tool', 'no tool', 'in Jira', '`get-decision`', '`save-customer-draft`'];
    const sections = script.split(/^### Step \d\b/m).slice(1);
    sections.forEach((section, index) => expect(section, `step ${index + 1}`).toContain(tools[index]));
  });

  it('gives the expected answers from the sample desk, and invents no transcript', () => {
    const text = script.replace(/\s+/g, ' ');
    // Step 1: the top breaks Globex's promise (Thu 7 Jan, promised Wed 6 Jan).
    expect(text).toMatch(/HQSA-2[^.]*Globex[^.]*Thu 7 Jan/);
    // Step 5: why Umbrella moved, from the record: Thu 7 Jan to Fri 8 Jan, still by its promise.
    expect(text).toContain('Thu 7 Jan to Fri 8 Jan');
    expect(text).toContain(
      'At place 3, the rush request finishes Wed 6 Jan, by its promised date of Wed 6 Jan, and no other request newly misses its promised date. At the top of the queue, it would have finished Tue 5 Jan, and 1 other request would have newly missed its promised date. 4 other requests still moved.',
    );
    expect(text).toMatch(/to record on site/i);
  });

  const step = (n: number) => script.split(/^### Step \d\b/m)[n].replace(/\s+/g, ' ');

  it('step 3: the offered draft is in the chat only, so the refusal never leads to a saved draft', () => {
    expect(step(3)).toMatch(/in the chat/i);
    expect(step(3)).toMatch(/nothing is saved or sent/i);
  });

  it('step 4 quotes only labels the request panel shows', () => {
    const panel = read('src/frontend/request/CompareSection.tsx');
    for (const label of ['Compare offers', 'Choose this offer', 'Kind of reason', 'Reason', 'Accept']) {
      expect(panel, `the panel has "${label}"`).toContain(label);
      expect(step(4), `step 4 quotes "${label}"`).toContain(`"${label}"`);
    }
    // The merged card's heading, as the panel words it on the sample desk (groupHeading in words.ts;
    // judge-path.test.ts pins /^At place 3: .*the fairest place$/), and its "Fairest" badge.
    const words = read('src/frontend/request/words.ts');
    for (const phrase of ['the highest place where nobody newly misses a promise', "'the fairest place'", "text: 'Fairest'"]) expect(words, phrase).toContain(phrase);
    expect(step(4)).toContain('"At place 3: the highest place where nobody newly misses a promise, and the fairest place"');
    expect(step(4)).toContain('"Fairest"');
    // The reason names no other request (Astra's second review, 11): Wednesday signing.
    expect(step(4)).toContain('Wednesday signing deadline. Existing commitments protected.');
    expect(script).not.toMatch(/Signing on Thursday/);
    expect(step(4)).toContain('"A deal or contract deadline"');
    // Not on screen: the get-decision tool's wording, and a button the panel does not have.
    expect(step(4)).not.toContain('"At place 3, the fairest place"');
    expect(step(4)).not.toMatch(/\bApprove\b/);
  });
});

// W3-D follow-up: Part 2's regression questions follow the explain-date rule too. In today's
// story (third place accepted) Globex still finishes Tue 5 Jan; Thursday exists only in the top
// offer, so a Globex Thursday question is for compare-offers, never explain-date.
describe('the regression questions (Part 2) follow the current-plan rule', () => {
  const part2 = read(SCRIPT).split(/^## Part 2\b/m)[1] ?? '';
  const questions = [...part2.matchAll(/^(\d)\. (.+(?:\n {3}.+)*)/gm)].map((match) => ({ n: Number(match[1]), text: match[2].replace(/\s+/g, ' ') }));

  it('has the five questions', () => {
    expect(questions.map((question) => question.n)).toEqual([1, 2, 3, 4, 5]);
  });

  it('no question pairs a Thursday Globex date with explain-date', () => {
    for (const { n, text } of questions) {
      const asked = /^"([^"]+)"/.exec(text)?.[1] ?? text;
      if (/`explain-date`/.test(text)) expect(asked, `question ${n}`).not.toMatch(/Globex[^?]*Thu|Thu[^?]*Globex/i);
    }
  });

  it("an explain-date question asks about a date in today's plan: Umbrella's Fri 8 Jan after third place", () => {
    const explainQuestion = questions.find((question) => /`explain-date`/.test(question.text));
    expect(explainQuestion?.text).toMatch(/Umbrella[^"]*Fri(day)? 8 Jan/);
    expect(explainQuestion?.text).toMatch(/third place/);
  });

  it("question 4 asks why Umbrella (HQSA-4) moved, from get-decision, as its note says", () => {
    const four = questions.find((question) => question.n === 4)?.text ?? '';
    expect(four).toMatch(/Why did Umbrella's date move\?/);
    expect(four).toContain('`get-decision`');
    expect(four).toContain('HQSA-4');
    expect(four).not.toMatch(/Globex/);
  });
});
