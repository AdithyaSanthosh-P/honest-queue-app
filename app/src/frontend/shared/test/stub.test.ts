/**
 * The tests swap `@forge/react` for `forge-react-stub.ts`. A component a screen imports but the
 * stub lacks renders as `undefined` and tears the whole test tree down with an unhelpful error,
 * so this test names the missing one instead.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as stub from './forge-react-stub';

const FRONTEND = join(__dirname, '..', '..');

function sources(folder: string): string[] {
  return readdirSync(folder).flatMap((name) => {
    const path = join(folder, name);
    if (statSync(path).isDirectory()) return name === 'test' ? [] : sources(path);
    return /\.tsx?$/.test(name) ? [path] : [];
  });
}

/** The names a file imports from `@forge/react` (not the default export, not types). */
function importedNames(source: string): string[] {
  const names: string[] = [];
  for (const match of source.matchAll(/import\s+(?:\w+\s*,\s*)?\{([^}]*)\}\s*from\s*'@forge\/react'/g)) {
    for (const part of match[1].split(',')) {
      const name = part.trim().replace(/\s+as\s+\w+$/, '');
      if (name !== '' && !name.startsWith('type ')) names.push(name);
    }
  }
  return names;
}

describe('the @forge/react stub used by the tests', () => {
  it('has every component the screens import', () => {
    const missing = new Set<string>();
    const seen = new Set<string>();
    for (const file of sources(FRONTEND)) {
      for (const name of importedNames(readFileSync(file, 'utf8'))) {
        // Hooks run in the screens' entry files only, which the tests don't load.
        if (name.startsWith('use')) continue;
        seen.add(name);
        if (!(name in stub)) missing.add(name);
      }
    }
    // The scan works: it finds what the desk view uses.
    expect([...seen]).toEqual(expect.arrayContaining(['DynamicTable', 'SectionMessage', 'Text']));
    expect([...missing]).toEqual([]);
  });
});
