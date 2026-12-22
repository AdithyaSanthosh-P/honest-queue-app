/**
 * The outside-agent side (plan T-403): the open skill.
 * Verify: `npm test -- mcp`; then an outside client calls compare-offers and gets what the UI shows.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { ACTIONS, MCP_TOOL_KEYS } from '../../shared';

const repo = join(__dirname, '..', '..', '..');
const skillPath = join(repo, 'skills-open', 'honest-queue', 'skill.md');

describe('skills-open/honest-queue/skill.md', () => {
  it('exists, with the open skill front matter', () => {
    expect(existsSync(skillPath)).toBe(true);
    const text = readFileSync(skillPath, 'utf8');
    const front = parse(text.split('---')[1]) as { name: string; description: string; license?: string };
    expect(front.name).toBe('honest-queue');
    expect(front.description.length).toBeGreaterThan(40);
    expect(front.license).toBeTruthy();
  });

  it('describes every MCP tool with its exact inputs, and never the tool that writes', () => {
    const text = readFileSync(skillPath, 'utf8');
    for (const key of MCP_TOOL_KEYS) {
      expect(text, key).toContain(`\`${key}\``);
      for (const input of Object.keys(ACTIONS[key].inputs)) expect(text, `${key}.${input}`).toContain(`\`${input}\``);
    }
    expect(text).not.toContain('propose-steps');
  });

  it('names the endpoint and the rules an outside agent must keep', () => {
    const text = readFileSync(skillPath, 'utf8');
    expect(text).toContain('https://mcp.atlassian.com/forge/');
    expect(text).toMatch(/never (work out|invent)[^.]*date/i);
    expect(text).toMatch(/cannot accept/i);
    expect(text).toMatch(/_development/);
    // No flat "only read" or "change nothing": the first list-desk on a desk never opened reads Jira
    // and saves it (coord's follow-up 2; Astra's second review, section 10). Narrow claims only.
    expect(text).not.toMatch(/tools only read/i);
    expect(text).not.toMatch(/change nothing in the queue/i);
    expect(text).toMatch(/can accept an offer, reorder the queue or\s+change a date/i);
    expect(text).toMatch(/first `list-desk` call on a desk nobody has opened yet reads its requests from Jira/i);
    // explain-date is the current plan only; an offer's date comes from compare-offers (section 9).
    expect(text.replace(/\s+/g, ' ')).toMatch(/It explains the plan as it is now/);
  });
});
