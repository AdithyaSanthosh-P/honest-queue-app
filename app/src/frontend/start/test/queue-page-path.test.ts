/**
 * Get started's "Open the queue" goes to the Honest Queue page itself. Found on the clean-site test
 * (21 Dec, production 2.3.0): the plain queues address lands on Jira's own "All open" list. The page
 * lives at /jira/servicedesk/projects/<key>/queues/apps/<app ID>/<environment ID>.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { APP_ID, queuePagePath, queuesPath } from '../checklist';

vi.mock('@forge/react', () => import('../../shared/test/forge-react-stub'));
vi.mock('@forge/bridge', () => ({ view: { getContext: () => Promise.resolve({}) }, invoke: () => Promise.reject(new Error('no bridge')) }));

describe('the queue page address', () => {
  it('is the app page inside the space when the environment is known', () => {
    expect(queuePagePath(queuesPath('HQSA'), '1ef658fa-376e-46ff-a03b-2fe59456e7ec')).toBe(
      '/jira/servicedesk/projects/HQSA/queues/apps/fd1487dd-d25e-4426-9c83-0f8f9d0b618a/1ef658fa-376e-46ff-a03b-2fe59456e7ec',
    );
  });

  it("falls back to the space's queues when the environment is unknown", () => {
    expect(queuePagePath(queuesPath('HQSA'), undefined)).toBe('/jira/servicedesk/projects/HQSA/queues');
    expect(queuePagePath(queuesPath('HQSA'), '')).toBe('/jira/servicedesk/projects/HQSA/queues');
  });

  it('leaves other targets alone', () => {
    expect(queuePagePath({ target: 'issue', issueKey: 'HQSA-19' }, 'env')).toEqual({ target: 'issue', issueKey: 'HQSA-19' });
    expect(queuePagePath('/jira/settings/apps', 'env')).toBe('/jira/settings/apps');
  });

  it("uses the app ID from the manifest", () => {
    const manifest = readFileSync(join(__dirname, '../../../../manifest.yml'), 'utf8');
    expect(manifest).toContain(`ari:cloud:ecosystem::app/${APP_ID}`);
  });
});
