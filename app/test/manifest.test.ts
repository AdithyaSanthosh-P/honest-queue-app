/**
 * The manifest against the contracts. Rovo and MCP see what `manifest.yml`
 * declares; code is typed against `shared/actions.ts`. This keeps the two
 * identical, and catches a manifest that names a handler, file or resource
 * that isn't there. The scope and module lists are pinned so that a change to
 * either is a deliberate edit here too (they freeze in T-010: every site's
 * admin must approve a new scope).
 */
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { DECISION_PROPERTY_KEY, type DecisionProperty } from '../shared';
import { ACTIONS, ACTION_KEYS, MCP_TOOL_KEYS, ROVO_AGENT_KEY, ROVO_AGENT_NAME, ROVO_MCP_KEY, ROVO_SKILL_KEY } from '../shared';
import { AUTOMATION_ACTION_KEYS, AUTOMATION_PROVIDER_KEY, CHECK_IMPACT_ACTION_KEY, CHECK_IMPACT_CONFIG_RESOURCE, CHECK_IMPACT_FUNCTION_KEY } from '../shared/automation';
import * as handlers from '../src/index';
import { MIRROR_QUEUE } from '../src/handlers/consumer';
import { PORTAL_RESOLVERS } from '../src/handlers/resolvers';

const appDir = fileURLToPath(new URL('..', import.meta.url));
const path = (relative: string) => `${appDir}/${relative}`;

interface Module {
  key: string;
  [field: string]: unknown;
}
interface Manifest {
  modules: Record<string, Module[]>;
  resources: { key: string; path: string }[];
  permissions: { scopes: string[]; external?: unknown };
  app: { id: string; runtime: { name: string }; rovo: { tag: string; description: string; keywords: string[] } };
}

const manifest = parse(readFileSync(path('manifest.yml'), 'utf8')) as Manifest;
const { modules } = manifest;
const oneLine = (text: unknown) => String(text).replace(/\s+/g, ' ').trim();

