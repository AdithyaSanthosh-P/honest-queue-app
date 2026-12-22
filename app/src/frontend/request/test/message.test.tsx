/**
 * The message to the customer, in the request panel (wave 2, feature B), against the stand-in.
 * After a lead accepts the rush at the top, Globex's panel offers a draft for Globex's customer:
 * the plain template, or Rovo's; the lead edits it and sends it after saying yes once more.
 * Verify: `npm test -- message`.
 */
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { act, type ReactTestInstance } from 'react-test-renderer';
import type { Backend, CustomerMessageView, ResolverName } from '../../../../shared';
import { createFakeBackend, SAMPLE, type FakeBackend } from '../../../../shared/fakes';
import { BackendProvider } from '../../shared';
import { elements, render, settle, words } from '../../shared/test/render';
import { RequestScreen } from '../RequestScreen';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: () => Promise.resolve({}) }, invoke: () => Promise.reject(new Error('no bridge')) }));

const LEAD_REASON = "The CEO's office needs this NDA before Friday's board meeting.";

async function idOf(fake: FakeBackend, key: string): Promise<string> {
  const desk = await fake.invoke('getDesk', { projectId: SAMPLE.projectId });
  if (!desk.ok) throw new Error(desk.error.message);
  const row = [...desk.data.requests, ...desk.data.unplaced].find((candidate) => candidate.key === key);
  if (!row) throw new Error(`no request ${key}`);
  return row.requestId;
}

/** The rush taken at the top with a written reason: Globex moves. Answers the decision's ID. */
async function acceptRushAtTop(fake: FakeBackend, retryId = 'retry-1'): Promise<string> {
  const rushId = await idOf(fake, SAMPLE.rushKey);
  const preview = await fake.invoke('compareOffers', { requestId: rushId, placements: [{ kind: 'top' }] });
  if (!preview.ok) throw new Error(preview.error.message);
  const accepted = await fake.invoke('acceptOffer', {
    previewId: preview.data.previewId,
    offerId: preview.data.offers[0].offerId,
    position: 0,
    reason: LEAD_REASON,
    reasonCategory: 'leadership-priority',
    retryId,
  });
  if (!accepted.ok) throw new Error(accepted.error.message);
  return accepted.data.decision.decisionId;
}

/** Records the calls on their way to the stand-in; `override` may answer one instead. */
function recording(fake: FakeBackend, override?: (name: ResolverName, payload: unknown) => Promise<unknown> | null) {
  const calls: Array<{ name: ResolverName; payload: unknown }> = [];
  const invoke = fake.invoke as (name: ResolverName, payload?: unknown) => Promise<unknown>;
  const backend = {
    invoke: (name: ResolverName, payload?: unknown) => {
      calls.push({ name, payload });
      return override?.(name, payload) ?? invoke(name, payload);
    },
  } as unknown as Backend;
  return { backend, calls };
}

async function openPanel(backend: Backend, requestId: string, rovo?: { prompts: string[] }): Promise<ReactTestInstance> {
  const screen = await render(
    <BackendProvider backend={backend}>
      <RequestScreen requestId={requestId} rovoEnabled={rovo !== undefined} openRovo={(prompt) => void rovo?.prompts.push(prompt)} />
    </BackendProvider>,
  );
  await settle();
  await settle();
  return screen.root;
}

const buttons = (root: ReactTestInstance, label: string) => elements(root, 'Button').filter((candidate) => words(candidate) === label);

async function press(root: ReactTestInstance, label: string): Promise<void> {
  const found = buttons(root, label);
  expect(found.length, `button "${label}"`).toBeGreaterThan(0);
  await act(async () => (found[0].props.onClick as () => void)());
  await settle();
  await settle();
}

const draftArea = (root: ReactTestInstance) => elements(root, 'TextArea').find((node) => node.props.id === 'hq-customer-message');

async function type(root: ReactTestInstance, text: string): Promise<void> {
  const area = draftArea(root);
  expect(area, 'the draft box').toBeDefined();
  await act(async () => (area?.props.onChange as (event: unknown) => void)({ target: { value: text } }));
}

