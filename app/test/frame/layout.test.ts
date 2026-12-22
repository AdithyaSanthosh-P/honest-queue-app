/**
 * The drag preview's layout (found on the demo site, 14 Dec): at 1366 px wide the date columns sat
 * far right and were cut off with no sideways scroll. The stylesheet must let every row fit the
 * Frame's width: the title gives way first, sizes include padding and borders, and on a narrow
 * Frame the dates move onto a second line under the title instead of off the edge.
 * Verify: `npm test -- layout`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const CSS = readFileSync(fileURLToPath(new URL('../../static/drag-preview/build/app.css', import.meta.url)), 'utf8').replace(/\r\n/g, '\n');

/** The declarations of every rule whose selector is exactly `selector`, joined. */
function rule(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const found = [...css.matchAll(new RegExp(`(?:^|\\n)${escaped}\\s*\\{([^}]*)\\}`, 'g'))].map(([, body]) => body);
  if (found.length === 0) throw new Error(`no rule for ${selector}`);
  return found.join('\n');
}

const outsideMedia = CSS.replace(/@media[^{]*\{(?:[^{}]*\{[^}]*\})*\s*\}/g, '');

describe('the drag preview fits the Frame', () => {
  it('sizes include padding and borders, and nothing is wider than the page', () => {
    expect(rule(outsideMedia, '*,\n*::before,\n*::after')).toMatch(/box-sizing:\s*border-box/);
    expect(rule(outsideMedia, '.row')).toMatch(/max-width:\s*100%/);
  });

  it('the title column can shrink to nothing, so the dates are never pushed off the edge', () => {
    const columns = /grid-template-columns:\s*([^;]+);/.exec(rule(outsideMedia, '.row'))?.[1] ?? '';
    expect(columns).toContain('minmax(0, 1fr)');
    // No fixed minimum wider than the narrow layout's break point, counting every column.
    const fixed = [...columns.matchAll(/(\d+)px/g)].reduce((sum, [, px]) => sum + Number(px), 0);
    expect(fixed).toBeLessThan(400);
  });

  it('on a narrow Frame the dates and label wrap onto a second line under the title', () => {
    const narrow = /@media\s*\(max-width:\s*(\d+)px\)\s*\{([\s\S]*?)\n\}/.exec(CSS);
    expect(narrow).not.toBeNull();
    expect(Number(narrow?.[1])).toBeGreaterThanOrEqual(640);
    const body = narrow?.[2] ?? '';
    // Each cell is placed by name, so the narrow layout only has to rearrange the names.
    for (const area of ['what', 'date', 'promise', 'label']) expect(rule(outsideMedia, `.${area}`)).toMatch(new RegExp(`grid-area:\\s*${area}`));
    const areas = /\.row\s*\{[^}]*grid-template-areas:\s*([^;]+);/.exec(body)?.[1] ?? '';
    const lines = [...areas.matchAll(/'([^']+)'/g)].map(([, line]) => line.split(/\s+/));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('what');
    for (const area of ['date', 'promise', 'label']) {
      expect(lines[0]).not.toContain(area);
      expect(lines[1]).toContain(area);
    }
  });
});
