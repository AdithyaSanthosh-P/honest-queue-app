/**
 * Every text box keeps what is typed itself (on site, T-701: a sentence typed fast kept only its last
 * character). UI Kit draws across a bridge, so a `value` written back into a box can arrive late and
 * overwrite newer key presses. Boxes take `defaultValue`, and are cleared by drawing them afresh.
 * Verify: `npm test -- inputs`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const FRONTEND = fileURLToPath(new URL('../..', import.meta.url));

function sources(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return name === 'test' ? [] : sources(path);
    return name.endsWith('.tsx') ? [path] : [];
  });
}

describe('text boxes', () => {
  it('no TextArea or Textfield has a value written back into it', () => {
    const boxes: string[] = [];
    const written: string[] = [];
    for (const file of sources(FRONTEND)) {
      const text = readFileSync(file, 'utf8');
      for (const match of text.matchAll(/<(TextArea|Textfield)\b[\s\S]*?\/>/gu)) {
        boxes.push(`${file}: ${match[1]}`);
        if (/\svalue=/u.test(match[0])) written.push(`${file}: ${match[0].replace(/\s+/gu, ' ').slice(0, 90)}`);
      }
    }
    expect(boxes.length).toBeGreaterThanOrEqual(8);
    expect(written).toEqual([]);
  });
});
