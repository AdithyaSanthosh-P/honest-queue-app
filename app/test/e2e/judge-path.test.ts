/**
 * The judge's path, end to end, through the REAL handlers: the resolvers (`dispatch` on `LIVE`),
 * the Rovo/MCP tools (`act*`), the queue consumer (`mirrorConsumer`) and the triggers. Only the
 * platform is replaced: Forge SQL by the in-memory twin, Jira by a fake site, the queue by a list
 * this test delivers. Everything else is the shipped code.
 *
 * 1. An empty install: the agent tool, the portal and the queue page are each touched before any
 *    table exists. Each answers "setting up" and the setup is queued; the queued job runs the
 *    migrations and the store is ready (L1's 4.15.0 bug class: it must never come back).
 * 2. Get started → sample desk (one lost reply on the way) → desk → compare → accept (double
 *    click) → the mirror job → the record on the moved request and in its portal → the tools give
 *    the screens' dates → Remove sample data leaves nothing.
 *
 * 3. Wave 2 from an empty install: a rush's due date changes and the alert posts one internal note
 *    (the fairest place in it, a restricted request masked, the cooldown kept); the Automation action
 *    and compare-offers agree; the lead accepts the fairest place; the customer of a moved request
 *    (Umbrella) gets one public message, after a draft naming others is refused; promise-stats and
 *    list-desk agree with the dashboard; the portal's reporter picks a date and the lead confirms it,
 *    while another customer can't see the dates; Remove sample data leaves nothing, new tables too.
 *
 * Verify: `npm test -- judge-path`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MemoryTables } from '../mocks/memory-tables';
import type { FakeSite } from '../mocks/fake-site';

const world = vi.hoisted(() => ({
  db: null as unknown as MemoryTables,
  site: null as unknown as FakeSite,
  queue: [] as Array<{ key: string; body: Record<string, unknown>; delayInSeconds?: number; concurrency?: { key: string; limit: number }; due: number }>,
  migrated: new Set<string>(),
  lock: null as unknown,
  /** Starts delivering queued jobs in the background, as Forge does; set once the consumer is loaded. */
  kick: () => undefined as void,
  /**
   * Holds every job until `deliver()`: for a test that must see the state before a job runs. Without it
   * the background delivery could finish the setup between two "before setup" calls (CI run #38).
   */
  held: false,
}));

vi.mock('@forge/events', () => ({
  Queue: class {
    private readonly key: string;
    constructor(params: { key: string }) {
      this.key = params.key;
    }
    async push(events: unknown) {
      // A job pushed with a delay waits until the clock reaches it, as Forge holds it (wave 2: the rush alert's cooldown).
      for (const event of [events].flat() as Array<{ body: Record<string, unknown>; delayInSeconds?: number }>) {
        world.queue.push({ key: this.key, ...event, due: Date.now() + (event.delayInSeconds ?? 0) * 1000 });
      }
      setTimeout(() => world.kick(), 0);
      return { jobId: `job-${world.queue.length}` };
    }
  },
}));
// Real Forge SQL must never be reached: every table goes through the twin. If it is, the test fails loudly.
vi.mock('@forge/sql', () => ({
  sql: {
    executeDDL: async () => ({}),
    prepare: () => {
      throw new Error('the real Forge SQL was reached: a store call bypassed the twin');
    },
  },
  migrationRunner: {},
}));
// One stand-in for the whole file, always pointing at this test's twin: the live tools build their
// services once and keep them, as they do on Forge.
vi.mock('../../src/store/tables', async (original) => ({
  ...(await original<typeof import('../../src/store/tables')>()),
  sqlTables: () => new Proxy({}, { get: (_target, table) => (world.db as unknown as Record<string | symbol, unknown>)[table] }),
}));
vi.mock('../../src/store/sql', async (original) => ({
  ...(await original<typeof import('../../src/store/sql')>()),
  forgeRunner: async () => ({ execute: async () => Promise.reject(new Error('no raw SQL in the e2e: every table goes through the twin')) }),
}));
vi.mock('../../src/store/migrations', async (original) => {
  const real = await original<typeof import('../../src/store/migrations')>();
  const { MIGRATIONS } = await import('../../src/store/schema');
  // The migration runner and its lock: the tables appear once every migration has run.
  const runner = {
    queued: [] as string[],
    enqueue(name: string) {
      this.queued.push(name);
      return this;
    },
    async run() {
      const ran = this.queued.filter((name) => !world.migrated.has(name));
      for (const name of this.queued) world.migrated.add(name);
      this.queued = [];
      if (MIGRATIONS.every((migration) => world.migrated.has(migration.name))) world.db.missingTables(false);
      return ran;
    },
    async list() {
      return [...world.migrated].map((name) => ({ name }));
    },
  };
  return { ...real, forgeMigrationRunner: async () => runner, sqlMigrationLock: () => world.lock };
});
// Like the tables: one transport for the whole file, always reaching this test's site.
vi.mock('../../src/jira/client', async (original) => ({
  ...(await original<typeof import('../../src/jira/client')>()),
  forgeTransport: async () => ({ request: (...args: Parameters<FakeSite['jira']['request']>) => world.site.jira.request(...args) }),
}));