describe('the message to the customer whose request moved', () => {
  it('appears on the moved request for a lead, starting from the plain draft built from its own facts', async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const root = await openPanel(fake, await idOf(fake, SAMPLE.globexKey));
    const text = words(root);
    expect(text).toContain('Message to the customer');
    const area = draftArea(root);
    expect(String(area?.props.defaultValue)).toContain(SAMPLE.globexKey);
    expect(String(area?.props.defaultValue)).not.toContain(SAMPLE.rushKey);
    // The facts the draft may use, shown with it, and nothing about the rush or the lead's words.
    const facts = elements(root, 'Text').map(words).find((line) => line.startsWith('Promised') && line.includes(' · '));
    expect(facts).toMatch(/^Promised Wed 6 Jan · was expected Tue 5 Jan · now expected Thu 7 Jan, later than promised · changed Mon 4 Jan · kind of reason: a leadership priority$/);
    // The record above shows agents the lead's reason; the message and its facts never do.
    expect(String(area?.props.defaultValue)).not.toContain(LEAD_REASON);
    // Rovo is off: no Rovo button, and the plain draft still works.
    expect(buttons(root, 'Draft with Rovo')).toHaveLength(0);
    expect(buttons(root, 'Send to the customer')).toHaveLength(1);
  });

  it('is not offered on the rush request itself, nor to an agent who is not a lead', async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const rush = await openPanel(fake, await idOf(fake, SAMPLE.rushKey));
    expect(words(rush)).not.toContain('Message to the customer');
    fake.control.setRole('agent');
    const asAgent = await openPanel(fake, await idOf(fake, SAMPLE.globexKey));
    expect(words(asAgent)).not.toContain('Message to the customer');
  });

  it('"Draft with Rovo" opens the agent with only this customer\'s facts and the decision; then the saved draft loads', async () => {
    const fake = createFakeBackend();
    const decisionId = await acceptRushAtTop(fake);
    const rovo = { prompts: [] as string[] };
    const root = await openPanel(fake, await idOf(fake, SAMPLE.globexKey), rovo);
    await press(root, 'Draft with Rovo');
    expect(rovo.prompts).toHaveLength(1);
    expect(rovo.prompts[0]).toContain(SAMPLE.globexKey);
    expect(rovo.prompts[0]).toContain(decisionId);
    expect(rovo.prompts[0]).toContain('save-customer-draft');
    expect(rovo.prompts[0]).not.toContain(SAMPLE.rushKey);
    expect(rovo.prompts[0]).not.toContain(LEAD_REASON);
    expect(words(root)).toMatch(/Rovo saves its draft here/);
    // Rovo saves through the tool; the lead loads it.
    const drafted = 'Hello, your request DESK-102 is now expected on Thu 7 Jan, after the date we promised. We are sorry.';
    await fake.action('save-customer-draft', { requestKey: SAMPLE.globexKey, decisionId, message: drafted });
    await press(root, "Load Rovo's draft");
    expect(draftArea(root)?.props.defaultValue).toBe(drafted);
    expect(words(root)).toContain('Drafted by Rovo');
  });

  it('saving shows what must change, in plain words, without repeating what was found', async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const root = await openPanel(fake, await idOf(fake, SAMPLE.globexKey));
    await type(root, `Hello. ${SAMPLE.rushKey} was taken first, so DESK-102 now finishes on Thu 7 Jan.`);
    await press(root, 'Save draft');
    const text = words(root);
    expect(text).toMatch(/names another request/);
    expect(text).toMatch(/Saved/);
  });

  it('sending asks once more, then posts it and shows it as sent; it can be sent only once', async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const { backend, calls } = recording(fake);
    const root = await openPanel(backend, await idOf(fake, SAMPLE.globexKey));
    await press(root, 'Send to the customer');
    expect(calls.filter((entry) => entry.name === 'sendCustomerMessage')).toHaveLength(0);
    expect(words(root)).toMatch(/public comment/);
    await press(root, 'Send now');
    expect(calls.filter((entry) => entry.name === 'sendCustomerMessage')).toHaveLength(1);
    const text = words(root);
    expect(text).toMatch(/Sent to the customer/);
    expect(text).toContain('Dana Lead');
    expect(buttons(root, 'Send to the customer')).toHaveLength(0);
    expect(draftArea(root)).toBeUndefined();
  });

  it('a draft with problems is not sent: the problems are shown and the box stays', async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const root = await openPanel(fake, await idOf(fake, SAMPLE.globexKey));
    await type(root, 'Hello. It will now be done on Fri 15 Jan.');
    await press(root, 'Send to the customer');
    await press(root, 'Send now');
    const text = words(root);
    expect(text).toMatch(/date the plan doesn't/);
    expect(text).not.toMatch(/Sent to the customer/);
    expect(draftArea(root)).toBeDefined();
  });

  it('"Use the plain draft" puts the template back', async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const root = await openPanel(fake, await idOf(fake, SAMPLE.globexKey));
    const template = String(draftArea(root)?.props.defaultValue);
    await type(root, 'Something else entirely');
    await press(root, 'Save draft');
    expect(draftArea(root)?.props.defaultValue).toBe('Something else entirely');
    await press(root, 'Use the plain draft');
    expect(draftArea(root)?.props.defaultValue).toBe(template);
  });

  it('when the server says a newer decision moved the request, the box goes and the panel says why', async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const { backend } = recording(fake, (name, payload) => {
      if (name !== 'sendCustomerMessage') return null;
      return (async () => {
        const now = await fake.invoke('getCustomerMessage', payload as { requestId: string; decisionId: string });
        if (!now.ok) throw new Error(now.error.message);
        const view: CustomerMessageView = { ...now.data, current: false };
        return { ok: false, error: { code: 'STALE', message: 'A newer decision has moved this request since.', details: { kind: 'message-stale', view } } };
      })();
    });
    const root = await openPanel(backend, globexId);
    await press(root, 'Send to the customer');
    await press(root, 'Send now');
    expect(words(root)).toMatch(/newer decision/);
    expect(draftArea(root)).toBeUndefined();
    expect(buttons(root, 'Send to the customer')).toHaveLength(0);
  });

  it("a send that couldn't reach the server says so, and nothing is shown as sent", async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const { backend } = recording(fake, (name) => (name === 'sendCustomerMessage' ? Promise.resolve({ ok: false, error: { code: 'FAILED', message: '' } }) : null));
    const root = await openPanel(backend, await idOf(fake, SAMPLE.globexKey));
    await press(root, 'Send to the customer');
    await press(root, 'Send now');
    const text = words(root);
    expect(text).toMatch(/may not have been sent/);
    expect(text).not.toMatch(/Sent to the customer/);
    // No absolute promise (Astra's third review, 8.3): it says what the retry does instead.
    expect(text).not.toMatch(/never posted twice|ever posted twice/);
    expect(text).toContain('Before posting again, Honest Queue looks for this message on the request, and stops if it can\'t read every comment.');
  });

  it("a send Jira refused gives Jira's reason and what a retry does, without promising it can never post twice", async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const { backend } = recording(fake, (name) => (name === 'sendCustomerMessage' ? Promise.resolve({ ok: false, error: { code: 'FAILED', message: 'Jira refused the comment.' } }) : null));
    const root = await openPanel(backend, await idOf(fake, SAMPLE.globexKey));
    await press(root, 'Send to the customer');
    await press(root, 'Send now');
    const text = words(root);
    expect(text).toContain('Jira refused the comment.');
    expect(text).not.toMatch(/ever posted twice/);
    expect(text).toContain('You can try again: before posting, Honest Queue looks for this message on the request.');
  });

  it("says the check is a best effort and the lead's review is the final guard", async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const root = await openPanel(fake, await idOf(fake, SAMPLE.globexKey));
    expect(words(root)).toMatch(/your review is the final guard/);
  });

  it("when Rovo's draft replaces one the lead edited, the panel says so and can put the lead's back", async () => {
    const fake = createFakeBackend();
    const decisionId = await acceptRushAtTop(fake);
    const rovo = { prompts: [] as string[] };
    const root = await openPanel(fake, await idOf(fake, SAMPLE.globexKey), rovo);
    const mine = 'My own words for DESK-102, now expected on Thu 7 Jan.';
    await type(root, mine);
    await press(root, 'Save draft');
    await press(root, 'Draft with Rovo');
    await fake.action('save-customer-draft', { requestKey: SAMPLE.globexKey, decisionId, message: 'Rovo words for DESK-102: Thu 7 Jan.' });
    await press(root, "Load Rovo's draft");
    expect(words(root)).toMatch(/replaced the draft you edited/);
    // Closed and opened again: the offer is still there (kept on the server).
    const reopened = await openPanel(fake, await idOf(fake, SAMPLE.globexKey), rovo);
    expect(words(reopened)).toMatch(/replaced the draft you edited/);
    await press(reopened, 'Put my draft back');
    expect(draftArea(reopened)?.props.defaultValue).toBe(mine);
    expect(words(reopened)).toContain('Edited by a desk lead.');
    expect(words(reopened)).not.toMatch(/replaced the draft you edited/);
  });
});

