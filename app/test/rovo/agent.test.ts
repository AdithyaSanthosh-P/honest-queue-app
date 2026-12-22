/**
 * The Rovo agent's prompt, conversation starters and skill (plan T-402).
 * Verify: `npm test -- rovo`; then five scripted questions in Rovo chat on the demo site.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { ACTION_KEYS, MCP_TOOL_KEYS } from '../../shared';

const app = join(__dirname, '..', '..');
const manifest = parse(readFileSync(join(app, 'manifest.yml'), 'utf8')) as {
  modules: Record<string, Array<Record<string, unknown>>>;
  resources: Array<{ key: string; path: string }>;
};
const agent = manifest.modules['rovo:agent'][0] as { prompt: string; conversationStarters: string[] };

function promptText(): string {
  const match = /^resource:([\w-]+);(.+)$/.exec(agent.prompt);
  expect(match, 'the prompt is kept in a file under app/rovo').not.toBeNull();
  const [, key, file] = match as RegExpExecArray;
  const resource = manifest.resources.find((entry) => entry.key === key);
  expect(resource?.path).toBe('rovo/agent');
  const full = join(app, resource?.path ?? '', file);
  expect(existsSync(full)).toBe(true);
  return readFileSync(full, 'utf8');
}

describe('the agent prompt', () => {
  it('lives in app/rovo/agent and states every rule the plan asks for', () => {
    const prompt = promptText();
    expect(prompt).toMatch(/only from what (your|the) tools return/i);
    expect(prompt).toMatch(/never (work out|estimate|guess|invent)[^.]*date/i);
    expect(prompt).toMatch(/cannot accept an offer/i);
    expect(prompt).toMatch(/desk lead must confirm/i);
    expect(prompt).toMatch(/error/i);
  });

  it('names every tool it can use, and no tool that does not exist', () => {
    const prompt = promptText();
    for (const key of ACTION_KEYS) expect(prompt, key).toContain(key);
    const named = [...prompt.matchAll(/`([a-z]+(?:-[a-z]+)+)`/g)].map((match) => match[1]);
    for (const name of named) expect(ACTION_KEYS as readonly string[], name).toContain(name);
  });

  it('suggests three to five plain questions to start with', () => {
    expect(agent.conversationStarters.length).toBeGreaterThanOrEqual(3);
    expect(agent.conversationStarters.length).toBeLessThanOrEqual(5);
    for (const starter of agent.conversationStarters) expect(starter.length).toBeLessThanOrEqual(80);
  });
});

describe('the rush-request-triage skill', () => {
  const skill = readFileSync(join(app, 'rovo/skills/rush-request-triage/SKILL.md'), 'utf8');

  it('is the real procedure, not the placeholder', () => {
    expect(skill).not.toMatch(/placeholder/i);
    expect(skill).toMatch(/never invent a date/i);
    expect(skill).toMatch(/only a desk lead can accept/i);
  });

  it('walks through every read-only tool, and only those', () => {
    const body = skill.split('---').slice(2).join('---');
    for (const key of MCP_TOOL_KEYS) expect(body, key).toContain(`\`${key}\``);
    expect(body).not.toContain('`propose-steps`');
  });
});

describe('no @mentions (on site, L1, 13 Dec: Rovo turned reviewer names into mentions)', () => {
  it('the prompt and both skills say never to @mention anyone, and how to write a name', () => {
    const files = ['rovo/agent/prompt.txt', 'rovo/skills/rush-request-triage/SKILL.md', '../skills-open/honest-queue/skill.md'];
    for (const file of files) {
      const text = readFileSync(join(app, file), 'utf8');
      expect(text, file).toMatch(/never @mention/i);
      expect(text, file).toMatch(/reviewer Maya/);
    }
  });
});

describe('queue order (on site, L1, 13 Dec: the agent re-sorted by finish date)', () => {
  it('the prompt says to keep the tool\'s order and its position numbers, and never to re-sort', () => {
    const prompt = readFileSync(join(app, 'rovo/agent/prompt.txt'), 'utf8');
    expect(prompt).toMatch(/never re-sort/i);
    expect(prompt).toMatch(/position/i);
  });
});

describe("'out' everywhere (coord)", () => {
  it('the prompt and both skills say "out", never "away"', () => {
    const files = ['rovo/agent/prompt.txt', 'rovo/skills/rush-request-triage/SKILL.md', '../skills-open/honest-queue/skill.md'];
    for (const file of files) expect(readFileSync(join(app, file), 'utf8'), file).not.toMatch(/\baway\b/i);
  });
});

describe('the fairest place (wave 2, F)', () => {
  it('the prompt and both skills name it, give its headline as the tool words it, and say it is a measurement, not advice', () => {
    const files = ['rovo/agent/prompt.txt', 'rovo/skills/rush-request-triage/SKILL.md', '../skills-open/honest-queue/skill.md'];
    for (const file of files) {
      // Prose wraps at any space, so compare with every run of spaces and line breaks as one space.
      const text = readFileSync(join(app, file), 'utf8').replace(/\s+/g, ' ');
      expect(text, file).toMatch(/fairest place/i);
      expect(text, file).toContain('Fairest place: 3rd. Nobody newly late.');
      expect(text, file).toMatch(/not (a )?recommendation|not advice/i);
    }
  });

  it("the prompt and both skills give the scheduler's whole ranking, in its order (Astra's third review, 8.2)", () => {
    const files = ['rovo/agent/prompt.txt', 'rovo/skills/rush-request-triage/SKILL.md', '../skills-open/honest-queue/skill.md'];
    const order = ['fewest promises sure to be missed', 'fewest other requests newly late', 'fewest that could be missed because a step has no size yet', 'fewest working days late', 'higher place'];
    for (const file of files) {
      const text = readFileSync(join(app, file), 'utf8').replace(/\s+/g, ' ');
      const at = order.map((part) => text.indexOf(part));
      expect(at.every((index) => index >= 0), `${file}: ${order.filter((_, n) => at[n] < 0).join(', ')}`).toBe(true);
      expect([...at].sort((a, b) => a - b), file).toEqual(at);
    }
  });
});

describe("previews are the panel's, not the tools' (Astra's third review, 7.1)", () => {
  it('the prompt and both skills say compare-offers uses the recorded calendar and estimates, and send preview questions to the request panel', () => {
    const files = ['rovo/agent/prompt.txt', 'rovo/skills/rush-request-triage/SKILL.md', '../skills-open/honest-queue/skill.md'];
    for (const file of files) {
      const text = readFileSync(join(app, file), 'utf8').replace(/\s+/g, ' ');
      expect(text, file).toMatch(/`compare-offers` (works|uses|plans) (only )?on the recorded calendar and estimates/);
      expect(text, file).toMatch(/can't try a moved day off or an extra day/);
      expect(text, file).toMatch(/Try a calendar change/);
      // The tool gives the first changed day; the full day-by-day wait is in the panel.
      expect(text, file).toMatch(/first (changed )?day[^.]*(panel|Why)/i);
      expect(text, file).not.toMatch(/a date under an offer or a preview comes from that offer/);
    }
  });
});

describe('the promise record (wave 2, D for Rovo and MCP)', () => {
  it('a conversation starter asks for it, and the prompt says the record counts the date first promised', () => {
    expect(agent.conversationStarters).toContain('How well is this desk keeping its promises?');
    const prompt = readFileSync(join(app, 'rovo/agent/prompt.txt'), 'utf8').replace(/\s+/g, ' ');
    expect(prompt).toContain('promise-stats');
    expect(prompt).toMatch(/first promised/i);
    expect(prompt).toMatch(/not enough history/i);
  });
});
