/**
 * The first-run checklist on Get started (design pass): the five steps of the sample desk's story,
 * each ticked from real state (the server's `SampleTour`), with where to go for it. Every step can
 * be finished: the old "See the dashboard" step had nothing on the site to tick it, so it stayed
 * "Next" forever (final review, 5); the dashboard is mentioned in the queue step instead.
 * No Forge imports.
 */
import type { SampleTour } from '../../../shared';

export type StepState = 'done' | 'next' | 'todo';

/** Where a step's button goes: a path in this site, or a Jira issue by key. */
export type StepTarget = string | { target: 'issue'; issueKey: string };

export interface ChecklistStep {
  title: string;
  detail: string;
  state: StepState;
  link: { label: string; to: StepTarget } | null;
}

/** The space's queues; the queue page is under Apps, Honest Queue, from there. */
export const queuesPath = (projectKey: string) => `/jira/servicedesk/projects/${projectKey}/queues`;

/** This app's ID, as in manifest.yml (a test keeps them the same). */
export const APP_ID = 'fd1487dd-d25e-4426-9c83-0f8f9d0b618a';

/**
 * The Honest Queue page itself, inside the space's queues. The plain queues address lands on Jira's own
 * default list (clean-site test, 21 Dec), so once the environment is known the button goes to
 * /queues/apps/<app ID>/<environment ID>. Without it, the space's queues, as before.
 */
export function queuePagePath(target: StepTarget, environmentId: unknown): StepTarget {
  if (typeof target !== 'string' || !/^\/jira\/servicedesk\/projects\/[^/]+\/queues$/.test(target)) return target;
  return typeof environmentId === 'string' && environmentId !== '' ? `${target}/apps/${APP_ID}/${environmentId}` : target;
}

/**
 * The rush request by name: its real title once the server knows it. Before any sample exists, the
 * name the guide uses (the default legal desk's CEO office request); once a sample is built but its
 * title is unknown, a neutral name, since the IT desk's rush is not the CEO office request.
 */
export function rushName(tour: SampleTour | null): { inTitle: string; button: string } {
  const title = tour?.rushTitle?.trim();
  if (title) return { inTitle: `"${title}"`, button: `Open ${title}` };
  if (tour === null) return { inTitle: 'the CEO office request', button: 'Open the CEO office request' };
  return { inTitle: 'the rush request', button: 'Open the rush request' };
}

export function checklistSteps({ sampleDone, tour }: { sampleDone: boolean; tour: SampleTour | null }): ChecklistStep[] {
  const accepted = tour?.accepted ?? 'no';
  const message = tour?.message ?? 'none';
  const compared = tour?.compared === true || accepted !== 'no';
  const queue = tour?.projectKey ? queuesPath(tour.projectKey) : null;
  const rush = tour?.rushKey ? { target: 'issue' as const, issueKey: tour.rushKey } : null;
  const moved = tour?.movedKey ? { target: 'issue' as const, issueKey: tour.movedKey } : null;
  const name = rushName(tour);
  const raw: Array<Omit<ChecklistStep, 'state'> & { done: boolean }> = [
    {
      title: '1. Create the sample desk',
      detail: 'A few minutes the first time, below, in a new service space of its own. Its requests are marked as sample data and can be removed afterwards.',
      done: sampleDone,
      link: null,
    },
    {
      title: '2. Open the queue',
      detail:
        'In the sample space: Queues, then Apps, Honest Queue. See who is late, the request waiting for a place, and who is out each day. The dashboard there shows promises kept and what is at risk.',
      done: sampleDone && compared,
      link: queue === null ? null : { label: 'Open the queue', to: queue },
    },
    {
      title: `3. Compare offers on ${name.inTitle}`,
      detail: 'In its Honest Queue panel, press Compare offers: every place it could go, and whose promise would slip.',
      done: compared,
      link: rush === null ? null : { label: name.button, to: rush },
    },
    {
      title: '4. Accept the fairest place',
      detail:
        accepted === 'fairest'
          ? 'Accepted at the fairest place. The record is on both requests.'
          : accepted === 'other'
            ? 'You accepted another offer: that is fine, the record shows what moved and why.'
            : // The sample's third place is one card for two reasons; its badge says Fairest (pinned in first-run.test).
              'Choose place 3, marked Fairest, give the kind of reason and a few words, and accept.',
      done: accepted !== 'no',
      link: rush === null ? null : { label: name.button, to: rush },
    },
    {
      title: '5. Draft a note to a customer whose request moved',
      detail:
        message === 'sent'
          ? 'Sent to the customer, as a public comment from you.'
          : message === 'drafted'
            ? 'A note to the customer is drafted. Send it from that request\u2019s panel when you are happy with it.'
            : 'Open a request the decision moved: its panel offers a message to its customer. Draft it with Rovo, or start from the plain draft.',
      done: message !== 'none',
      link: moved === null ? null : { label: 'Open the moved request', to: moved },
    },
  ];
  const next = raw.findIndex((step) => !step.done);
  return raw.map(({ done, ...step }, index) => ({ ...step, state: done ? 'done' : index === next ? 'next' : 'todo' }));
}