describe('final review R-D: the message panel and the plan as it is now', () => {
  it("sends the facts it showed; when the plan changed, shows the new draft and says why; sample and saved day in the desk's zone", async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const globexId = await idOf(fake, SAMPLE.globexKey);
    let stale = false;
    const { backend, calls } = recording(fake, (name, payload) => {
      if (name !== 'getCustomerMessage' && name !== 'sendCustomerMessage') return null;
      return (async () => {
        const base = await fake.invoke('getCustomerMessage', { requestId: globexId, decisionId: (payload as { decisionId: string }).decisionId });
        if (!base.ok) throw new Error(base.error.message);
        // Saved at 20:00 UTC on Monday 4 Jan: Tuesday 5 Jan in India.
        const view: CustomerMessageView = { ...base.data, factsKey: stale ? 'facts-new' : 'facts-old', sample: true, timeZone: 'Asia/Kolkata', changedSince: null, draft: { ...base.data.draft, source: 'lead', savedAt: '2027-01-04T20:00:00.000Z' } };
        if (name === 'getCustomerMessage') return { ok: true, data: view };
        stale = true;
        const fresh: CustomerMessageView = { ...view, factsKey: 'facts-new', changedSince: 'The plan has changed since this decision. Here is a new draft with today\'s dates.', draft: { text: 'A new draft', source: 'template', savedAt: null } };
        return { ok: false, error: { code: 'STALE', message: fresh.changedSince, details: { kind: 'message-stale', view: fresh } } };
      })();
    });
    const root = await openPanel(backend, globexId);
    expect(words(root)).toContain('Saved Tue 5 Jan.');
    expect(words(root)).toMatch(/sample desk/);
    await press(root, 'Send to the customer');
    await press(root, 'Send now');
    const sent = calls.find((call) => call.name === 'sendCustomerMessage');
    expect(sent?.payload).toMatchObject({ factsKey: 'facts-old' });
    expect(words(root)).toMatch(/plan has changed since this decision/);
    expect(String(draftArea(root)?.props.defaultValue)).toBe('A new draft');
  });
});

