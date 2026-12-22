/**
 * One voice across every screen (plan T-804): the words the screens show, read from the source.
 * Verify: `npm test -- wording`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const root = join(__dirname, '..', '..');

/** Every piece of text with a space in it, in the screens' source (tests and the dev gallery left out). */
function screenText(): Array<{ where: string; text: string }> {
  const found: Array<{ where: string; text: string }> = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) {
        if (name !== 'test' && name !== 'gallery') walk(path);
      } else if (/\.(ts|tsx)$/.test(name)) {
        const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
        const visit = (node: ts.Node): void => {
          if (ts.isImportDeclaration(node)) return;
          let text: string | null = null;
          if (ts.isJsxText(node)) text = node.getText();
          else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) text = node.text;
          else if (ts.isTemplateExpression(node)) text = node.getText();
          if (text !== null && /[a-z] [a-z]/i.test(text)) {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart());
            found.push({ where: `${relative(root, path)}:${line + 1}`, text: text.replace(/\s+/g, ' ').trim() });
          }
          ts.forEachChild(node, visit);
        };
        visit(source);
      }
    }
  };
  walk(root);
  return found;
}

const offending = (pattern: RegExp) => screenText().filter((entry) => pattern.test(entry.text) && !/^\/\//.test(entry.text));

describe('one voice across every screen (T-804)', () => {
  it('someone who is not working is "out" ("Maya is out Wed 6 Jan"), as in the plan and the video, never "away" (coord)', () => {
    expect(offending(/\baway\b/i)).toEqual([]);
  });

  it('the app does not speak as "we"', () => {
    expect(offending(/(^|[.!?] )We\b/)).toEqual([]);
  });

  it('dates are written one way (Mon 4 Jan, or Mon 4 Jan 2027), never with long weekday or month names', () => {
    expect(offending(/\b(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)\b|\b\d{1,2} (January|February|March|April|June|July|August|September|October|November|December)\b/)).toEqual([]);
  });

  it('the record says where it stands in plain words: recorded, being copied, or not copied yet', () => {
    expect(offending(/^Not copied$/)).toEqual([]);
    expect(offending(/isn't in a desk yet/)).toEqual([]);
  });
});
