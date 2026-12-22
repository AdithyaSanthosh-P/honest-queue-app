/**
 * Found on the demo site, 13 Dec: on a new install the queue page said "Couldn't check your access"
 * and the tools said "setting up" forever. The access check treated a missing table as a failure,
 * and the storage setup was started in the background after the reply, where Forge can freeze it.
 */
import { describe, expect, it, vi } from 'vitest';
import { RESOLVERS, type Caller } from '../../shared';
import { createAccessCheck, type DeskSource, type RightsSource } from '../../src/services/access';
import { withStore, type Readiness } from '../../src/store/migrations';

const noTable = Object.assign(new Error("Table 'app.desks' doesn't exist"), { code: 'ER_NO_SUCH_TABLE' });
const lead: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: '10000' } } };
const rights: RightsSource = {
  inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }),
  isJiraAdmin: async () => true,
  canSeeRequest: async () => false,
};
const throwing = (error: unknown): DeskSource => ({
  byId: async () => { throw error; },
  byProject: async () => { throw error; },
  ofRequest: async () => { throw error; },
  ofProposal: async () => { throw error; },
  ofPreview: async () => { throw error; },
  ofDecision: async () => { throw error; },
});

describe('storage setup on a new site', () => {
  it('withStore waits for the setup to be queued before it answers SETTING_UP', async () => {
    const order: string[] = [];
    const notReady = async (): Promise<Readiness> => ({ ready: false, pending: ['v001'], done: [] });
    const start = async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      order.push('queued');
    };
    const reply = await withStore(async () => 'work', start, notReady);
    order.push('answered');
    expect(reply).toMatchObject({ ok: false, error: { code: 'SETTING_UP' } });
    expect(order).toEqual(['queued', 'answered']);
  });

  it('a failure to queue the setup is logged, and the answer is still SETTING_UP', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const reply = await withStore(async () => 'work', async () => { throw new Error('queue down'); }, async () => ({ ready: false, pending: ['v001'], done: [] }));
    expect(reply).toMatchObject({ ok: false, error: { code: 'SETTING_UP' } });
    expect(JSON.stringify(logged.mock.calls)).toContain('queue down');
    logged.mockRestore();
  });

  it('the access check answers SETTING_UP and starts the setup when the desk table is missing', async () => {
    const onNoStore = vi.fn(async () => undefined);
    const check = createAccessCheck({ rights, desks: throwing(noTable), onNoStore });
    const reply = await check(RESOLVERS.getDesk, 'getDesk', { projectId: '10000' }, lead);
    expect(reply).toMatchObject({ ok: false, error: { code: 'SETTING_UP' } });
    expect(onNoStore).toHaveBeenCalledOnce();
  });

  it('any other storage failure still refuses, and the reason is logged without the payload', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const check = createAccessCheck({ rights, desks: throwing(new Error('connection reset')) });
    const reply = await check(RESOLVERS.getDesk, 'getDesk', { projectId: 'secret-project' }, lead);
    expect(reply).toMatchObject({ ok: false, error: { code: 'FAILED' } });
    const text = JSON.stringify(logged.mock.calls);
    expect(text).toContain('connection reset');
    expect(text).not.toContain('secret-project');
    logged.mockRestore();
  });
});
