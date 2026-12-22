/**
 * The stand-in services' starting data: the real sample desk
 * (`eval/fixtures/demo-desk/desk.json`, the one a judge gets and the video is
 * recorded on), given Jira-style IDs and keys, plus one new request with no
 * steps so the "inputs missing" state can be shown.
 */
import type { IsoDate } from '../dates';
import type { AbsenceView, Clock, HolidayView, PromiseSource, RequestState, ReviewerView, UserOption } from '../desk';
import type { StepSource, TextSpan } from '../intake';
import { DEFAULT_POLICY, type Policy, type RequestId, type ReviewerId, type TeamId } from '../scheduler';
import deskFile from '../../eval/fixtures/demo-desk/desk.json';

export interface FakeStep {
  team: TeamId | null;
  daysTotal: number | null;
  daysRemaining: number | null;
  reviewer: ReviewerId | null;
  owner: ReviewerId | null;
  source: StepSource;
  citations: TextSpan[];
}

export interface FakeRequest {
  id: RequestId;
  key: string;
  title: string;
  /** The request's text in Jira, read by "propose steps". */
  description: string;
  /** Its comments in Jira, oldest first. */
  comments: { id: string; body: string }[];
  state: RequestState;
  promisedDate: IsoDate | null;
  promiseSource: PromiseSource | null;
  inputsConfirmed: boolean;
  steps: FakeStep[];
}

/** Everything the stand-in keeps. Plain data, so it can be copied to try an edit. */
export interface FakeDeskData {
  projectId: string;
  projectKey: string;
  projectName: string;
  queueJql: string;
  clock: Clock;
  policy: Policy;
  revision: number;
  teams: { id: TeamId; name: string }[];
  /** In listed order. */
  reviewers: ReviewerView[];
  absences: AbsenceView[];
  holidays: HolidayView[];
  leads: UserOption[];
  requests: FakeRequest[];
  /** The queue: IDs of the `open` requests, first to be served first. */
  order: RequestId[];
}

export const SAMPLE = {
  deskId: 'desk-sample',
  projectId: '10000',
  projectKey: 'DESK',
  /** Keys of the requests the story follows. */
  rushKey: 'DESK-119',
  globexKey: 'DESK-102',
  incompleteKey: 'DESK-120',
  /** The reviewer whose day off decides the story, and the two days. */
  maya: 'rev-maya',
  mayaDayOff: '2027-01-06',
  mayaMovedTo: '2027-01-08',
} as const;

const teamId = (name: string): TeamId => `team-${name.toLowerCase()}`;
const reviewerId = (name: string): ReviewerId => `rev-${name.toLowerCase()}`;

interface FileStep {
  team: string;
  days: number;
  reviewer?: string;
}

function toSteps(steps: FileStep[]): FakeStep[] {
  return steps.map((step) => ({
    team: teamId(step.team),
    daysTotal: step.days,
    daysRemaining: step.days,
    reviewer: step.reviewer ? reviewerId(step.reviewer) : null,
    owner: null,
    source: 'manual',
    citations: [],
  }));
}

function describeSteps(steps: FileStep[], note?: string): string {
  const text = steps.map((step) => `${step.team} ${step.days} ${step.days === 1 ? 'day' : 'days'}`).join(', then ');
  return note ? `${text}. ${note}` : `${text}.`;
}

/** A fresh copy of the sample desk on its frozen Monday, before the rush request is taken. */
export function buildSampleDesk(): FakeDeskData {
  const teamNames = [...new Set(deskFile.reviewers.map((reviewer) => reviewer.team))];
  const queued = deskFile.requests.map((request, index): FakeRequest => ({
    id: String(10101 + index),
    key: `DESK-${101 + index}`,
    title: request.summary,
    description: describeSteps(request.steps, 'note' in request ? request.note : undefined),
    comments: [],
    state: 'open',
    promisedDate: request.deadline,
    promiseSource: 'jira-due-date',
    inputsConfirmed: true,
    steps: toSteps(request.steps),
  }));
  const rush: FakeRequest = {
    id: '10119',
    key: SAMPLE.rushKey,
    title: `RUSH: ${deskFile.rush.summary}`,
    description: describeSteps(deskFile.rush.steps, deskFile.rush.note),
    comments: [],
    state: 'unplaced',
    promisedDate: deskFile.rush.deadline,
    promiseSource: 'jira-due-date',
    inputsConfirmed: true,
    steps: toSteps(deskFile.rush.steps),
  };
  const incomplete: FakeRequest = {
    id: '10120',
    key: SAMPLE.incompleteKey,
    title: 'Nakatomi - New vendor intake',
    description: 'Security to review the questionnaire (2 days), Legal to sign after (1d).',
    comments: [{ id: '20001', body: 'Legal sign-off has to be Ana: she knows the vendor.' }],
    state: 'unplaced',
    promisedDate: '2027-01-22',
    promiseSource: 'jira-due-date',
    inputsConfirmed: false,
    steps: [],
  };
  return {
    projectId: SAMPLE.projectId,
    projectKey: SAMPLE.projectKey,
    projectName: 'Review desk (sample)',
    queueJql: `project = ${SAMPLE.projectKey} AND resolution = Unresolved`,
    clock: { mode: 'frozen', today: deskFile.today },
    policy: { ...DEFAULT_POLICY, ...(deskFile.policy as Partial<Policy>) },
    revision: 1,
    teams: teamNames.map((name) => ({ id: teamId(name), name })),
    reviewers: deskFile.reviewers.map((reviewer) => ({
      id: reviewerId(reviewer.id),
      team: teamId(reviewer.team),
      displayName: reviewer.id,
      accountId: null,
    })),
    absences: deskFile.absences.map((absence, index) => ({
      id: `abs-${index + 1}`,
      reviewer: reviewerId(absence.reviewer),
      from: absence.date,
      to: absence.date,
      note: absence.note,
    })),
    holidays: deskFile.holidays.map((holiday, index) => ({ id: `hol-${index + 1}`, ...holiday })),
    leads: [{ accountId: 'acct-lead', displayName: 'Dana Lead', avatarUrl: null }],
    requests: [...queued, rush, incomplete],
    order: queued.map((request) => request.id),
  };
}
