/**
 * The customer message's pure parts (wave 2, feature B): the facts one customer may see, the plain
 * template used when Rovo is off, the prompt the Rovo button sends, and the check every draft
 * passes before it can be sent: no other request, no reviewer, none of the lead's own words, and
 * no date the plan didn't give. Verify: `npm test -- messages-words`.
 */
import { describe, expect, it } from 'vitest';
import type { CustomerFacts } from '../../shared/messages';
import type { DecisionRecord } from '../../shared/offers';
import { draftProblems, factsFor, PROBLEM_WORDS, referenceFor, rovoPromptFor, templateDraft, withReference, type DraftGuard } from '../../src/services/messages/words';

const GLOBEX: CustomerFacts = {
  requestKey: 'DESK-4',
  promisedDate: '2027-01-06',
  finishBefore: '2027-01-05',
  finishAfter: '2027-01-07',
  workingDaysLater: 2,
  lateAfter: true,
  movedOn: '2027-01-04',
  reasonCategory: 'leadership-priority',
};

const GUARD: DraftGuard = {
  otherKeys: ['DESK-9', 'DESK-2'],
  otherTitles: ['RUSH: Acquisition NDA', 'Initech SOW renewal'],
  reviewerNames: ['Maya Patel', 'Ana'],
  leadReason: 'The CEO needs the merger papers signed before the board meeting',
};

function record(overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    decisionId: 'dec-1',
    kind: 'accept',
    deskId: 'desk-1',
    basedOnRevision: 4,
    deskRevision: 5,
    rush: { requestId: '1009', key: 'DESK-9', title: 'RUSH: Acquisition NDA', promisedDate: '2027-01-05', earliestFinish: '2027-01-05', late: false },
    chosen: { placement: { kind: 'top' }, outcome: 'placed', position: 0 },
    considered: [],
    reason: GUARD.leadReason,
    reasonCategory: 'leadership-priority',
    approvedBy: { accountId: 'lead-1', displayName: 'Dana Lead' },
    // 23:30 UTC on Sunday is already Monday in Kolkata.
    approvedAt: '2027-01-03T23:30:00.000Z',
    effectiveDate: '2027-01-04',
    clock: { mode: 'frozen', today: '2027-01-04', timeZone: 'Asia/Kolkata' } as DecisionRecord['clock'],
    jiraFingerprint: 'fp',
    inputEdits: [],
    impacts: [
      {
        requestId: '1004',
        key: 'DESK-4',
        title: 'Globex DPA',
        finishBefore: '2027-01-05',
        finishAfter: '2027-01-07',
        promisedDate: '2027-01-06',
        lateBefore: false,
        lateAfter: true,
        newlyLate: true,
        workingDaysLater: 2,
        firstDivergence: null,
      },
    ],
    mirror: [],
    names: { requests: {}, reviewers: {}, teams: {} } as unknown as DecisionRecord['names'],
    basis: 'x' as DecisionRecord['basis'],
    ...overrides,
  };
}

describe('the facts one customer may see', () => {
  it('are only their own key, dates, the day it moved (in the desk zone) and the kind of reason', () => {
    const facts = factsFor(record(), '1004', 'Asia/Kolkata');
    expect(facts).toEqual(GLOBEX);
    // Nothing about the rush request, the lead or their words can be in them.
    const text = JSON.stringify(facts);
    for (const secret of ['DESK-9', 'Acquisition', 'Dana', 'CEO', 'board', 'Globex']) expect(text).not.toContain(secret);
  });

  it('are null for a request the decision did not move', () => {
    expect(factsFor(record(), '1009', 'Asia/Kolkata')).toBeNull();
    expect(factsFor(record(), '9999', 'Asia/Kolkata')).toBeNull();
  });

  it('keep a reorder without a reason kind as having none', () => {
    const real = { mode: 'real', today: '2027-01-04', timeZone: 'UTC' } as DecisionRecord['clock'];
    const facts = factsFor(record({ kind: 'reorder', rush: null, chosen: null, reason: '', reasonCategory: null, clock: real }), '1004', 'UTC');
    expect(facts).toMatchObject({ reasonCategory: null, movedOn: '2027-01-03' });
  });

  it('(final review R-D) on a pinned sample desk, the day it moved is the plan\'s own day, not the real approval day', () => {
    const late = record({ approvedAt: '2027-01-24T09:00:00.000Z' });
    expect(factsFor(late, '1004', 'UTC')).toMatchObject({ movedOn: '2027-01-04' });
    const real = { mode: 'real', today: '2027-01-24', timeZone: 'UTC' } as DecisionRecord['clock'];
    expect(factsFor(record({ approvedAt: '2027-01-24T09:00:00.000Z', effectiveDate: '2027-01-24', clock: real }), '1004', 'UTC')).toMatchObject({ movedOn: '2027-01-24' });
  });
});

