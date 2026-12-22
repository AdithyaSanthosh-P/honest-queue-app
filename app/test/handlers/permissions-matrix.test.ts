/**
 * T-803: who may call what, across every resolver, through the real handler (`dispatch`) and the
 * real access rules (`createAccessCheck`), with Jira's answers faked per person. One table, written
 * out by hand from the rules in `src/services/access.ts` and the customer lock in the handler, so a
 * change to either shows here as a changed cell.
 *
 * The Rovo and MCP tools join this table when T-401 merges (it is held for coord's review).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@forge/resolver', () => ({ default: class { define() { return this; } getDefinitions() { return async () => undefined; } } }));

import { ok, RESOLVER_NAMES, RESOLVERS, type Access, type Caller, type ResolverName } from '../../shared';
import { dispatch } from '../../src/handlers/resolvers';
import { createAccessCheck, type DeskInfo, type DeskSource, type RightsSource, type SpaceRights } from '../../src/services/access';

const SPACE = '10000';
const DESK: DeskInfo = { deskId: 'desk-1', projectId: SPACE, leads: ['lead-1'] };

interface Person {
  context: { accountId: string; accountType: string; extension: unknown };
  rights: SpaceRights;
  jiraAdmin: boolean;
  /** Portal requests Jira shows this person. */
  sees: string[];
}

const staffScreen = { project: { id: SPACE }, issue: { id: '1001' } };
const portalScreen = { request: { key: 'DESK-1' } };
const none: SpaceRights = { browse: false, agent: false, spaceAdmin: false };

const PEOPLE = {
  /** Can browse the space but isn't one of its agents. */
  nonAgent: { context: { accountId: 'user-1', accountType: 'licensed', extension: staffScreen }, rights: { browse: true, agent: false, spaceAdmin: false }, jiraAdmin: false, sees: [] },
  /** An agent in the space, not a lead of its desk. */
  agent: { context: { accountId: 'agent-1', accountType: 'licensed', extension: staffScreen }, rights: { browse: true, agent: true, spaceAdmin: false }, jiraAdmin: false, sees: [] },
  /** A listed lead of the desk. */
  lead: { context: { accountId: 'lead-1', accountType: 'licensed', extension: staffScreen }, rights: { browse: true, agent: true, spaceAdmin: false }, jiraAdmin: false, sees: [] },
  /** A Jira admin who isn't an agent in this space. */
  jiraAdmin: { context: { accountId: 'admin-1', accountType: 'licensed', extension: staffScreen }, rights: { browse: true, agent: false, spaceAdmin: true }, jiraAdmin: true, sees: [] },
  /** The customer whose request DESK-1 is. */
  customer: { context: { accountId: 'cust-1', accountType: 'customer', extension: portalScreen }, rights: none, jiraAdmin: false, sees: ['DESK-1'] },
  /** Another customer, with a panel that claims to be on DESK-1. */
  otherCustomer: { context: { accountId: 'cust-2', accountType: 'customer', extension: portalScreen }, rights: none, jiraAdmin: false, sees: ['DESK-2'] },
} satisfies Record<string, Person>;

type Who = keyof typeof PEOPLE;
type Answer = 'ok' | 'NO_PERMISSION' | 'NOT_VISIBLE';

/** The expected answer for each class of resolver, per person. */
const EXPECTED: Record<Access, Record<Who, Answer>> = {
  anyone: { nonAgent: 'ok', agent: 'ok', lead: 'ok', jiraAdmin: 'ok', customer: 'ok', otherCustomer: 'ok' },
  admin: { nonAgent: 'NO_PERMISSION', agent: 'NO_PERMISSION', lead: 'NO_PERMISSION', jiraAdmin: 'ok', customer: 'NO_PERMISSION', otherCustomer: 'NO_PERMISSION' },
  viewer: { nonAgent: 'NOT_VISIBLE', agent: 'ok', lead: 'ok', jiraAdmin: 'NOT_VISIBLE', customer: 'NO_PERMISSION', otherCustomer: 'NO_PERMISSION' },
  lead: { nonAgent: 'NOT_VISIBLE', agent: 'NO_PERMISSION', lead: 'ok', jiraAdmin: 'NOT_VISIBLE', customer: 'NO_PERMISSION', otherCustomer: 'NO_PERMISSION' },
  requester: { nonAgent: 'NOT_VISIBLE', agent: 'NOT_VISIBLE', lead: 'NOT_VISIBLE', jiraAdmin: 'NOT_VISIBLE', customer: 'ok', otherCustomer: 'NOT_VISIBLE' },
};

