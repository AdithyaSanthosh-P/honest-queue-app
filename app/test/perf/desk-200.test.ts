/**
 * T-802, the local half: a 200-request desk through the real services on the in-memory store.
 * Compare must finish under 5 s and every reply must be under 1 MB of UTF-8. The numbers are
 * printed (`[T-802]` lines) and copied into docs/perf/T-802.md; the on-site half follows a deploy.
 * Verify: `npm test -- desk-200`.
 */
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import type { Caller, ResolverName, ResultOf } from '../../shared';
import type { ComparePreview } from '../../shared/offers';
import { jiraClient } from '../../src/jira/client';
import type { RightsSource } from '../../src/services/access';
import { decisionsService } from '../../src/services/decisions/service';
import { deskService } from '../../src/services/desk/service';
import { offersService } from '../../src/services/offers/service';
import { createFakeJira } from '../mocks/fake-jira';
import { createMemoryTables } from '../mocks/memory-tables';

const SPACE = '10000';
const LEAD: Caller = { accountId: 'lead-1', accountType: 'licensed', extension: { project: { id: SPACE } } };
/** 199 in the queue plus the rush request: 200, the most a desk plans (MAX_REQUESTS_PER_DESK). */
const REQUESTS = 199;
const MB = 1024 * 1024;

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8');

function setup() {
  const db = createMemoryTables();
  const jira = createFakeJira();
  const inJira: Array<{ id: string; key: string; summary: string; duedate: string | null }> = [];
  jira.on('GET', /servicedesk\?/, { status: 200, body: { values: [{ id: '1', projectId: SPACE, projectKey: 'DESK', projectName: 'Legal desk' }], isLastPage: true } });
  jira.on('POST', /search\/jql$/, () => ({
    status: 200,
    body: { issues: inJira.map((issue) => ({ id: issue.id, key: issue.key, fields: { summary: issue.summary, duedate: issue.duedate, project: { id: SPACE } } })), isLast: true },
  }));
  jira.on('GET', /\/rest\/api\/3\/myself$/, { status: 200, body: { accountId: LEAD.accountId, displayName: 'Dana Lead', timeZone: 'UTC' } });
  jira.on('GET', /user\/bulk/, { status: 200, body: { values: [] } });
  const rights: RightsSource = { inSpace: async () => ({ browse: true, agent: true, spaceAdmin: true }), isJiraAdmin: async () => false, canSeeRequest: async () => false };
  let clock = Date.parse('2027-01-04T09:00:00.000Z');
  let ids = 0;
  const deps = { tables: db, jira: jiraClient(jira, { sleep: async () => undefined }), now: () => new Date((clock += 1000)).toISOString(), newId: (prefix: string) => `${prefix}-${(ids += 1)}` };
  const services = { ...deskService({ ...deps, rights }), ...offersService(deps), ...decisionsService(deps) };
  const call = async <K extends ResolverName>(name: K, request: unknown): Promise<ResultOf<K>> => (services[name] as (request: unknown, caller: Caller) => Promise<ResultOf<K>>)(request, LEAD);
  return { db, inJira, call };
}

const unwrap = <T>(result: { ok: true; data: T } | { ok: false; error: { code: string; message: string } }): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.data;
};

async function timed<T>(label: string, work: () => Promise<T>, results: Array<[string, number, number]>): Promise<T> {
  const start = performance.now();
  const value = await work();
  const ms = performance.now() - start;
  results.push([label, ms, bytes(value)]);
  return value;
}

