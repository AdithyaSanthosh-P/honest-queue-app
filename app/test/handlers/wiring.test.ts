/**
 * T-501: every resolver name has a handler, and every call is checked the same way
 * (caller from the context, payload shape, access, service envelope). Triggers run the
 * migrations and never throw.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const defined = vi.hoisted(() => new Map<string, (request: unknown) => unknown>());
vi.mock('@forge/resolver', () => ({
  default: class {
    define(name: string, cb: (request: unknown) => unknown) {
      defined.set(name, cb);
      return this;
    }
    getDefinitions() {
      return async () => undefined;
    }
  },
}));

import { err, ok, RESOLVER_NAMES, type AccessCheck, type Wiring } from '../../shared';
import { buildResolver, callerFrom, dispatch, LIVE, PORTAL_RESOLVERS } from '../../src/handlers/resolvers';
import { daily, installed, issueEvent, type TriggerWiring } from '../../src/handlers/triggers';
import { MIGRATIONS } from '../../src/store/schema';
import { DESK_RESOLVERS } from '../../src/services/desk/service';
import { OFFERS_RESOLVERS } from '../../src/services/offers/service';
import { DECISIONS_RESOLVERS } from '../../src/services/decisions/service';

const lead = { accountId: 'acc-1', accountType: 'licensed', extension: { type: 'jira:issuePanel' } };

describe('resolvers (T-501)', () => {
  beforeEach(() => {
    defined.clear();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('defines a handler for every resolver name in shared/, and nothing else', () => {
    buildResolver(LIVE);
    expect([...defined.keys()].sort()).toEqual([...RESOLVER_NAMES].sort());
  });

  it('the live wiring has the access check, every desk, offers and decisions resolver (T-203 to T-206)', () => {
    expect(LIVE.access).toBeTypeOf('function');
    for (const name of [...DESK_RESOLVERS, ...OFFERS_RESOLVERS, ...DECISIONS_RESOLVERS]) expect(LIVE.services[name], name).toBeTypeOf('function');
  });

  it('an "anyone" resolver never asks the access service', async () => {
    const access = vi.fn<AccessCheck>(async () => err('NO_PERMISSION'));
    const reply = await dispatch('ping', { context: lead }, { services: LIVE.services, access });
    expect(reply.ok).toBe(true);
    expect(access).not.toHaveBeenCalled();
  });

  it("the portal panel's resolver registers only ping, getPortalPromise and the two slot calls (review B2; wave 2, E)", () => {
    buildResolver(LIVE, PORTAL_RESOLVERS);
    expect([...defined.keys()].sort()).toEqual(['getPortalPromise', 'getSlotOffers', 'pickSlot', 'ping']);
  });

  it('refuses a portal customer every resolver but ping, getPortalPromise and the two slot calls (wave 2, E), even if access says yes', async () => {
    const customer = { accountId: 'cust-1', accountType: 'customer' };
    const allowAll = async () => ok(undefined);
    const service = vi.fn(async () => ok('reached' as never));
    const services = Object.fromEntries(RESOLVER_NAMES.map((name) => [name, service]));
    for (const name of RESOLVER_NAMES) {
      const reply = await dispatch(name, { payload: {}, context: customer }, { services, access: allowAll });
      const open = name === 'ping' || name === 'getPortalPromise' || name === 'getSlotOffers' || name === 'pickSlot';
      expect(reply.ok, name).toBe(open);
    }
    expect(service).toHaveBeenCalledTimes(4);
  });

  it('every resolver has a live service (T-203 to T-208)', () => {
    expect(RESOLVER_NAMES.filter((name) => !LIVE.services[name])).toEqual([]);
  });

  it('the live handler answers ping for a signed-in user', async () => {
    buildResolver(LIVE);
    const reply = await defined.get('ping')!({ payload: undefined, context: lead });
    expect(reply).toEqual(ok({ message: 'Honest Queue is installed.' }));
  });

  it('refuses a call with no signed-in account, or an anonymous one', async () => {
    for (const context of [undefined, {}, { accountId: '' }, { accountId: 'x', accountType: 'anonymous' }]) {
      const reply = await dispatch('ping', { context }, LIVE);
      expect(reply.ok).toBe(false);
      if (!reply.ok) expect(reply.error.code).toBe('NO_PERMISSION');
    }
  });

  it('fails closed without the access service: only "anyone" resolvers get through', async () => {
    const service = vi.fn(async () => ok({ revision: 1, createdIds: [] }));
    const wiring: Wiring = { services: { editDesk: service } };
    const reply = await dispatch('editDesk', { payload: { deskId: 'd', edits: [] }, context: lead }, wiring);
    expect(reply).toMatchObject({ ok: false, error: { code: 'NO_PERMISSION' } });
    expect(service).not.toHaveBeenCalled();
  });

  it('passes the access rule, the payload and the caller from the context, never from the payload', async () => {
    const access = vi.fn<AccessCheck>(async () => ok(undefined));
    const service = vi.fn(async () => ok({ revision: 2, createdIds: [] }));
    const payload = { deskId: 'd', edits: [], accountId: 'spoofed' };
    const reply = await dispatch('editDesk', { payload, context: lead }, { services: { editDesk: service }, access });
    expect(reply).toEqual(ok({ revision: 2, createdIds: [] }));
    expect(access).toHaveBeenCalledWith('lead', 'editDesk', payload, expect.objectContaining({ accountId: 'acc-1' }));
    expect(service).toHaveBeenCalledWith(payload, { accountId: 'acc-1', accountType: 'licensed', extension: lead.extension });
  });

  it("sends back the access service's refusal and does not call the service", async () => {
    const service = vi.fn();
    const reply = await dispatch(
      'getPortalPromise',
      { payload: { requestKey: 'DESK-1' }, context: { accountId: 'c', accountType: 'customer' } },
      { services: { getPortalPromise: service }, access: async () => err('NOT_VISIBLE') },
    );
    expect(reply).toMatchObject({ ok: false, error: { code: 'NOT_VISIBLE' } });
    expect(service).not.toHaveBeenCalled();
  });

  it('answers INVALID_INPUT for a payload that is not an object', async () => {
    for (const payload of ['text', 3, [1, 2], null]) {
      const reply = await dispatch('ping', { payload, context: lead }, LIVE);
      // null is treated as "no payload", like undefined.
      expect(reply.ok).toBe(payload === null);
    }
  });

  it('says "not built yet" for a name with no service, never stand-in data', async () => {
    const reply = await dispatch('getDesk', { payload: { projectId: '1' }, context: lead }, {
      services: {},
      access: async () => ok(undefined),
    });
    expect(reply).toMatchObject({ ok: false, error: { code: 'FAILED', message: expect.stringContaining("isn't built yet") } });
  });

  it('turns a throw or a reply that is not the envelope into FAILED, and keeps the payload out of the logs', async () => {
    const access = async () => ok(undefined);
    const secret = 'confidential request text';
    const thrown = await dispatch('getDesk', { payload: { projectId: secret }, context: lead }, {
      services: { getDesk: async () => { throw new Error(secret); } },
      access,
    });
    expect(thrown).toMatchObject({ ok: false, error: { code: 'FAILED' } });
    const shapeless = await dispatch('getDesk', { payload: { projectId: '1' }, context: lead }, {
      services: { getDesk: (async () => ({ desk: 'raw' })) as never },
      access,
    });
    expect(shapeless).toMatchObject({ ok: false, error: { code: 'FAILED' } });
    const logged = JSON.stringify((console.error as unknown as { mock: { calls: unknown[] } }).mock.calls);
    expect(logged).not.toContain(secret);
  });

  it('reads the account type, keeping unknown values as "unknown"', () => {
    expect(callerFrom({ accountId: 'a', accountType: 'customer' })?.accountType).toBe('customer');
    expect(callerFrom({ accountId: 'a', accountType: 'robot' })?.accountType).toBe('unknown');
    expect(callerFrom({ accountId: 'a' })?.extension).toBeNull();
  });
});

const freeLock = () => ({ take: async () => true, release: async () => undefined, held: async () => false });
const heldLock = () => ({ take: async () => false, release: async () => undefined, held: async () => true });

function fakeRunner(options: { failRun?: boolean } = {}) {
  const ran = new Set<string>();
  const queued: string[] = [];
  return {
    ran,
    enqueue(name: string) {
      queued.push(name);
      return this;
    },
    async run() {
      if (options.failRun) throw new Error('database unreachable');
      const fresh = queued.filter((name) => !ran.has(name));
      fresh.forEach((name) => ran.add(name));
      queued.length = 0;
      return fresh;
    },
    async list() {
      return [...ran].map((name) => ({ name }));
    },
  };
}

describe('triggers (T-501)', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  it('install runs every migration', async () => {
    const runner = fakeRunner();
    await installed({ migrations: async () => ({ runner, lock: freeLock() }) });
    expect([...runner.ran]).toEqual(MIGRATIONS.map((m) => m.name));
  });

  it('a failed migration run is logged, not thrown, and daily skips its work', async () => {
    const work = vi.fn(async () => undefined);
    const wiring: TriggerWiring = { migrations: async () => ({ runner: fakeRunner({ failRun: true }), lock: freeLock() }), daily: work };
    await expect(installed(wiring)).resolves.toBeUndefined();
    await expect(daily(wiring)).resolves.toBeUndefined();
    expect(work).not.toHaveBeenCalled();
  });

  it('when another run holds the lock, install runs nothing and daily skips its work', async () => {
    const runner = fakeRunner();
    const work = vi.fn(async () => undefined);
    await installed({ migrations: async () => ({ runner, lock: heldLock() }) });
    await daily({ migrations: async () => ({ runner, lock: heldLock() }), daily: work });
    expect(runner.ran.size).toBe(0);
    expect(work).not.toHaveBeenCalled();
  });

  it('daily catches up missing migrations, then does the daily work', async () => {
    const runner = fakeRunner();
    const work = vi.fn(async () => undefined);
    await daily({ migrations: async () => ({ runner, lock: freeLock() }), daily: work });
    expect(runner.ran.size).toBe(MIGRATIONS.length);
    expect(work).toHaveBeenCalledOnce();
  });

  it('an issue event hands over the whole event (with its changelog) and never throws', async () => {
    const changed = vi.fn(async () => { throw new Error('boom'); });
    const wiring: TriggerWiring = { migrations: async () => ({ runner: fakeRunner(), lock: freeLock() }), issueChanged: changed };
    const event = { eventType: 'avi:jira:updated:issue', issue: { id: '10101' }, changelog: { items: [{ field: 'duedate' }] } };
    await expect(issueEvent(wiring, event)).resolves.toBeUndefined();
    expect(changed).toHaveBeenCalledWith(event);
    await issueEvent(wiring, {} as never);
    expect(changed).toHaveBeenCalledOnce();
  });

  it('an issue event also goes to the promise ledger (wave 2, D); either failing never stops the other', async () => {
    const alert = vi.fn(async () => { throw new Error('alert down'); });
    const ledger = vi.fn(async () => undefined);
    const event = { eventType: 'avi:jira:updated:issue', issue: { id: '10101' }, changelog: { items: [{ field: 'resolution', to: '10000' }] } };
    await issueEvent({ migrations: async () => ({ runner: fakeRunner(), lock: freeLock() }), issueChanged: alert, promiseLedger: ledger }, event);
    expect(ledger).toHaveBeenCalledWith(event);
    const failingLedger = vi.fn(async () => { throw new Error('ledger down'); });
    const workingAlert = vi.fn(async () => undefined);
    await expect(issueEvent({ migrations: async () => ({ runner: fakeRunner(), lock: freeLock() }), issueChanged: workingAlert, promiseLedger: failingLedger }, event)).resolves.toBeUndefined();
    expect(workingAlert).toHaveBeenCalledWith(event);
  });
});

describe('timing log (T-802)', () => {
  it('logs each call once with its name, time and answer code, and never the payload', async () => {
    const logged = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await dispatch('ping', { payload: { secret: 'confidential text' }, context: lead }, LIVE);
    const lines = logged.mock.calls.map((call) => call.join(' ')).filter((line) => line.startsWith('[resolver]'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[resolver\] ping \d+ ms ok$/);
    expect(JSON.stringify(logged.mock.calls)).not.toContain('confidential text');
    logged.mockRestore();
  });
});