describe('manifest.yml', () => {
  it('declares exactly the planned module types and scopes', () => {
    expect(Object.keys(modules).sort()).toEqual(
      [
        'action',
        'automation:actionProvider',
        'consumer',
        'function',
        'jira:adminPage',
        'jira:dashboardGadget',
        'jira:entityProperty',
        'jira:issuePanel',
        'jiraServiceManagement:portalRequestDetailPanel',
        'jiraServiceManagement:queuePage',
        'rovo:agent',
        'rovo:mcp',
        'rovo:skill',
        'scheduledTrigger',
        'sql',
        'trigger',
      ].sort(),
    );
    expect(manifest.permissions.scopes).toEqual([
      'read:jira-work',
      'write:jira-work',
      'read:jira-user',
      'read:servicedesk-request',
      'write:servicedesk-request',
      'manage:jira-configuration',
      'storage:app',
    ]);
    // No outside network access at all: the app must stay "Runs on Atlassian".
    expect(manifest.permissions.external).toBeUndefined();
    expect(manifest.app.runtime.name).toBe('nodejs24.x');
  });

  it('gives every module a key that is unique across the whole manifest', () => {
    const keys = Object.values(modules).flatMap((list) => list.map((module) => module.key));
    expect(new Set(keys).size).toBe(keys.length);
    for (const key of keys) expect(key).toMatch(/^[a-zA-Z0-9_-]+$/);
  });

  it('declares each tool exactly as shared/actions.ts defines it', () => {
    // The Rovo tools, then the Automation action (which Rovo never lists).
    expect(modules.action.map((action) => action.key)).toEqual([...ACTION_KEYS, ...AUTOMATION_ACTION_KEYS]);
    for (const declared of modules.action.filter((action) => action.key in ACTIONS)) {
      const contract = ACTIONS[declared.key as keyof typeof ACTIONS];
      expect(declared.name).toBe(contract.name);
      expect(declared.actionVerb).toBe(contract.verb);
      expect(oneLine(declared.description)).toBe(contract.description);
      const inputs = declared.inputs as Record<string, { title: string; type: string; required: boolean; description: string }>;
      expect(Object.keys(inputs)).toEqual(Object.keys(contract.inputs));
      for (const [name, input] of Object.entries(inputs)) {
        const expected = (contract.inputs as Record<string, { title: string; type: string; required: boolean; description: string }>)[name];
        expect({ ...input, description: oneLine(input.description) }).toEqual(expected);
      }
    }
  });

  it('declares the Automation action as the Forge reference describes it, for Automation only (wave 2, J)', () => {
    // Keys and fields from developer.atlassian.com/platform/forge/manifest-reference/modules/automation-action.
    expect(modules['automation:actionProvider']).toEqual([{ key: AUTOMATION_PROVIDER_KEY, actions: [CHECK_IMPACT_ACTION_KEY] }]);
    const action = modules.action.find((module) => module.key === CHECK_IMPACT_ACTION_KEY)!;
    expect(action).toMatchObject({
      name: 'Honest Queue: check promise impact',
      function: CHECK_IMPACT_FUNCTION_KEY,
      actionVerb: 'GET',
      config: { resource: CHECK_IMPACT_CONFIG_RESOURCE, render: 'native' },
      outputContext: { entityName: 'impact', outputType: 'OBJECT', outputDomain: 'honest-queue' },
    });
    expect(String(action.description).length).toBeGreaterThan(0);
    expect(action.inputs).toEqual({ requestKey: { title: 'Request', type: 'string', required: true, description: expect.any(String) } });
    const outputs = action.outputs as Record<string, { type: string; nullable: boolean }>;
    expect(Object.fromEntries(Object.entries(outputs).map(([name, output]) => [name, [output.type, output.nullable]]))).toEqual({
      newlyLate: ['integer', false],
      safePlace: ['integer', true],
      fairestPlace: ['integer', true],
      rushFinish: ['string', true],
      summary: ['string', false],
    });
    const context = action.outputContext as { entityName: string; outputDomain: string };
    expect(context.entityName).toMatch(/^[a-zA-Z0-9]{1,12}$/);
    expect(context.outputDomain).toMatch(/^[a-z-]{1,12}$/);
    expect(manifest.resources.map((resource) => resource.key)).toContain(CHECK_IMPACT_CONFIG_RESOURCE);
    expect(modules.function.find((fn) => fn.key === CHECK_IMPACT_FUNCTION_KEY)?.handler).toBe('index.automationCheckImpact');
    // Never a Rovo tool: not the agent's, not MCP's.
    expect(modules['rovo:agent'][0].actions).not.toContain(CHECK_IMPACT_ACTION_KEY);
    expect(modules['rovo:mcp'][0].tools).not.toContain(CHECK_IMPACT_ACTION_KEY);
  });

  it('gives the agent every tool, and MCP and the skill only the read-only ones', () => {
    const [agent] = modules['rovo:agent'];
    const [mcp] = modules['rovo:mcp'];
    const [skill] = modules['rovo:skill'];
    expect(modules['rovo:mcp']).toHaveLength(1);
    expect(agent).toMatchObject({ key: ROVO_AGENT_KEY, name: ROVO_AGENT_NAME, actions: ACTION_KEYS, skills: [ROVO_SKILL_KEY] });
    expect(String(agent.name).length).toBeLessThanOrEqual(30);
    expect(mcp).toMatchObject({ key: ROVO_MCP_KEY, tools: MCP_TOOL_KEYS });
    expect(String(mcp.name).length).toBeLessThanOrEqual(30);
    expect(skill.key).toBe(ROVO_SKILL_KEY);
    expect((skill.dependencies as { tools: string[] }).tools).toEqual(MCP_TOOL_KEYS);

    const dir = (skill.source as { dir: string }).dir;
    const skillFile = readFileSync(path(`${dir}/SKILL.md`), 'utf8');
    const frontmatter = parse(skillFile.split('---')[1]) as { name: string; description: string; 'allowed-tools': string };
    // The skill's name must match its directory, and it may use every tool it depends on.
    expect(frontmatter.name).toBe(dir.split('/').pop());
    expect(frontmatter.name.length).toBeLessThanOrEqual(55);
    expect(frontmatter.description.length).toBeGreaterThanOrEqual(50);
    expect(frontmatter.description.length).toBeLessThanOrEqual(1024);
    expect(frontmatter['allowed-tools'].split(' ')).toEqual(MCP_TOOL_KEYS);
  });

  it('keeps app.rovo inside the platform limits', () => {
    const { tag, description, keywords } = manifest.app.rovo;
    expect(tag.length).toBeLessThanOrEqual(8);
    expect(description.length).toBeLessThanOrEqual(100);
    expect(keywords.join('').length).toBeLessThanOrEqual(50);
  });

  it('points every function at a handler that src/index.ts exports', () => {
    const exported = handlers as Record<string, unknown>;
    for (const fn of modules.function) {
      const [file, name] = String(fn.handler).split('.');
      expect(file, fn.key).toBe('index');
      expect(exported[name], `${fn.key} -> ${fn.handler}`).toBeDefined();
    }
    const functionKeys = modules.function.map((fn) => fn.key);
    const referenced = [
      ...modules.action.map((action) => action.function),
      ...modules.trigger.map((trigger) => trigger.function),
      ...modules.scheduledTrigger.map((trigger) => trigger.function),
      ...modules.consumer.map((consumer) => consumer.function),
      ...Object.values(modules).flatMap((list) => list.map((module) => (module.resolver as { function?: string } | undefined)?.function)),
    ].filter((key): key is string => typeof key === 'string');
    for (const key of referenced) expect(functionKeys).toContain(key);
    // Nothing declared and left unused.
    expect([...new Set(referenced)].sort()).toEqual([...functionKeys].sort());
    expect(modules.consumer[0].queue).toBe(MIRROR_QUEUE);
  });

  it('pins what each trigger listens for, how often the daily run runs, and the queue (freeze review)', () => {
    // A change to any of these changes when the app runs without a user: it must be a deliberate edit here.
    expect(modules.trigger.map((trigger) => ({ key: trigger.key, function: trigger.function, events: trigger.events, filter: trigger.filter ?? null }))).toEqual([
      { key: 'hq-installed', function: 'on-installed', events: ['avi:forge:installed:app'], filter: null },
      {
        key: 'hq-issues',
        function: 'on-issue-event',
        events: ['avi:jira:created:issue', 'avi:jira:updated:issue', 'avi:jira:deleted:issue'],
        // The app's own writes (mirror, sample desk) must not wake it again.
        filter: { ignoreSelf: true },
      },
    ]);
    expect(modules.scheduledTrigger.map((trigger) => ({ key: trigger.key, function: trigger.function, interval: trigger.interval }))).toEqual([
      { key: 'hq-daily', function: 'on-daily', interval: 'day' },
    ]);
    expect(modules.consumer.map((consumer) => ({ key: consumer.key, queue: consumer.queue, function: consumer.function }))).toEqual([
      { key: 'hq-mirror-consumer', queue: MIRROR_QUEUE, function: 'mirror-consumer' },
    ]);
    // The consumer runs a mirror job or the 23 s sample space; Forge's default timeout is too short for either at worst.
    expect(modules.function.find((fn) => fn.key === 'mirror-consumer')?.timeoutSeconds).toBe(900);
    // Every other function keeps Forge's default timeout.
    expect(modules.function.filter((fn) => fn.key !== 'mirror-consumer' && fn.timeoutSeconds !== undefined).map((fn) => fn.key)).toEqual([]);
  });

  it('pins which function each tool and surface calls (freeze review)', () => {
    expect(Object.fromEntries(modules.action.map((action) => [action.key, action.function]))).toEqual({
      'compare-offers': 'act-compare-offers',
      'explain-date': 'act-explain-date',
      'get-decision': 'act-get-decision',
      'list-desk': 'act-list-desk',
      'promise-stats': 'act-promise-stats',
      'propose-steps': 'act-propose-steps',
      'save-customer-draft': 'act-save-customer-draft',
      [CHECK_IMPACT_ACTION_KEY]: CHECK_IMPACT_FUNCTION_KEY,
    });
    const bindings = Object.values(modules)
      .flat()
      .filter((module) => module.resolver !== undefined)
      .map((module) => [module.key, (module.resolver as { function: string }).function]);
    expect(Object.fromEntries(bindings)).toEqual({
      'hq-desk': 'resolver',
      'hq-request': 'resolver',
      'hq-admin': 'resolver',
      'hq-start': 'resolver',
      'hq-portal': 'portal-resolver',
      'hq-promise-gadget': 'resolver',
    });
  });

  it('declares the promise gadget as the jira:dashboardGadget reference describes it, on the main resolver (wave 2, D)', () => {
    // Keys from developer.atlassian.com/platform/forge/manifest-reference/modules/jira-dashboard-gadget.
    expect(modules['jira:dashboardGadget']).toEqual([
      {
        key: 'hq-promise-gadget',
        title: 'Honest Queue promise record',
        description: 'How a review desk keeps its promises, week by week, and what is at risk now.',
        thumbnail: expect.stringMatching(/^https:\/\/developer\.atlassian\.com\//),
        resource: 'gadget',
        render: 'native',
        resolver: { function: 'resolver' },
        edit: { resource: 'gadget-edit', render: 'native' },
      },
    ]);
    const resources = Object.fromEntries(manifest.resources.map((resource) => [resource.key, resource.path]));
    expect(resources.gadget).toBe('src/frontend/gadget/index.tsx');
    expect(resources['gadget-edit']).toBe('src/frontend/gadget/edit.tsx');
    for (const path of [resources.gadget, resources['gadget-edit']]) expect(existsSync(`${appDir}/${path}`)).toBe(true);
  });

  it('points every surface at a resource whose file exists', () => {
    const resourceKeys = manifest.resources.map((resource) => resource.key);
    for (const resource of manifest.resources) {
      expect(resource.key.length).toBeLessThanOrEqual(23);
      expect(existsSync(path(resource.path)), resource.path).toBe(true);
    }
    const surfaces = Object.values(modules)
      .flat()
      .filter((module) => typeof module.resource === 'string');
    expect(surfaces.map((module) => module.key).sort()).toEqual(['hq-admin', 'hq-desk', 'hq-portal', 'hq-promise-gadget', 'hq-request', 'hq-start']);
    for (const surface of surfaces) {
      expect(resourceKeys).toContain(surface.resource);
      // UI Kit everywhere (architecture ADR-003).
      expect(surface.render).toBe('native');
    }
    const [resource, file] = String(modules['jira:issuePanel'][0].icon).replace('resource:', '').split(';');
    expect(existsSync(path(`${manifest.resources.find((entry) => entry.key === resource)?.path}/${file}`))).toBe(true);
    // The portal panel is the only surface customers can open, and it has its own function
    // that registers only ping and getPortalPromise (review B2).
    const portal = modules['jiraServiceManagement:portalRequestDetailPanel'][0];
    expect(portal.unlicensedAccess).toEqual(['customer', 'unlicensed']);
    expect((portal.resolver as { function: string }).function).toBe('portal-resolver');
    expect(modules.function.find((fn) => fn.key === 'portal-resolver')?.handler).toBe('index.portalHandler');
    expect([...PORTAL_RESOLVERS].sort()).toEqual(['getPortalPromise', 'getSlotOffers', 'pickSlot', 'ping']);
    for (const surface of surfaces.filter((module) => module.key !== 'hq-portal')) {
      expect((surface.resolver as { function: string }).function, surface.key).toBe('resolver');
    }
  });

  it('indexes only fields the decision property really has (T-010)', () => {
    // Typed, so renaming a DecisionProperty field breaks the typecheck here.
    const fields: Record<string, 'string' | 'number'> = {
      decisionId: 'string',
      deskRevision: 'number',
      role: 'string',
    } satisfies Partial<Record<keyof DecisionProperty, 'string' | 'number'>>;
    const [index] = modules['jira:entityProperty'];
    expect(index.propertyKey).toBe(DECISION_PROPERTY_KEY);
    expect(index.entityType).toBe('issue');
    const values = index.values as { path: string; type: string; searchAlias: string }[];
    expect(Object.fromEntries(values.map((value) => [value.path, value.type]))).toEqual(fields);
    for (const value of values) expect(value.searchAlias).toMatch(/^hq[A-Z]\w+$/);
  });

  it('never ships the stand-in services', () => {
    for (const file of ['src/index.ts', 'src/handlers/resolvers.ts', 'src/handlers/actions.ts', 'src/handlers/triggers.ts', 'src/handlers/consumer.ts']) {
      expect(readFileSync(path(file), 'utf8'), file).not.toMatch(/shared\/fakes/);
    }
  });
});

describe('placeholders fail safely (review L1-17, L1-18)', () => {
  it('a tool called with nobody signed in answers an { error }, never throws (T-401)', async () => {
    const reply = await handlers.actListDesk({ spaceKey: 'DESK' }, {});
    expect(reply).toMatchObject({ error: { code: expect.stringMatching(/^(NO_PERMISSION|FAILED)$/), message: expect.any(String) } });
  });
});