/** Every ID a resolver might carry, all naming the one desk. */
const PAYLOAD = { deskId: 'desk-1', projectId: SPACE, requestId: '1001', proposalId: 'prop-1', previewId: 'prev-1', decisionId: 'dec-1', requestKey: 'DESK-1' };

function wiringFor(person: Person) {
  const rights: RightsSource = {
    inSpace: async () => person.rights,
    isJiraAdmin: async () => person.jiraAdmin,
    canSeeRequest: async (_caller: Caller, key: string) => person.sees.includes(key),
  };
  const desks: DeskSource = {
    byId: async (id) => (id === DESK.deskId ? DESK : null),
    byProject: async (id) => (id === SPACE ? DESK : null),
    ofRequest: async () => DESK,
    ofProposal: async () => DESK,
    ofPreview: async () => DESK,
    ofDecision: async () => DESK,
  };
  // Every service just says it was reached: the answer shows whether access let the call through.
  const services = Object.fromEntries(RESOLVER_NAMES.map((name) => [name, async () => ok('reached')]));
  return { services, access: createAccessCheck({ rights, desks }) };
}

const answerOf = (reply: { ok: boolean; error?: { code: string } }): string => (reply.ok ? 'ok' : reply.error!.code);

describe('permissions matrix (T-803)', () => {
  const rows: Array<[Who, ResolverName, Answer]> = [];
  // A portal customer reaches only ping and their own request's promise: every other 'anyone'
  // resolver (the gadget's desk list, wave 2 D) is refused to them (review B2).
  const expectedFor = (who: Who, name: ResolverName): Answer =>
    RESOLVERS[name] === 'anyone' && name !== 'ping' && (who === 'customer' || who === 'otherCustomer') ? 'NO_PERMISSION' : EXPECTED[RESOLVERS[name]][who];
  for (const who of Object.keys(PEOPLE) as Who[]) for (const name of RESOLVER_NAMES) rows.push([who, name, expectedFor(who, name)]);

  it.each(rows)('%s calling %s gets %s', async (who, name, expected) => {
    const person = PEOPLE[who];
    const reply = await dispatch(name, { payload: name === 'ping' || name === 'getStartState' || name === 'removeSampleData' ? undefined : PAYLOAD, context: person.context }, wiringFor(person));
    expect(answerOf(reply)).toBe(expected);
  });

  it('covers every resolver and every class of access', () => {
    expect(new Set(RESOLVER_NAMES.map((name) => RESOLVERS[name]))).toEqual(new Set(Object.keys(EXPECTED)));
  });

  it('a lead of another desk in the same space is not a lead here', async () => {
    const person = { ...PEOPLE.agent, context: { ...PEOPLE.agent.context, accountId: 'lead-of-other-desk' } };
    const reply = await dispatch('acceptOffer', { payload: PAYLOAD, context: person.context }, wiringFor(person));
    expect(answerOf(reply)).toBe('NO_PERMISSION');
  });

  it('a screen in another space reaches nothing on this desk', async () => {
    const person = { ...PEOPLE.lead, context: { ...PEOPLE.lead.context, extension: { project: { id: '99999' } } } };
    const reply = await dispatch('getDesk', { payload: PAYLOAD, context: person.context }, wiringFor(person));
    expect(answerOf(reply)).toBe('NOT_VISIBLE');
  });
});
