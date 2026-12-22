/**
 * The keyboard walk (T-804 follow-up). `keyboardProblems` runs after every update of every screen in
 * the front-end tests (render.ts), so each screen, in every state its tests reach, is walked for
 * keyboard and screen-reader use. This file shows the check catches what it should.
 * Verify: `npm test -- keyboard`.
 */
import React from 'react';
import { describe, expect, it } from 'vitest';
import { create } from 'react-test-renderer';
import { keyboardProblems } from './render';

const h = React.createElement;

describe('the keyboard walk', () => {
  it('finds what a keyboard or screen reader cannot use', () => {
    const screen = create(
      h('Stack', null, [
        h('Inline', { key: 'a', onClick: () => undefined }, h('Text', null, 'Open')),
        h('Textfield', { key: 'b', id: 'unnamed' }),
        h('Label', { key: 'c', labelFor: 'twice' }, 'Note'),
        h('Textfield', { key: 'd', id: 'twice' }),
        h('TextArea', { key: 'e', id: 'twice' }),
        h('Button', { key: 'f', onClick: () => undefined }),
      ]),
    );
    expect(keyboardProblems(screen.root)).toEqual([
      'Inline can only be pressed with a mouse',
      'Textfield unnamed has no label',
      'a Button has no words',
      '2 fields share the id twice',
    ]);
  });

  it('passes buttons with words, labelled fields and a field named by aria-label', () => {
    const screen = create(
      h('Stack', null, [
        h('Label', { key: 'a', labelFor: 'reason' }, 'Reason'),
        h('TextArea', { key: 'b', id: 'reason' }),
        h('Label', { key: 'c', labelFor: 'kind' }, 'Kind'),
        h('Select', { key: 'd', inputId: 'kind' }),
        h('Textfield', { key: 'e', id: 'search', 'aria-label': 'Search' }),
        h('Button', { key: 'f', onClick: () => undefined }, 'Accept'),
      ]),
    );
    expect(keyboardProblems(screen.root)).toEqual([]);
  });
});

describe('the screen-reader walk, wave 2 accessibility pass', () => {
  it('finds status shown by colour alone, a skipped heading level, and a bar, table or chart with no name', () => {
    const screen = create(
      h('Stack', null, [
        h('Heading', { key: 'a', as: 'h2' }, 'Desk'),
        h('Heading', { key: 'b', as: 'h4' }, 'Skipped a level'),
        h('Lozenge', { key: 'c', appearance: 'removed' }),
        h('ProgressBar', { key: 'd', value: 0.5 }),
        h('DynamicTable', { key: 'e', head: { cells: [] }, rows: [] }),
        h('LineChart', { key: 'f', data: [], xAccessor: 'x', yAccessor: 'y' }),
      ]),
    );
    expect(keyboardProblems(screen.root)).toEqual([
      'the heading "Skipped a level" skips from level 2 to 4',
      'a Lozenge has no words: its status shows by colour alone',
      'a ProgressBar has no ariaLabel',
      'a DynamicTable has no label or caption',
      'a LineChart has no title',
    ]);
  });

  it('passes headings that go one level deeper or back up, worded lozenges and named bars, tables and charts', () => {
    const screen = create(
      h('Stack', null, [
        h('Heading', { key: 'a', as: 'h2' }, 'Get started'),
        h('Heading', { key: 'b', as: 'h3', size: 'small' }, 'Sample desk'),
        h('Heading', { key: 'c', as: 'h2' }, 'Back up a level is fine'),
        h('Lozenge', { key: 'e', appearance: 'removed' }, 'Late'),
        h('ProgressBar', { key: 'f', value: 0.5, ariaLabel: '50 percent kept' }),
        h('DynamicTable', { key: 'g', label: 'Requests at risk', head: { cells: [] }, rows: [] }),
        h('LineChart', { key: 'i', data: [], xAccessor: 'x', yAccessor: 'y', title: 'Promises kept' }),
      ]),
    );
    expect(keyboardProblems(screen.root)).toEqual([]);
  });

  it('a heading with only a size takes the level ADS gives that size (small is level 5)', () => {
    const screen = create(h('Stack', null, [h('Heading', { key: 'a', as: 'h2' }, 'Desk'), h('Heading', { key: 'b', size: 'small' }, 'By size')]));
    expect(keyboardProblems(screen.root)).toEqual(['the heading "By size" skips from level 2 to 5']);
  });
});

describe('results are announced (wave 2 accessibility pass)', () => {
  it('a success or error message outside a status or alert region is found; inside one, or another kind of message, passes', () => {
    const screen = create(
      h('Stack', null, [
        h('SectionMessage', { key: 'a', appearance: 'success' }, 'Saved'),
        h('Box', { key: 'b', role: 'status' }, h('SectionMessage', { appearance: 'success' }, 'Saved and heard')),
        h('Box', { key: 'c', role: 'alert' }, h('Stack', null, h('SectionMessage', { appearance: 'error' }, 'Failed and heard'))),
        h('SectionMessage', { key: 'd', appearance: 'error' }, 'Failed'),
        h('SectionMessage', { key: 'e', appearance: 'information' }, 'Just information'),
      ]),
    );
    expect(keyboardProblems(screen.root)).toEqual(['a success message is not announced (put it in a status or alert region)', 'an error message is not announced (put it in a status or alert region)']);
  });
});