describe('the plain template (Rovo off)', () => {
  it('says the new date, the old one, the promise and the kind of reason, and nothing else', () => {
    const text = templateDraft(GLOBEX);
    expect(text).toContain('DESK-4');
    expect(text).toContain('Thu 7 Jan');
    expect(text).toContain('Tue 5 Jan');
    expect(text).toContain('Wed 6 Jan');
    expect(text).toContain('Mon 4 Jan');
    expect(text).toContain('a leadership priority');
    expect(text).toMatch(/later than we promised/);
  });

  it('passes its own check, in every shape of facts', () => {
    const shapes: CustomerFacts[] = [
      GLOBEX,
      { ...GLOBEX, lateAfter: false, promisedDate: '2027-01-08' },
      { ...GLOBEX, promisedDate: null, lateAfter: null },
      { ...GLOBEX, finishAfter: null, lateAfter: null },
      { ...GLOBEX, finishBefore: null },
      { ...GLOBEX, reasonCategory: null },
    ];
    for (const facts of shapes) expect(draftProblems(templateDraft(facts), facts, GUARD), JSON.stringify(facts)).toEqual([]);
  });

  it('says there is no new date yet, rather than inventing one', () => {
    const text = templateDraft({ ...GLOBEX, finishAfter: null, lateAfter: null });
    expect(text).toMatch(/don't have a new finish date yet/);
    expect(text).not.toContain('Thu 7 Jan');
  });

  it("a forecast back on its original date drops the comparison, never \"on Tue 5 Jan, not Tue 5 Jan\" (Astra's second review, 5.3)", () => {
    const back = { ...GLOBEX, finishAfter: GLOBEX.finishBefore, lateAfter: false, workingDaysLater: 0 };
    const text = templateDraft(back);
    expect(text).toContain(`is now expected to finish on Tue 5 Jan.`);
    expect(text).not.toMatch(/not Tue 5 Jan|as we had planned/);
    expect(draftProblems(text, back, GUARD)).toEqual([]);
  });

  it('says it still keeps the promise when it does', () => {
    expect(templateDraft({ ...GLOBEX, lateAfter: false, promisedDate: '2027-01-08' })).toMatch(/still expect to meet/);
  });
});

describe('the Rovo prompt', () => {
  it('holds the facts, the tool to save with, and the rules, and nothing else about the desk', () => {
    const prompt = rovoPromptFor(GLOBEX, 'dec-1');
    for (const part of ['DESK-4', 'Wed 6 Jan', 'Tue 5 Jan', 'Thu 7 Jan', 'Mon 4 Jan', 'a leadership priority', 'save-customer-draft', 'dec-1']) expect(prompt).toContain(part);
    expect(prompt).toMatch(/don't name any other request/i);
    expect(prompt).toMatch(/no other dates/i);
    expect(prompt).toMatch(/lead reviews it and sends it/i);
  });
});

describe('the check before a draft can be sent', () => {
  const ok = 'Hello, your request DESK-4 will now finish on Thu 7 Jan, not Tue 5 Jan. We promised Wed 6 Jan, so we are late. Sorry.';

  it('lets a clean draft through', () => {
    expect(draftProblems(ok, GLOBEX, GUARD)).toEqual([]);
  });

  it("refuses another request key with this desk's project key, even one not in the queue, in any case", () => {
    expect(draftProblems(`${ok} It was moved for DESK-9.`, GLOBEX, GUARD)).toEqual([expect.stringMatching(/another request/)]);
    expect(draftProblems(`${ok} See desk-12.`, GLOBEX, GUARD)).toEqual([expect.stringMatching(/another request/)]);
  });

  it("refuses another request's title", () => {
    expect(draftProblems(`${ok} The acquisition nda came first.`, GLOBEX, { ...GUARD, otherTitles: ['Acquisition NDA'] })).toEqual([expect.stringMatching(/another request/)]);
  });

  it('refuses a reviewer by full name, or by first name written as a name, but not the same word in a sentence', () => {
    expect(draftProblems(`${ok} Maya Patel is away.`, GLOBEX, GUARD)).toEqual([expect.stringMatching(/review team/)]);
    expect(draftProblems(`${ok} Maya is away.`, GLOBEX, GUARD)).toEqual([expect.stringMatching(/review team/)]);
    expect(draftProblems(`${ok} Ana will review it.`, GLOBEX, GUARD)).toEqual([expect.stringMatching(/review team/)]);
    expect(draftProblems(`${ok} Our analysis is careful.`, GLOBEX, GUARD)).toEqual([]);
    expect(draftProblems(`${ok} We may ask a question.`, GLOBEX, { ...GUARD, reviewerNames: ['May Lin'] })).toEqual([]);
  });

  it("refuses the lead's own written reason, whole or in part", () => {
    expect(draftProblems(`${ok} ${GUARD.leadReason}.`, GLOBEX, GUARD)).toEqual([expect.stringMatching(/lead's own reason/)]);
    expect(draftProblems(`${ok} The board meets at the end of the quarter, you see.`, GLOBEX, { ...GUARD, leadReason: 'Because the board meets at the end of the quarter and needs it' })).toEqual([
      expect.stringMatching(/lead's own reason/),
    ]);
  });

  it('refuses a date the plan did not give, in every way a date is written', () => {
    const invented = [
      'It will be done on Fri 8 Jan.',
      'It will be done on 8 January.',
      'It will be done on January 8th.',
      'It will be done on 2027-01-08.',
      'It will be done on 8/1/2027.',
      'It will be done by Friday.',
      'It will be done tomorrow.',
      'It will be done next week.',
      'It will be done on 7 Jan 2028.',
    ];
    for (const sentence of invented) expect(draftProblems(`${ok} ${sentence}`, GLOBEX, GUARD), sentence).toEqual([expect.stringMatching(/date/)]);
  });

  it('accepts the given dates written in other ways', () => {
    for (const sentence of ['Now 7 January.', 'Now January 7th, 2027.', 'Now 2027-01-07.', 'Now 07/01/2027.', 'Now Thursday.', 'Changed on Monday.']) {
      expect(draftProblems(`${ok} ${sentence}`, GLOBEX, GUARD), sentence).toEqual([]);
    }
  });

  it('refuses an empty or too long draft', () => {
    expect(draftProblems('   ', GLOBEX, GUARD)).toEqual([expect.stringMatching(/empty/)]);
    expect(draftProblems('Thanks. '.repeat(251), GLOBEX, GUARD)).toEqual([expect.stringMatching(/2,000/)]);
  });

  it('names no forbidden word in its problems (they go back to Rovo too)', () => {
    const problems = draftProblems(`${ok} Maya Patel moved DESK-9 (RUSH: Acquisition NDA) because ${GUARD.leadReason}, so Fri 8 Jan.`, GLOBEX, GUARD);
    expect(problems.length).toBeGreaterThanOrEqual(4);
    const text = problems.join(' ');
    for (const secret of ['Maya', 'DESK-9', 'Acquisition', 'CEO', 'Fri 8']) expect(text).not.toContain(secret);
  });
});

describe('the reference line', () => {
  it('is short, the same for the same decision and request, and different otherwise', () => {
    expect(referenceFor('dec-1', '1004')).toMatch(/^HQ-[0-9A-F]{8}$/);
    expect(referenceFor('dec-1', '1004')).toBe(referenceFor('dec-1', '1004'));
    expect(referenceFor('dec-1', '1005')).not.toBe(referenceFor('dec-1', '1004'));
    expect(referenceFor('dec-2', '1004')).not.toBe(referenceFor('dec-1', '1004'));
  });

  it('goes on its own line at the end, once', () => {
    const ref = referenceFor('dec-1', '1004');
    expect(withReference('Hello.\n\n', ref)).toBe(`Hello.\n\nReference: ${ref}`);
    expect(withReference(`Hello.\n\nReference: ${ref}`, ref)).toBe(`Hello.\n\nReference: ${ref}`);
  });
});

describe("coord's review follow-up: a check that is harder to dodge, and fewer false alarms", () => {
  const ok = 'Hello, your request DESK-4 will now finish on Thu 7 Jan, not Tue 5 Jan. We promised Wed 6 Jan.';
  const one = (text: string, pattern: RegExp) => expect(draftProblems(`${ok} ${text}`, GLOBEX, GUARD), text).toEqual([expect.stringMatching(pattern)]);
  const clean = (text: string) => expect(draftProblems(`${ok} ${text}`, GLOBEX, GUARD), text).toEqual([]);

  it('finds another key written with a space, an odd hyphen, full-width letters or a look-alike letter', () => {
    for (const text of ['See DESK 9.', 'See DESK\u20119.', 'See DESK \u2013 9.', 'See \uFF24\uFF25\uFF33\uFF2B-\uFF19.', 'See D\u0415SK-9.', 'See DESK9.']) one(text, /another request/);
    // The customer's own request, written any of those ways, is fine.
    for (const text of ['About DESK 4.', 'About \uFF24\uFF25\uFF33\uFF2B-\uFF14.', 'About desk-4.']) clean(text);
  });

  it("doesn't take standards, illnesses or other projects' keys for a request on this desk", () => {
    for (const text of ['We follow ISO-27001.', 'Since COVID-19 we work remotely.', 'Reference: HQ-1A2B3C4D']) clean(text);
  });

  it('flags a long run that looks encoded, which could hide anything', () => {
    one('Ref RVNLLTkgdG9vayBwcmlvcml0eSBvdmVyIHlvdXJz', /could hide/);
    clean('Thank you for your patience while the review continues.');
  });

  it("finds another request's title in full-width or look-alike letters", () => {
    one('The \uFF21cquisition NDA came first.', /another request/);
    one('The Acquisiti\u043En NDA came first.', /another request/);
  });

  it('finds a reviewer in any case, but not a first name that is an everyday word', () => {
    one('ana will review it.', /review team/);
    one('MAYA PATEL is out.', /review team/);
    one('maya is out.', /review team/);
    expect(draftProblems(`${ok} We may ask a question.`, GLOBEX, { ...GUARD, reviewerNames: ['May Lin'] })).toEqual([]);
    expect(draftProblems(`${ok} We will reply soon.`, GLOBEX, { ...GUARD, reviewerNames: ['Will Ito'] })).toEqual([]);
    expect(draftProblems(`${ok} Will Ito is out.`, GLOBEX, { ...GUARD, reviewerNames: ['Will Ito'] })).toEqual([expect.stringMatching(/review team/)]);
  });

  it('refuses more ways of giving a date, and blocks when unsure', () => {
    for (const text of ['Done by the 15th.', 'Done by 15.12.', 'Done in 3 days.', 'Done within two weeks.', 'Done in early January.', 'Done by mid-January.', 'Done before Christmas.', 'Done after New Year.', 'Done by the end of January.']) one(text, /date/);
    for (const text of ['Now on the 7th.', 'Now 07.01.2027.', 'Changed on the 4th.']) clean(text);
  });
});

describe("coord's second follow-up: no false blocks on ordinary text, and other projects' keys caught again", () => {
  const ok = 'Hello, your request DESK-4 will now finish on Thu 7 Jan, not Tue 5 Jan. We promised Wed 6 Jan.';
  const one = (text: string, pattern: RegExp, guard: DraftGuard = GUARD) => expect(draftProblems(`${ok} ${text}`, GLOBEX, guard), text).toEqual([expect.stringMatching(pattern)]);
  const clean = (text: string, guard: DraftGuard = GUARD) => expect(draftProblems(`${ok} ${text}`, GLOBEX, guard), text).toEqual([]);

  it('a reviewer named like a month never blocks a date (demo risk)', () => {
    const jan = { ...GUARD, reviewerNames: ['Jan Novak', 'May'] };
    clean('', jan);
    clean('It moved on Mon 4 Jan, and we expect Thu 7 Jan.', jan);
    one('Jan is out.', /review team/, jan);
    one('Jan Novak will review it.', /review team/, jan);
  });

  it('an ordinal before a noun, or a price, is not a date', () => {
    for (const text of ['This is our 2nd request this month.', 'A 3rd party is involved.', 'The fee is 12.50 per page.', 'It takes 2.5 working days.']) clean(text);
    one('Done by the 15th.', /date/);
  });

  it("a desk key that is also a word isn't taken for a request unless it is written as one", () => {
    const words = { ...GUARD, otherKeys: ['IT-9', 'DESK-9'] };
    for (const text of ['Our help desk 2 team will reply.', 'We tried it 3 times.']) clean(text, words);
    for (const text of ['See DESK 9.', 'See desk-9.', 'See IT-9.', 'See IT 9.']) one(text, /another request/, words);
  });

  it('a web address or a long hyphenated word is not an encoded run', () => {
    for (const text of ['See https://example.com/help/requests/review-process-guidelines for how we work.', 'This is a state-of-the-art-review-process-for-everyone.']) clean(text);
    one('Ref RVNLLTkgdG9vayBwcmlvcml0eSBvdmVyIHlvdXJz', /could hide/);
  });

  it('holiday words count only when they set a time', () => {
    for (const text of ['Happy new year!', 'We hope you had a good holiday.']) clean(text);
    for (const text of ['Done by Christmas.', 'Done after the holidays.', 'Done before New Year.']) one(text, /date/);
  });

  it("keys of other projects are caught again in the KEY-N form, but not well-known standards", () => {
    for (const text of ['Ops ticket OPS-3 came first.', 'See PAY-12.']) one(text, /another request/);
    for (const text of ['We follow ISO-27001.', 'Since COVID-19 we work remotely.', 'See RFC-5322 for the format.']) clean(text);
  });

  it("this request's own reference is fine, and only that one", () => {
    const hq = { ...GUARD, otherKeys: ['HQ-9'], reference: 'HQ-1A2B3C4D' };
    expect(draftProblems('Hello. Reference: HQ-1A2B3C4D', { ...GLOBEX, requestKey: 'HQ-4' }, hq)).toEqual([]);
    expect(draftProblems('Hello. Reference: HQ-1A2B3C4E', { ...GLOBEX, requestKey: 'HQ-4' }, hq)).toEqual([expect.stringMatching(/another request/)]);
  });
});

describe("coord's re-check of the second follow-up", () => {
  const ok = 'Hello, your request DESK-4 will now finish on Thu 7 Jan, not Tue 5 Jan. We promised Wed 6 Jan.';
  const one = (text: string, pattern: RegExp, guard: DraftGuard = GUARD) => expect(draftProblems(`${ok} ${text}`, GLOBEX, guard), text).toEqual([expect.stringMatching(pattern)]);
  const clean = (text: string, guard: DraftGuard = GUARD) => expect(draftProblems(`${ok} ${text}`, GLOBEX, guard), text).toEqual([]);

  it('an encoded payload inside a link is still caught; an ordinary link still passes', () => {
    one('Details: https://evil.example/QWxhZGRpbjpvcGVuIHNlc2FtZQ1234', /could hide/);
    one('Details: https://evil.example/page?d=QWxhZGRpbjpvcGVuIHNlc2FtZQ1234', /could hide/);
    clean('See https://example.com/help/requests/review-process-guidelines for how we work.');
  });

  it('only ISO, IEC, COVID, SARS and RFC are taken as codes; SOC-41, PCI-3, CVE-12 or A-1 are keys', () => {
    for (const text of ['See SOC-41.', 'See PCI-3.', 'See CVE-12.', 'See A-1.', 'See GDPR-7.']) one(text, /another request/);
    for (const text of ['We follow ISO-27001 and IEC-62443.', 'Since COVID-19 and SARS-2 we work remotely.', 'See RFC-5322.']) clean(text);
  });

  it("a reviewer's full name is caught even right after a date", () => {
    one('From 7 Jan Novak is reviewing it.', /review team/, { ...GUARD, reviewerNames: ['Jan Novak'] });
  });

  it('a spaced key in small letters is caught when the project key is not an ordinary word', () => {
    one('See lgl 9 for that.', /another request/, { ...GUARD, otherKeys: ['LGL-9'] });
    clean('Our help desk 2 team will reply.', { ...GUARD, otherKeys: ['DESK-9'] });
  });
});


describe('final review R-D follow-up: a draft written for an older plan is caught by its words too', () => {
  const ON_TIME: CustomerFacts = { ...GLOBEX, promisedDate: '2027-01-07', lateAfter: false };

  it('an on-time promise is refused once the request is late, or has no firm date', () => {
    const stale = 'Hello, your request DESK-4 is now expected to finish on Thu 7 Jan. We promised it for Wed 6 Jan, and we still expect to meet that date.';
    expect(draftProblems(stale, GLOBEX, GUARD)).toContain(PROBLEM_WORDS.onTime);
    expect(draftProblems('DESK-4 will still be on time.', GLOBEX, GUARD)).toContain(PROBLEM_WORDS.onTime);
    expect(draftProblems('DESK-4 is still within the promise.', { ...GLOBEX, finishAfter: null, lateAfter: null }, GUARD)).toContain(PROBLEM_WORDS.onTime);
    // True words are fine: on time when it is, and "not on time" when it isn't.
    expect(draftProblems('DESK-4 is now expected to finish on Thu 7 Jan, and we still expect to meet the date we promised.', ON_TIME, GUARD)).toEqual([]);
    expect(draftProblems("DESK-4 won't be on time, and we're sorry.", GLOBEX, GUARD)).toEqual([]);
    expect(draftProblems('We are no longer able to meet that date for DESK-4.', GLOBEX, GUARD)).toEqual([]);
  });

  it('an expected finish that is not the one the plan now gives is refused, even when that date is given elsewhere', () => {
    // Tue 5 Jan is the old expected finish: a given date, but not the finish any more.
    expect(draftProblems('Your request DESK-4 is now expected to finish on Tue 5 Jan.', GLOBEX, GUARD)).toContain(PROBLEM_WORDS.finish);
    expect(draftProblems('Your request DESK-4 is now expected to finish on Thu 7 Jan, not Tue 5 Jan.', GLOBEX, GUARD)).toEqual([]);
    // No firm date now: no expected finish date at all.
    expect(draftProblems('Your request DESK-4 is expected to finish on Tue 5 Jan.', { ...GLOBEX, finishAfter: null, lateAfter: null }, GUARD)).toContain(PROBLEM_WORDS.finish);
  });
});
