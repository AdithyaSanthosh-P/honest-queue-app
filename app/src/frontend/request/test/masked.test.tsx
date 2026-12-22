/**
 * A request the caller can't open comes back with no key and the title "A request you can't open"
 * (final review, section 4 #2). The screens must read naturally then: no "Why  finishes", no stray
 * space before the name, and no empty key at the start of a sentence.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { DateExplanation, DecisionRecord } from '../../../../shared';
import { elements, render, textOf } from '../../shared/test/render';
import { explanationTitle } from '../../grid/DateExplanation';
import { cellWords, uncertainWords } from '../../grid/words';
import { RecordView } from '../RecordView';
import { decisionHeadline, mirrorWords, recordImpactWords } from '../words';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));

const HIDDEN = { key: '', title: "A request you can't open" };
const names = { teams: {}, reviewers: {}, requests: { '1002': HIDDEN, '1001': { key: 'DESK-1', title: 'Globex DPA' } } };
const tidy = (text: string) => !/^\s|\s$|\s\s|\s[:.,]/.test(text);

const record = {
  decisionId: 'decision-1',
  deskId: 'desk-1',
  kind: 'accept',
  rush: { requestId: '1002', ...HIDDEN, promisedDate: '2027-01-05', earliestFinish: '2027-01-04', late: false },
  chosen: { placement: { kind: 'top' }, outcome: 'placed', position: 0 },
  considered: [],
  reason: '',
  reasonCategory: 'leadership-priority',
  approvedBy: { accountId: 'lead-1', displayName: 'Dana Lead' },
  approvedAt: '2027-01-04T09:00:00.000Z',
  clock: { mode: 'real', today: '2027-01-04', timeZone: 'UTC' },
  impacts: [{ requestId: '1002', ...HIDDEN, finishBefore: '2027-01-04', finishAfter: '2027-01-05', promisedDate: null, newlyLate: false }],
  mirror: [],
  names,
} as unknown as DecisionRecord;

describe("a request the caller can't open, on screen", () => {
  it('the explanation heading never reads "Why  finishes"', () => {
    const data = { explanation: { id: '1002', status: 'on-track', finish: '2027-01-07', promisedDate: null, late: null }, names } as unknown as DateExplanation;
    const title = explanationTitle(data);
    expect(tidy(title)).toBe(true);
    expect(title.startsWith('Why ')).toBe(true);
    expect(title).not.toMatch(/^Why\s+finishes/);
  });

  it('the decision record names it in plain words', async () => {
    const headline = decisionHeadline(record);
    expect(tidy(headline)).toBe(true);
    expect(headline).toMatch(/took a request you can't open/i);
    expect(tidy(recordImpactWords(record.impacts[0]))).toBe(true);
    expect(recordImpactWords(record.impacts[0])).toMatch(/^A request you can't open:/);
    const screen = await render(<RecordView record={record} />);
    const texts = elements(screen.root, 'Text').map((node) => textOf(node));
    expect(texts.length).toBeGreaterThan(0);
    for (const text of texts) expect(tidy(text)).toBe(true);
    // This record has no saved status, so its date is worded as the plan (Astra's third review, 5.3 #3).
    expect(texts.some((text) => /^A request you can't open (finishes|was planned to finish)/.test(text))).toBe(true);
  });

  it('grid squares, uncertain dates and copy status say "another request"', () => {
    expect(cellWords({ kind: 'work', request: '1002', step: 0 }, names)).toBe('Another request');
    expect(uncertainWords(['1002'], names)).toContain('another request is missing');
    expect(mirrorWords({ requestId: '1002', property: 'done', note: 'done' } as never, names).text).toBe('Recorded on another request, with an internal note.');
  });
});