// The request panel itself is drawn for the accept step (part 3, C): UI Kit as named elements, no bridge.
vi.mock('@forge/react', () => import('../../src/frontend/shared/test/forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: () => Promise.resolve({}) }, invoke: () => Promise.reject(new Error('no bridge')), rovo: { isEnabled: () => Promise.resolve(false) } }));

import { createElement } from 'react';
import { act, type ReactTestInstance } from 'react-test-renderer';
import { actCompareOffers, actListDesk, actPromiseStats, actSaveCustomerDraft, automationCheckImpact, mirrorConsumer, onIssueEvent } from '../../src';
import { BackendProvider } from '../../src/frontend/shared';
import { elements, render, settle, words } from '../../src/frontend/shared/test/render';
import { RequestScreen } from '../../src/frontend/request/RequestScreen';
import type { Backend, DecisionRecord } from '../../shared';
import { dispatch, LIVE } from '../../src/handlers/resolvers';
import { isToolError, type ActionKey, type ActionReply, type ResolverName, type ResultOf, type SampleDeskState, type RemoveSampleData } from '../../shared';
import { DECISION_PROPERTY_KEY } from '../../shared/offers';
import { FIXTURE, SAMPLE_LABEL } from '../../src/services/sample/fixture';
import { APP_ACCOUNT, createFakeSite } from '../mocks/fake-site';
import { createMemoryLock, createMemoryTables } from '../mocks/memory-tables';

const LEAD = 'lead-1';
const CUSTOMER = 'customer-1';
const OTHER_CUSTOMER = 'customer-2';

beforeEach(async () => {
  // A job still running from the last test must not land in this one's tables.
  if (running) await running;
  world.held = false;
  world.db = createMemoryTables();
  world.db.missingTables(true); // an empty install: no table exists yet
  world.migrated = new Set();
  world.lock = createMemoryLock();
  world.queue = [];
  delivered = 0;
  world.site = createFakeSite({
    people: [
      { accountId: LEAD, displayName: 'Dana Lead', admin: true },
      { accountId: CUSTOMER, displayName: 'Casey Customer', admin: false },
      { accountId: OTHER_CUSTOMER, displayName: 'Robin Other', admin: false },
    ],
    projects: [{ id: '20000', key: 'CLSD', name: 'Legal service desk', deskId: '7' }],
    issues: [{ id: '30000', key: 'CLSD-1', projectId: '20000', summary: 'A real request', reporter: CUSTOMER }],
  });
});

/** A screen calling a resolver, as the platform hands it over. */
async function screen<K extends ResolverName>(name: K, payload: unknown, who: { accountId: string; accountType?: string; extension?: unknown }): Promise<ResultOf<K>> {
  world.site.as(who.accountId);
  return (await dispatch(name, { payload, context: { accountId: who.accountId, accountType: who.accountType ?? 'licensed', extension: who.extension ?? {} } }, LIVE)) as ResultOf<K>;
}

const ok = <T>(reply: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!reply.ok) throw new Error(`${reply.error.code}: ${reply.error.message}`);
  return reply.data;
};

/**
 * The queue, as Forge runs it: jobs are delivered in the background, one at a time, while the
 * caller carries on (a screen polling for the sample space keeps waiting while its job runs).
 */
let running: Promise<void> | null = null;
let delivered = 0;
/** The first job whose time has come, or -1: a delayed job waits for the clock. */
const nextDue = (): number => world.queue.findIndex((job) => job.due <= Date.now());
world.kick = () => {
  if (world.held) return;
  running ??= (async () => {
    while (nextDue() >= 0) {
      if (delivered > 500) throw new Error('the queue never emptied');
      const [job] = world.queue.splice(nextDue(), 1);
      expect(job.key).toBe('hq-mirror');
      await mirrorConsumer({ body: job.body, jobId: `job-${delivered}`, queueName: job.key } as never);
      delivered += 1;
    }
  })().finally(() => {
    running = null;
  });
};

/** Waits until every queued job has been delivered; answers how many were delivered meanwhile. */
async function deliver(): Promise<number> {
  world.held = false;
  const before = delivered;
  for (;;) {
    if (nextDue() >= 0) world.kick();
    if (running) await running;
    else if (nextDue() < 0) return delivered - before;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** The agent or an MCP client calling a tool: the caller is in the platform's `principal`. */
async function tool<K extends ActionKey>(handler: (payload: never, context: never) => Promise<ActionReply<K>>, inputs: Record<string, unknown>, accountId = LEAD): Promise<ActionReply<K>> {
  world.site.as(accountId);
  return handler({ ...inputs, context: {} } as never, { principal: { accountId } } as never);
}

/**
 * The lead on the rush request's panel, drawn from the shipped screen with every call going to the
 * real resolvers: Compare offers, Choose this offer on the card badged "Fairest", give a reason,
 * Accept. Answers the decision that was recorded.
 */
async function acceptOnPanel(requestId: string, extension: unknown, why: { reason: string; category: string }): Promise<DecisionRecord> {
  let recorded: DecisionRecord | null = null;
  const backend = {
    invoke: async (name: ResolverName, payload?: unknown) => {
      const result = await screen(name, payload, { accountId: LEAD, extension });
      if (name === 'acceptOffer' && (result as { ok: boolean }).ok) recorded = (result as { data: { decision: DecisionRecord } }).data.decision;
      return result;
    },
  } as unknown as Backend;
  const drawn = await render(createElement(BackendProvider, { backend, children: createElement(RequestScreen, { requestId }) }));
  const root = drawn.root;
  /** Lets the real resolvers answer and the screen redraw. */
  const until = async (what: string, done: () => boolean) => {
    for (let tick = 0; tick < 200 && !done(); tick += 1) await settle();
    if (!done()) throw new Error(`the panel never showed ${what}: ${words(root)}`);
  };
  const button = (inside: ReactTestInstance, label: string) => elements(inside, 'Button').find((node) => words(node) === label);
  const press = async (node: ReactTestInstance | undefined) => {
    if (node === undefined) throw new Error(`no button: ${words(root)}`);
    await act(async () => (node.props.onClick as () => void)());
    await settle();
  };
  await until('Compare offers', () => button(root, 'Compare offers') !== undefined);
  await press(button(root, 'Compare offers'));
  const cards = () => elements(root, 'SectionMessage').filter((node) => button(node, 'Choose this offer') !== undefined);
  await until('the offers', () => cards().length > 0);
  const fairest = cards().filter((card) => elements(card, 'Lozenge').some((badge) => words(badge) === 'Fairest'));
  expect(fairest).toHaveLength(1);
  // The sample's merged card: two reasons, one place.
  expect(String(fairest[0].props.title)).toMatch(/^At place 3: .*the fairest place$/);
  await press(button(fairest[0], 'Choose this offer'));
  const select = elements(root, 'Select').find((node) => node.props.inputId === 'hq-accept-category');
  await act(async () => (select?.props.onChange as (option: unknown) => void)({ value: why.category }));
  const area = elements(root, 'TextArea').find((node) => node.props.id === 'hq-accept-reason');
  await act(async () => (area?.props.onChange as (event: unknown) => void)({ target: { value: why.reason } }));
  await press(button(root, 'Accept'));
  await until('the recorded decision', () => recorded !== null);
  drawn.unmount();
  return recorded as unknown as DecisionRecord;
}

const answer = <K extends ActionKey>(reply: ActionReply<K>): Exclude<ActionReply<K>, { error: unknown }> => {
  if (isToolError(reply)) throw new Error(`${reply.error.code}: ${reply.error.message}`);
  return reply as Exclude<ActionReply<K>, { error: unknown }>;
};

describe('the judge path, end to end through the real handlers', () => {
  it('1. an empty install: the agent, the portal and the queue page each say "setting up" and queue the setup; the queued job makes it ready', async () => {
    // Every "before setup" call is asserted before the queued setup can run (CI run #38 was flaky here).
    world.held = true;
    // The agent tool first, before any table exists.
    expect(await tool(actListDesk, { spaceKey: 'CLSD' })).toEqual({ error: { code: 'SETTING_UP', message: 'Honest Queue is setting up; try again in 2 to 3 minutes.' } });
    // Then a customer opens the portal on their request.
    const portal = await screen('getPortalPromise', { requestKey: 'CLSD-1' }, { accountId: CUSTOMER, accountType: 'customer', extension: { request: { key: 'CLSD-1' } } });
    expect(portal).toMatchObject({ ok: false, error: { code: 'SETTING_UP' } });
    // Then the lead opens the queue page.
    const queuePage = await screen('getDesk', { projectId: '20000' }, { accountId: LEAD, extension: { project: { id: '20000' } } });
    expect(queuePage).toMatchObject({ ok: false, error: { code: 'SETTING_UP' } });

    // The setup was queued (as a job, not left to run after a reply, where Forge freezes it).
    expect(world.queue.some((job) => job.body.kind === 'migrate')).toBe(true);
    await deliver();

    // Ready: the same three calls now get real answers.
    expect(ok(await screen('getStartState', undefined, { accountId: LEAD }))).toMatchObject({ spaces: [{ projectKey: 'CLSD', deskId: null }] });
    expect(await screen('getDesk', { projectId: '20000' }, { accountId: LEAD, extension: { project: { id: '20000' } } })).toMatchObject({ ok: false, error: { code: 'NOT_CONFIGURED' } });
    expect(await tool(actListDesk, { spaceKey: 'CLSD' })).toMatchObject({ error: { code: 'NOT_VISIBLE' } });
    expect(ok(await screen('getPortalPromise', { requestKey: 'CLSD-1' }, { accountId: CUSTOMER, accountType: 'customer', extension: { request: { key: 'CLSD-1' } } }))).toEqual({ state: 'none' });
  });

  it('2. sample desk → compare → accept (double click) → the record on the moved request and its portal → the tools agree → remove leaves nothing', async () => {
    // Install: the first call queues the setup; the job runs it.
    await screen('getStartState', undefined, { accountId: LEAD });
    await deliver();

    // Get started: the sample desk, step by step, with one lost reply from Jira on the way.
    world.site.loseNext('request');
    let sample: SampleDeskState | null = null;
    for (let call = 0; call < 40 && !(sample?.done ?? false); call += 1) {
      sample = ok(await screen('seedSampleDesk', { runId: 'run-judge', space: { kind: 'create' } }, { accountId: LEAD }));
      await deliver(); // the space is made by a queued job
    }
    if (sample === null || !sample.done || sample.projectId === null || sample.projectKey === null) throw new Error('the sample desk was not finished');
    const projectId: string = sample.projectId;
    const projectKey: string = sample.projectKey;
    const made = world.site.issues.filter((issue) => issue.projectId === projectId);
    // The safe cut (Astra's final review, finding 1): a lost reply is never looked for by title, so the
    // request is made again; the unconfirmed copy has no sample label and never joins the desk.
    const labelled = made.filter((issue) => issue.labels.includes(SAMPLE_LABEL));
    expect(labelled).toHaveLength(FIXTURE.requests.length + 1);
    expect(made.filter((issue) => !issue.labels.includes(SAMPLE_LABEL))).toHaveLength(1);
    // The first-run checklist on Get started, from real state (design pass).
    const tour = async () => ok(await screen('getStartState', undefined, { accountId: LEAD })).tour;
    expect(await tour()).toMatchObject({ projectKey, compared: false, accepted: 'no', message: 'none' });

    // The desk page: Globex is promised Wednesday and finishes Tuesday.
    const space = { project: { id: projectId } };
    const desk = ok(await screen('getDesk', { projectId: projectId }, { accountId: LEAD, extension: space }));
    const globex = desk.requests.find((row) => row.title === 'Globex - Data sharing agreement');
    if (!globex) throw new Error('no Globex');
    expect(globex).toMatchObject({ earliestFinish: '2027-01-05', promisedDate: '2027-01-06', late: false });
    expect(desk.unplaced).toHaveLength(1);
    const rush = desk.unplaced[0];
    expect(rush.title).toMatch(/Acquisition NDA/);

    // Compare offers on the rush: at the top, Globex moves Tuesday → Thursday and misses Wednesday.
    const panel = { project: space.project, issue: { id: rush.requestId, key: rush.key } };
    const preview = ok(await screen('compareOffers', { requestId: rush.requestId }, { accountId: LEAD, extension: panel }));
    expect(await tour()).toMatchObject({ rushKey: rush.key, movedKey: null, compared: true, accepted: 'no' });
    // Get started names the rush by its title in Jira (final review, 5), not "the request marked RUSH".
    expect((await tour())?.rushTitle).toBe(rush.title);
    const top = preview.offers[0];
    const moved = top.impacts.find((impact) => impact.request === globex.requestId);
    expect(moved).toMatchObject({ finishBefore: '2027-01-05', finishAfter: '2027-01-07', newlyLate: true });

    // The agent's tools give the screens' dates.
    const listed = answer(await tool(actListDesk, { spaceKey: projectKey }));
    expect(listed.queue.map((line) => [line.key, line.earliestFinish])).toEqual(desk.requests.map((row) => [row.key, row.earliestFinish]));
    const compared = answer(await tool(actCompareOffers, { requestKey: rush.key, offers: 'top' }));
    expect(compared.offers[0].moved.find((move) => move.key === globex.key)).toMatchObject({ finishBefore: '2027-01-05', finishAfter: '2027-01-07', newlyLate: true });

    // Accept the top offer, pressed twice: one decision, and the second press is told the same.
    // (The two presses go one after the other here. Sent at once, vitest's module mocks can hand a
    // concurrent dynamic import the real module, which this harness can't stand in for. Two leads
    // accepting at the same moment is covered where it is decided: test/services/offers-service.)
    const accept = { previewId: preview.previewId, offerId: top.offerId, position: top.position, reason: 'Board meets Friday', reasonCategory: 'leadership-priority', retryId: 'retry-judge' };
    const first = await screen('acceptOffer', accept, { accountId: LEAD, extension: panel });
    const second = await screen('acceptOffer', accept, { accountId: LEAD, extension: panel });
    const decided = ok(first);
    expect(ok(second).decision.decisionId).toBe(decided.decision.decisionId);
    expect(world.db.dump('decisions')).toHaveLength(1);
    // The top moved Globex first (queue order), so step 5 links it.
    expect(await tour()).toMatchObject({ accepted: 'other', movedKey: globex.key, message: 'none' });

    // The mirror job writes the record onto every request it moved.
    await deliver();
    const globexIssue = world.site.issues.find((issue) => issue.id === globex.requestId);
    expect(globexIssue?.properties[DECISION_PROPERTY_KEY]).toMatchObject({ decisionId: decided.decision.decisionId, role: 'moved', reasonCategory: 'leadership-priority' });
    expect(globexIssue?.comments.filter((comment) => !comment.jsdPublic)).toHaveLength(1);

    // Globex's request panel shows the decision, written to Jira.
    const globexPanel = ok(
      await screen('getRequestPanel', { requestId: globex.requestId }, { accountId: LEAD, extension: { project: space.project, issue: { id: globex.requestId, key: globex.key } } }),
    );
    expect(globexPanel.request).toMatchObject({ earliestFinish: '2027-01-07', late: true });
    expect(globexPanel.decisions[0].mirror.find((entry) => entry.requestId === globex.requestId)).toMatchObject({ property: 'done', note: 'done' });

    // Globex's requester sees the new date and the kind of reason in the portal, nothing else.
    if (globexIssue) globexIssue.reporter = CUSTOMER;
    const promise = ok(await screen('getPortalPromise', { requestKey: globex.key }, { accountId: CUSTOMER, accountType: 'customer', extension: { request: { key: globex.key } } }));
    expect(promise).toMatchObject({ state: 'promised', promisedDate: '2027-01-06', expectedFinish: '2027-01-07', expected: 'late', moved: { reasonCategory: 'leadership-priority' } });
    expect(JSON.stringify(promise)).not.toMatch(/Acquisition|Board meets|Dana/);

    // Wave 2, B: the lead tells Globex's customer. The agent's draft is saved through the live tool;
    // the panel sends it once, as a public comment from the lead; a customer can reach none of it.
    const globexScreen = { accountId: LEAD, extension: { project: space.project, issue: { id: globex.requestId, key: globex.key } } };
    const about = { requestId: globex.requestId, decisionId: decided.decision.decisionId };
    const message = ok(await screen('getCustomerMessage', about, globexScreen));
    expect(message.facts).toMatchObject({ requestKey: globex.key, promisedDate: '2027-01-06', finishBefore: '2027-01-05', finishAfter: '2027-01-07', lateAfter: true });
    expect(JSON.stringify([message.template, message.rovoPrompt])).not.toMatch(/Acquisition|Board meets|DESK-119/);
    const drafted = answer(await tool(actSaveCustomerDraft, { requestKey: globex.key, decisionId: about.decisionId, message: message.template }));
    expect(drafted).toMatchObject({ saved: true, problems: [] });
    expect(ok(await screen('getCustomerMessage', about, globexScreen)).draft.source).toBe('rovo');
    const sent = ok(await screen('sendCustomerMessage', { ...about, text: message.template }, globexScreen));
    expect(ok(await screen('sendCustomerMessage', { ...about, text: message.template }, globexScreen)).send.state).toBe('sent');
    expect(sent.send).toMatchObject({ state: 'sent', sentByName: 'Dana Lead' });
    expect(await tour()).toMatchObject({ message: 'sent' });
    const told = globexIssue?.comments.filter((comment) => comment.jsdPublic) ?? [];
    expect(told).toHaveLength(1);
    expect(told[0].author).toBe(LEAD);
    expect(String(told[0].body)).toContain(message.template);
    expect(String(told[0].body)).toMatch(/\n\nReference: HQ-[0-9A-F]{8}$/);
    const asCustomer = { accountId: CUSTOMER, accountType: 'customer' as const, extension: { request: { key: globex.key } } };
    expect(await screen('getCustomerMessage', about, asCustomer)).toMatchObject({ ok: false, error: { code: 'NO_PERMISSION' } });
    expect(await screen('sendCustomerMessage', { ...about, text: 'x' }, asCustomer)).toMatchObject({ ok: false, error: { code: 'NO_PERMISSION' } });

    // After the accept, the tools and the desk still agree.
    const after = ok(await screen('getDesk', { projectId: projectId }, { accountId: LEAD, extension: space }));
    const listedAfter = answer(await tool(actListDesk, { spaceKey: projectKey }));
    expect(listedAfter.queue.map((line) => [line.key, line.earliestFinish])).toEqual(after.requests.map((row) => [row.key, row.earliestFinish]));

    // Remove sample data leaves nothing in Jira, and the space shows no desk.
    let removal: RemoveSampleData | null = null;
    for (let call = 0; call < 60 && !(removal?.done ?? false); call += 1) {
      removal = ok(await screen('removeSampleData', undefined, { accountId: LEAD }));
      await deliver();
    }
    expect(removal?.done).toBe(true);
    expect(world.site.issues.filter((issue) => issue.labels.includes(SAMPLE_LABEL))).toEqual([]);
    // The safe cut (Astra's final review, finding 1): the app never deletes a space. The sample space stays for a Jira admin.
    // Only the unconfirmed copy stays in it, and Remove says so.
    const sampleSpace = world.site.projects.find((project) => project.key !== 'CLSD')!;
    expect(world.site.issues.filter((left) => left.projectId === sampleSpace.id)).toHaveLength(1);
    expect(removal?.leftBehind).toEqual([expect.stringContaining("Jira didn't confirm"), expect.stringContaining(`${sampleSpace.key} still has 1 request`)]);
    expect(ok(await screen('getStartState', undefined, { accountId: LEAD })).sample).toBeNull();
  }, 120_000);

  it('3. wave 2: rush alert, the fairest place, a message to a moved customer, the promise record, Automation, pick a date, and Remove leaves nothing', async () => {
    // Only Date is faked, so the alert's 30-minute cooldown can be crossed; the queue's own timers stay real.
    vi.useFakeTimers({ toFake: ['Date'] });
    let now = Date.parse('2027-01-04T09:00:00.000Z');
    vi.setSystemTime(now);
    const later = (minutes: number) => vi.setSystemTime((now += minutes * 60_000));
    try {
      await screen('getStartState', undefined, { accountId: LEAD });
      await deliver();
      let sample: SampleDeskState | null = null;
      for (let call = 0; call < 40 && !(sample?.done ?? false); call += 1) {
        sample = ok(await screen('seedSampleDesk', { runId: 'run-wave2', space: { kind: 'create' } }, { accountId: LEAD }));
        await deliver();
      }
      if (sample === null || !sample.done || sample.projectId === null || sample.projectKey === null) throw new Error('the sample desk was not finished');
      const projectId: string = sample.projectId;
      const projectKey: string = sample.projectKey;
      const space = { project: { id: projectId } };
      const desk = ok(await screen('getDesk', { projectId }, { accountId: LEAD, extension: space }));
      const row = (title: string) => {
        const found = [...desk.requests, ...desk.unplaced].find((candidate) => candidate.title === title);
        if (!found) throw new Error(`no ${title}`);
        return found;
      };
      const globex = row('Globex - Data sharing agreement');
      const umbrella = row('Umbrella - DPA renewal');
      const stark = row('Stark - MSA redline');
      const oscorp = row('Oscorp - NDA');
      const rush = desk.unplaced[0];
      const issue = (id: string) => {
        const found = world.site.issues.find((candidate) => candidate.id === id);
        if (!found) throw new Error(`no issue ${id}`);
        return found;
      };
      // Stark has an issue security level, so a note anyone in the space reads must not name it.
      issue(stark.requestId).restricted = true;
      // Casey raised Oscorp's request, and picks a date for it in the portal later.
      issue(oscorp.requestId).reporter = CUSTOMER;

      // A. The rush's due date changes: the alert posts ONE internal note on it, with the fairest place.
      // The rush is wanted Tuesday 5: at the top Globex misses Wednesday, at the 3rd place only the rush
      // is late, by a day. Same sure misses; the 3rd place breaks nobody else's promise, so it is fairest.
      const rushIssue = issue(rush.requestId);
      // The fixture wants the rush on Wednesday 6 (L6's story date). This part first wants it a day sooner,
      // on Tuesday 5, set here, so the tie-break is seen; Wednesday 6 comes back below.
      const fixtureDue = rushIssue.duedate;
      rushIssue.duedate = '2027-01-05';
      const dueChanged = { eventType: 'avi:jira:updated:issue', issue: { id: rush.requestId, key: rush.key }, changelog: { items: [{ field: 'duedate', fieldId: 'duedate', from: fixtureDue, to: '2027-01-05' }] } };
      await onIssueEvent(dueChanged as never);
      await deliver();
      const notes = () => rushIssue.comments.filter((comment) => !comment.jsdPublic && comment.author === APP_ACCOUNT);
      expect(notes()).toHaveLength(1);
      const note = JSON.stringify(notes()[0].body);
      expect(note).toContain('Fairest place: 3rd. Nobody newly late. It would finish Wed 6 Jan.');
      expect(note).toContain(globex.key);
      expect(note).toContain('a restricted request');
      expect(note).not.toContain(stark.key);
      expect(note).not.toContain('Stark');
      expect(rushIssue.comments.filter((comment) => comment.jsdPublic)).toEqual([]);
      // The same event again (a retry, a duplicate): its note is already there, so nothing new.
      await onIssueEvent(dueChanged as never);
      await deliver();
      expect(notes()).toHaveLength(1);

      // B. With the rush wanted Tuesday 5, the Automation action and compare-offers agree: 3rd by the tie-break.
      const takenNow = () => automationCheckImpact({ requestKey: rush.key, context: {} } as never, { principal: { accountId: LEAD } } as never);
      expect(await takenNow()).toMatchObject({ newlyLate: 1, safePlace: 3, fairestPlace: 3, rushFinish: '2027-01-05' });
      const comparedTue = answer(await tool(actCompareOffers, { requestKey: rush.key }));
      const fairestTue = comparedTue.offers.find((offer) => offer.fairest !== undefined);
      expect(fairestTue).toMatchObject({ place: 3, fairest: { headline: 'Fairest place: 3rd. Nobody newly late.' } });
      expect(fairestTue?.fairest?.detail).toContain('The rush request itself would finish a working day after it was wanted.');
      expect(comparedTue.summary).toContain('Fairest place: 3rd. Nobody newly late.');
      expect(comparedTue.offers.find((offer) => offer.offer.includes('highest where nobody newly misses'))?.place).toBe(3);
      expect(comparedTue.offers[0].newlyLateKeys).toEqual([globex.key]);

      // Five minutes later the rush is wanted Wednesday 6 instead (L6's story date): a new input, but no
      // second note inside the 30 minutes; the job waits for the cooldown to end.
      later(5);
      rushIssue.duedate = '2027-01-06';
      await onIssueEvent({ ...dueChanged, changelog: { items: [{ field: 'duedate', fieldId: 'duedate', from: '2027-01-05', to: '2027-01-06' }] } } as never);
      await deliver();
      expect(notes()).toHaveLength(1);
      expect(world.queue.some((job) => job.body.kind === 'rush-alert')).toBe(true);
      // Past the cooldown the waiting job runs: one more note, with the latest state; then nothing waits.
      later(40);
      await deliver();
      expect(notes()).toHaveLength(2);
      expect(world.queue.some((job) => job.body.kind === 'rush-alert')).toBe(false);
      expect(JSON.stringify(notes()[1].body)).toContain('Fairest place: 3rd. Nobody newly late. It would finish Wed 6 Jan.');

      // With the rush wanted Wednesday 6, the 3rd place keeps every promise and wins outright.
      expect(await takenNow()).toMatchObject({ newlyLate: 1, safePlace: 3, fairestPlace: 3, rushFinish: '2027-01-05' });
      const comparedWed = answer(await tool(actCompareOffers, { requestKey: rush.key }));
      const fairestWed = comparedWed.offers.find((offer) => offer.fairest !== undefined);
      expect(fairestWed).toMatchObject({ place: 3, rushLate: false, fairest: { headline: 'Fairest place: 3rd. Nobody newly late.' } });
      expect(fairestWed?.fairest?.detail).toContain("Here every promise is kept, the rush request's own included.");

      // C. The lead compares on the real request panel and clicks the card marked Fairest. On the sample
      // that card is merged: "the highest place where nobody newly misses a promise" and "the fairest
      // place" are both 3rd, and the card submits the first of the two (Astra's second review, 5.2).
      const panel = { project: space.project, issue: { id: rush.requestId, key: rush.key } };
      const decided = await acceptOnPanel(rush.requestId, panel, { reason: 'Signing on Thursday', category: 'deal-deadline' });
      expect(decided.chosen).toMatchObject({ position: 2 });
      expect(decided.considered.find((offer) => offer.placement.kind === 'fairest')).toMatchObject({ position: 2 });
      expect(decided.impacts.filter((impact) => impact.newlyLate)).toEqual([]);
      // Get started counts this as accepting the fairest place: the card's result is the fairest place's result.
      // Its link to the moved request goes to Umbrella, the request the guide and the video follow (Astra's third review, 4.2, 9.1).
      expect(ok(await screen('getStartState', undefined, { accountId: LEAD })).tour).toMatchObject({ accepted: 'fairest', movedKey: umbrella.key });
      await deliver();
      const umbrellaMove = decided.impacts.find((impact) => impact.requestId === umbrella.requestId);
      expect(umbrellaMove).toMatchObject({ finishBefore: '2027-01-07', finishAfter: '2027-01-08', newlyLate: false });
      // Stark lands on its promise: a sure date equal to the promised one, which the record shows as
      // "Promised Wed 13 Jan, no working days to spare" (Astra's third review, 4.5).
      expect(decided.impacts.find((impact) => impact.requestId === stark.requestId)).toMatchObject({
        finishBefore: '2027-01-08',
        finishAfter: '2027-01-13',
        promisedDate: '2027-01-13',
        lateAfter: false,
        newlyLate: false,
        statusAfter: 'firm',
      });

      // D. Umbrella's customer is told: a draft naming another request is refused; the clean one goes once, publicly, as the lead.
      const umbrellaScreen = { accountId: LEAD, extension: { project: space.project, issue: { id: umbrella.requestId, key: umbrella.key } } };
      const about = { requestId: umbrella.requestId, decisionId: decided.decisionId };
      const message = ok(await screen('getCustomerMessage', about, umbrellaScreen));
      expect(message.facts).toMatchObject({ requestKey: umbrella.key, finishBefore: '2027-01-07', finishAfter: '2027-01-08' });
      const leaky = `${message.template} It moved because ${rush.key} for the CEO office went first, ahead of ${globex.key}.`;
      const refused = answer(await tool(actSaveCustomerDraft, { requestKey: umbrella.key, decisionId: about.decisionId, message: leaky }));
      expect(refused.problems.length).toBeGreaterThan(0);
      expect(await screen('sendCustomerMessage', { ...about, text: leaky }, umbrellaScreen)).toMatchObject({ ok: false, error: { code: 'INVALID_INPUT' } });
      const umbrellaIssue = issue(umbrella.requestId);
      expect(umbrellaIssue.comments.filter((comment) => comment.jsdPublic)).toEqual([]);
      const sent = ok(await screen('sendCustomerMessage', { ...about, text: message.template }, umbrellaScreen));
      ok(await screen('sendCustomerMessage', { ...about, text: message.template }, umbrellaScreen));
      expect(sent.send).toMatchObject({ state: 'sent', sentByName: 'Dana Lead' });
      const told = umbrellaIssue.comments.filter((comment) => comment.jsdPublic);
      expect(told).toHaveLength(1);
      expect(told[0].author).toBe(LEAD);
      expect(String(told[0].body)).not.toMatch(new RegExp(`${rush.key}|${globex.key}|Acquisition|Signing on Thursday`));

      // E. The promise record: the tool, list-desk and the dashboard agree.
      const board = ok(await screen('getDashboard', { deskId: desk.desk.deskId }, { accountId: LEAD, extension: space }));
      const stats = answer(await tool(actPromiseStats, { spaceKey: projectKey }));
      expect(board.isSample).toBe(true);
      expect(stats.sampleHistory).toBe(true);
      if (board.record.state !== 'ready') throw new Error('the sample desk should have a record');
      expect(stats.record).toEqual({ state: 'ready', percentKept: board.record.percent, kept: board.record.kept, missed: board.record.missed, since: board.record.since });
      expect(stats.trend.map((week) => [week.weekOf, week.percentKept])).toEqual(board.trend.map((week) => [week.weekOf, week.percent]));
      expect(stats.atRisk.map((risk) => risk.key)).toEqual(board.atRisk.map((risk) => risk.key));
      const listed = answer(await tool(actListDesk, { spaceKey: projectKey }));
      expect(listed.queue.filter((line) => line.late === true).map((line) => line.key).sort()).toEqual(
        board.atRisk.filter((risk) => risk.reason === 'late').map((risk) => risk.key).sort(),
      );

      // F. The portal: Casey gets dates for Oscorp, picks one, the lead confirms; another customer sees nothing.
      const asCasey = { accountId: CUSTOMER, accountType: 'customer', extension: { request: { key: oscorp.key } } };
      const offered = ok(await screen('getSlotOffers', { requestKey: oscorp.key }, asCasey));
      if (offered.state !== 'offers') throw new Error(`no dates offered: ${JSON.stringify(offered)}`);
      expect(offered.offers.length).toBeGreaterThan(0);
      const picked = ok(await screen('pickSlot', { requestKey: oscorp.key, token: offered.offers[0].token }, asCasey));
      expect(picked).toEqual({ state: 'pending', date: offered.offers[0].date });
      const oscorpPanel = { accountId: LEAD, extension: { project: space.project, issue: { id: oscorp.requestId, key: oscorp.key } } };
      const pending = ok(await screen('getSlotPick', { requestId: oscorp.requestId }, oscorpPanel));
      if (pending.state !== 'pending') throw new Error('no pending pick');
      const confirmed = ok(await screen('decideSlotPick', { requestId: oscorp.requestId, decision: 'confirm', expectedRevision: pending.deskRevision, pickId: pending.pickId }, oscorpPanel));
      expect(confirmed).toMatchObject({ state: 'confirmed', date: offered.offers[0].date });
      const asRobin = { accountId: OTHER_CUSTOMER, accountType: 'customer', extension: { request: { key: oscorp.key } } };
      expect(await screen('getSlotOffers', { requestKey: oscorp.key }, asRobin)).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });

      // G. Remove sample data leaves nothing: Jira, the desk, and what wave 2 kept about the sample's requests.
      let removal: RemoveSampleData | null = null;
      for (let call = 0; call < 60 && !(removal?.done ?? false); call += 1) {
        removal = ok(await screen('removeSampleData', undefined, { accountId: LEAD }));
        await deliver();
      }
      expect(removal?.done).toBe(true);
      expect(world.site.issues.filter((candidate) => candidate.labels.includes(SAMPLE_LABEL))).toEqual([]);
      // The safe cut (Astra's final review, finding 1): the app never deletes a space. The sample space stays for a Jira admin,
      // and Remove never calls it empty: it says what it checked and that the admin must check (Astra's third review, 3.7).
      const sampleSpace = world.site.projects.find((project) => project.key !== 'CLSD')!;
      expect(world.site.issues.filter((left) => left.projectId === sampleSpace.id)).toEqual([]);
      expect(removal?.leftBehind).toEqual([expect.stringContaining(`found no other requests it can see in ${sampleSpace.key}`)]);
      expect(removal?.leftBehind?.join(' ')).not.toMatch(/empty/i);
      expect(removal?.leftBehind?.join(' ')).toContain(`Before deleting ${sampleSpace.key}, a Jira admin must check it themselves`);
      expect(ok(await screen('getStartState', undefined, { accountId: LEAD })).sample).toBeNull();
      const sampleIssues = new Set([...desk.requests, ...desk.unplaced].map((candidate) => candidate.requestId));
      for (const table of ['promise_ledger', 'customer_messages', 'slot_offers', 'slot_picks', 'automation_results'] as const) {
        const left = (world.db.dump(table) as Array<{ issue_id?: string; desk_id?: string }>).filter(
          (kept) => (kept.issue_id !== undefined && sampleIssues.has(kept.issue_id)) || kept.desk_id === desk.desk.deskId,
        );
        expect(left, table).toEqual([]);
      }
    } finally {
      vi.useRealTimers();
    }
  }, 120_000);
});