describe('T-802: a 200-request desk', () => {
  it('compares under 5 s, and every reply is under 1 MB', async () => {
    const t = setup();
    // Three teams, eight reviewers, two or three steps per request, four people away for a while.
    for (let index = 0; index < REQUESTS; index += 1) {
      const id = String(10_000 + index);
      t.inJira.push({ id, key: `DESK-${index + 1}`, summary: `Request ${index + 1}: ${'agreement review '.repeat(4)}`, duedate: index % 5 === 0 ? null : `2027-0${2 + (index % 7)}-1${index % 9}` });
    }
    t.inJira.push({ id: '99999', key: 'DESK-999', summary: 'RUSH: acquisition NDA', duedate: '2027-01-20' });
    const { deskId } = unwrap(await t.call('createDesk', { projectId: SPACE }));
    unwrap(await t.call('syncDesk', { deskId }));
    const made = unwrap(
      await t.call('editDesk', {
        deskId,
        edits: [
          { kind: 'add-team', name: 'Legal' },
          { kind: 'add-team', name: 'Privacy' },
          { kind: 'add-team', name: 'Security' },
        ],
      }),
    );
    const teams = made.createdIds as string[];
    const people = ['Ana', 'Ben', 'Chen', 'Dara', 'Eli', 'Fay', 'Gus', 'Hana'];
    const staffed = unwrap(
      await t.call('editDesk', { deskId, edits: people.map((name, index) => ({ kind: 'add-reviewer', team: teams[index % 3], displayName: name, accountId: null })) }),
    );
    const reviewers = staffed.createdIds as string[];
    unwrap(
      await t.call('editDesk', {
        deskId,
        edits: reviewers.slice(0, 4).map((reviewer, index) => ({ kind: 'add-absence', reviewer, from: `2027-01-${String(11 + index).padStart(2, '0')}`, to: `2027-01-${String(15 + index).padStart(2, '0')}`, note: null })),
      }),
    );
    const allIds = [...t.inJira.map((issue) => issue.id)];
    unwrap(
      await t.call('editDesk', {
        deskId,
        edits: allIds.map((id, index) => ({
          kind: 'set-steps',
          request: id,
          steps: [
            { team: teams[0], days: 1 + (index % 3), reviewer: null },
            { team: teams[1], days: 1, reviewer: null },
            ...(index % 2 === 0 ? [{ team: teams[2], days: 2, reviewer: null }] : []),
          ],
        })),
      }),
    );
    for (const id of allIds.filter((id) => id !== '99999')) unwrap(await t.call('placeAtBottom', { deskId, requestId: id }));

    const results: Array<[string, number, number]> = [];
    const desk = unwrap(await timed('getDesk', () => t.call('getDesk', { projectId: SPACE }), results));
    expect(desk.requests).toHaveLength(REQUESTS);
    unwrap(await timed('getDayGrid (28 days)', () => t.call('getDayGrid', { deskId, from: '2027-01-04', days: 28 }), results));
    unwrap(await timed('explainDate (the last request)', () => t.call('explainDate', { requestId: String(10_000 + REQUESTS - 1) }), results));
    const preview: ComparePreview = unwrap(await timed('compareOffers (3 offers)', () => t.call('compareOffers', { requestId: '99999' }), results));
    const six: ComparePreview = unwrap(
      await timed(
        'compareOffers (6 offers)',
        () =>
          t.call('compareOffers', {
            requestId: '99999',
            placements: [{ kind: 'top' }, { kind: 'no-new-missed-promises' }, { kind: 'position', index: 50 }, { kind: 'position', index: 100 }, { kind: 'bottom' }, { kind: 'defer' }],
          }),
        results,
      ),
    );
    expect(six.offers).toHaveLength(6);
    const accepted = unwrap(
      await timed(
        'acceptOffer (top)',
        () => t.call('acceptOffer', { previewId: preview.previewId, offerId: preview.offers[0].offerId, position: preview.offers[0].position, reason: 'Board meets Friday', reasonCategory: 'leadership-priority', retryId: 'perf-1' }),
        results,
      ),
    );
    unwrap(await timed('getDesk (after the accept)', () => t.call('getDesk', { projectId: SPACE }), results));
    unwrap(await timed('getDecision', () => t.call('getDecision', { decisionId: accepted.decision.decisionId }), results));
    const revision = t.db.dump('desk_revisions').find((row) => row.revision === accepted.deskRevision);
    results.push(['the accept insert (one SQL row)', 0, bytes(revision)]);

    for (const [label, ms, size] of results) console.log(`[T-802] ${label}: ${ms.toFixed(0)} ms, ${(size / 1024).toFixed(1)} KiB`);
    console.log(`[T-802] moved by the top offer: ${preview.offers[0].impacts.length} requests`);
    for (const [label, ms, size] of results) {
      expect(size, label).toBeLessThan(MB);
      if (label.startsWith('compareOffers')) expect(ms, label).toBeLessThan(5000);
    }
  }, 300_000);
});
