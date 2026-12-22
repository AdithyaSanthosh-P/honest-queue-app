/**
 * The drag preview's Frame resource (wave 2, C): the committed bundle is what the source builds to,
 * so a deploy needs no extra step; the page loads only its own files, with no inline script or
 * style, so it needs no extra content permission; and the build command in package.json is the one
 * this test checks against. Verify: `npm test -- bundle`.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { describe, expect, it } from 'vitest';

const APP = fileURLToPath(new URL('../..', import.meta.url));
const BUILD = `${APP}static/drag-preview/build/`;
const read = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n');

/** The same options as `npm run build:frame`. */
const FLAGS = ['--bundle', '--format=iife', '--target=es2020', '--minify', '--legal-comments=none', '--outfile=static/drag-preview/build/app.js'];

describe('the drag preview bundle', () => {
  it('package.json builds it with the options this test uses', () => {
    const script = (JSON.parse(read(`${APP}package.json`)) as { scripts: Record<string, string> }).scripts['build:frame'];
    expect(script).toBe(`esbuild src/frame/drag-preview/main.ts ${FLAGS.join(' ')}`);
  });

  it('the committed app.js is what the source builds to (run npm run build:frame if this fails)', async () => {
    const result = await build({
      absWorkingDir: APP,
      entryPoints: ['src/frame/drag-preview/main.ts'],
      bundle: true,
      format: 'iife',
      target: 'es2020',
      minify: true,
      legalComments: 'none',
      outfile: 'static/drag-preview/build/app.js',
      write: false,
      logLevel: 'silent',
    });
    expect(read(`${BUILD}app.js`).trim()).toBe(result.outputFiles[0].text.replace(/\r\n/g, '\n').trim());
  }, 60_000);

  it('the page loads only its own stylesheet and script, with nothing inline', () => {
    const html = read(`${BUILD}index.html`);
    expect(html).toContain('<link rel="stylesheet" href="./app.css" />');
    expect(html).toContain('<script src="./app.js" defer></script>');
    expect(html).not.toMatch(/<style|\sstyle=|<script>(?!<\/script>)|\son[a-z]+=/i);
    expect(html).not.toMatch(/https?:\/\//);
    expect(read(`${BUILD}app.css`)).not.toMatch(/url\(|@import|https?:\/\//);
  });

  it('the bundle never writes data in as HTML', () => {
    const source = read(`${APP}src/frame/drag-preview/main.ts`);
    expect(source).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
});