describe('final review R-D follow-up: saving goes with the facts it showed, and the panel gives the real reason', () => {
  it('saves with the facts key it showed; words set aside because the plan changed are offered back with that reason', async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const mine = 'My own words, written for the old dates.';
    const { backend, calls } = recording(fake, (name, payload) => {
      if (name !== 'getCustomerMessage' && name !== 'saveCustomerMessage') return null;
      return (async () => {
        const base = await fake.invoke('getCustomerMessage', { requestId: globexId, decisionId: (payload as { decisionId: string }).decisionId });
        if (!base.ok) throw new Error(base.error.message);
        const view: CustomerMessageView = { ...base.data, factsKey: 'facts-old' };
        if (name === 'getCustomerMessage') return { ok: true, data: view };
        const fresh: CustomerMessageView = {
          ...view,
          factsKey: 'facts-new',
          changedSince: "The plan has changed since this decision. Here is a new draft with today's dates.",
          draft: { text: 'A new draft', source: 'template', savedAt: null },
          replacedLeadDraft: { text: mine, savedAt: '2027-01-04T09:00:00.000Z', why: 'plan-changed' },
        };
        return { ok: false, error: { code: 'STALE', message: 'changed', details: { kind: 'message-stale', view: fresh } } };
      })();
    });
    const root = await openPanel(backend, globexId);
    await type(root, mine);
    await press(root, 'Save draft');
    expect(calls.find((call) => call.name === 'saveCustomerMessage')?.payload).toMatchObject({ text: mine, factsKey: 'facts-old' });
    const text = words(root);
    expect(text).toMatch(/plan changed after your draft was written/i);
    expect(text).not.toMatch(/Rovo's draft replaced/);
    expect(buttons(root, 'Put my draft back')).toHaveLength(1);
  });

  it('a decision that is no longer current says the reason the server gave', async () => {
    const fake = createFakeBackend();
    await acceptRushAtTop(fake);
    const globexId = await idOf(fake, SAMPLE.globexKey);
    const { backend } = recording(fake, (name, payload) => {
      if (name !== 'getCustomerMessage') return null;
      return (async () => {
        const base = await fake.invoke('getCustomerMessage', payload as { requestId: string; decisionId: string });
        if (!base.ok) throw new Error(base.error.message);
        return { ok: true, data: { ...base.data, current: false, whyNotCurrent: 'This request no longer has a place in the queue, so this message is out of date.' } };
      })();
    });
    const root = await openPanel(backend, globexId);
    expect(words(root)).toMatch(/no longer has a place in the queue/);
    expect(words(root)).not.toMatch(/newer decision/);
  });
});
