import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadDemoDesk } from '../../eval/lib/demo-desk';
import { loadSet, SET_NAMES } from '../../eval/lib/load';
import { deskForOption } from '../../eval/lib/run';
import { toDesk, type TidyDesk } from '../../eval/lib/tidy';
import { fromDayNumber, toDayNumber, weekdayOf } from '../../shared/dates';
import { explain as standInExplain } from '../../shared/fakes/toy-scheduler';
import type { DeskInput, Explanation, Plan, Scheduler } from '../../shared/scheduler';
import { explain, insertRequest, schedule, scheduler } from '../../src/scheduler';

const MONDAY = '2027-01-04';
const TUESDAY = '2027-01-05';
const WEDNESDAY = '2027-01-06';
const THURSDAY = '2027-01-07';

/** One line per day, for reading a timeline at a glance. */
function lines(explanation: Explanation): string[] {
  return explanation.steps.flatMap((step, index) =>
    step.timeline.map(({ date, state }) => {
      if (state.kind === 'work') return `${date} step ${index}: ${state.slot.reviewer} works`;
      if (state.kind === 'wait') {
        const who = state.wait.detail.blockers
          .map((b) => (b.why === 'away' ? `${b.reviewer} away` : `${b.reviewer} on ${b.request}`))
          .join(', ');
        return `${date} step ${index}: waits (${who})`;
      }
      return `${date} step ${index}: idle`;
    }),
  );
}

describe('explain: three requests in set A, as the key was made', () => {
  const plan = schedule(loadSet('set-a').baseline);

  it('R02 Globex: Legal on Monday, then Privacy waits two days', () => {
    const explanation = explain(plan, 'R02') as Explanation;
    expect(lines(explanation)).toEqual([
      '2027-01-04 step 0: Ben works',
      '2027-01-05 step 1: waits (Priya on R01)',
      '2027-01-06 step 1: waits (Priya away)',
      '2027-01-07 step 1: Priya works',
    ]);
    expect(explanation).toMatchSnapshot();
  });

  it('R04 Umbrella: two days that only Ana may do, then Privacy', () => {
    const explanation = explain(plan, 'R04') as Explanation;
    expect(explanation.steps[0]).toMatchObject({ eligible: ['Ana'], limitedTo: 'named', days: 2 });
    expect(explanation).toMatchSnapshot();
  });

  it('R18 Pied Piper: three steps across two weeks and a holiday', () => {
    const explanation = explain(plan, 'R18') as Explanation;
    expect(explanation.steps.map((step) => step.team)).toEqual(['Legal', 'Security', 'Finance']);
    expect(explanation).toMatchSnapshot();
  });
});

describe('explain: the sample desk with the rush at the top', () => {
  const { file, baseline, rush } = loadDemoDesk();
  const GLOBEX = file.story.request;
  const plan = schedule({ ...baseline, requests: insertRequest(baseline.requests, rush, { at: 'first' }) });
  const explanation = explain(plan, GLOBEX) as Explanation;

  it("carries the request's result unchanged", () => {
    const result = plan.results.find((candidate) => candidate.id === GLOBEX);
    const { steps, ...rest } = explanation;
    expect(rest).toEqual({ ...result, steps: undefined });
    const withoutTimeline = steps.map((step) => {
      const copy: Partial<typeof step> = { ...step };
      delete copy.timeline;
      return copy;
    });
    expect(withoutTimeline).toEqual(result?.steps);
    expect(rest).toMatchObject({ finish: THURSDAY, late: true, promisedDate: WEDNESDAY, status: 'firm' });
  });

  it('Legal: both reviewers are taken on Monday, so it starts Tuesday', () => {
    expect(explanation.steps[0]).toMatchObject({
      team: 'Legal',
      days: 1,
      eligible: ['Ben', 'Ana'],
      limitedTo: 'team',
      start: TUESDAY,
      finish: TUESDAY,
      workedBy: ['Ana'],
    });
    expect(explanation.steps[0].timeline.map((day) => [day.date, day.state.kind])).toEqual([
      [MONDAY, 'wait'],
      [TUESDAY, 'work'],
    ]);
  });

  it('Privacy: Maya only. Maya is out Wednesday. Starts Thursday.', () => {
    expect(explanation.steps[1]).toMatchObject({
      team: 'Privacy',
      eligible: ['Maya'],
      limitedTo: 'named',
      start: THURSDAY,
      finish: THURSDAY,
    });
    expect(explanation.steps[1].timeline).toEqual([
      {
        date: WEDNESDAY,
        state: {
          kind: 'wait',
          wait: {
            date: WEDNESDAY,
            request: GLOBEX,
            step: 1,
            reason: 'away',
            detail: { team: 'Privacy', limitedTo: 'named', blockers: [{ reviewer: 'Maya', why: 'away' }] },
          },
        },
      },
      { date: THURSDAY, state: { kind: 'work', slot: { date: THURSDAY, reviewer: 'Maya', request: GLOBEX, step: 1 } } },
    ]);
  });
});

describe('explain: edges', () => {
  const { baseline } = loadDemoDesk();
  const plan = schedule(baseline);

  it('a request that is not in the plan has no explanation', () => {
    expect(explain(plan, 'nobody')).toBeNull();
  });

  it('a request with a gap is explained up to the gap', () => {
    const withGap: DeskInput = {
      ...baseline,
      requests: [
        ...baseline.requests,
        {
          id: 'GAP',
          promisedDate: null,
          steps: [
            { team: 'Finance', days: 1, reviewer: null, owner: null },
            { team: 'Legal', days: null, reviewer: null, owner: null },
            { team: 'Finance', days: 1, reviewer: null, owner: null },
          ],
        },
      ],
    };
    const explanation = explain(schedule(withGap), 'GAP') as Explanation;
    expect(explanation).toMatchObject({ status: 'none', finish: null, missing: [{ request: 'GAP', step: 1, what: 'size' }] });
    expect(explanation.steps[0].timeline.at(-1)?.state.kind).toBe('work');
    expect(explanation.steps[1].timeline).toEqual([]);
    expect(explanation.steps[2].timeline).toEqual([]);
  });

  it('does not change the plan it reads', () => {
    const before = JSON.stringify(plan);
    explain(plan, baseline.requests[0].id);
    expect(JSON.stringify(plan)).toBe(before);
  });
});

describe('explain: every date opens to every day behind it', () => {
  /** Working days from the plan's start to `finish`, Monday to Friday minus holidays. */
  function workingDays(desk: DeskInput, finish: string): string[] {
    const holidays = new Set(desk.holidays);
    const days: string[] = [];
    for (let day = toDayNumber(desk.today); day <= toDayNumber(finish); day += 1) {
      const date = fromDayNumber(day);
      if (weekdayOf(date) <= 5 && !holidays.has(date)) days.push(date);
    }
    return days;
  }

  function check(desk: DeskInput, plan: Plan): number {
    let requests = 0;
    for (const result of plan.results) {
      const explanation = explain(plan, result.id) as Explanation;
      // The stand-in the screens are built against explains the same plan the same way.
      expect(explanation).toEqual(standInExplain(plan, result.id));
      if (result.finish === null) continue;
      const days = explanation.steps.flatMap((step) => step.timeline.map((day) => day.date));
      expect(days, result.id).toEqual(workingDays(desk, result.finish));
      explanation.steps.forEach((step, index) => {
        const worked = step.timeline.filter((day) => day.state.kind === 'work');
        expect(worked.length).toBe(step.days);
        expect(worked.at(0)?.date ?? null).toBe(step.start);
        expect(worked.at(-1)?.date ?? null).toBe(step.finish);
        for (const day of step.timeline) {
          const stepOfDay = day.state.kind === 'work' ? day.state.slot.step : day.state.kind === 'wait' ? day.state.wait.step : -1;
          expect(stepOfDay).toBe(index);
        }
      });
      requests += 1;
    }
    return requests;
  }

  it.each(SET_NAMES)('%s: the baseline and every option', (name) => {
    const set = loadSet(name);
    const desks = [set.baseline, ...Object.values(set.options).map((option) => deskForOption(set, option))];
    for (const desk of desks) check(desk, schedule(desk));
  });

  it('150 random desks under the product rules', () => {
    const { cases } = JSON.parse(
      readFileSync(fileURLToPath(new URL('../../eval/fixtures/reference-cases.json', import.meta.url)), 'utf8'),
    ) as { cases: { desk: TidyDesk }[] };
    let requests = 0;
    for (const { desk: tidy } of cases) {
      const desk = toDesk({ ...tidy, policy: { stickyOwner: true, reviewerOrder: 'listed' } });
      requests += check(desk, schedule(desk));
    }
    expect(requests).toBe(1156);
  });
});

describe('the scheduler object', () => {
  it('offers the five functions of the contract', () => {
    const contract: Scheduler = scheduler;
    expect(Object.keys(contract).sort()).toEqual(
      ['compareOffers', 'firstPlaceWithNoNewMissedPromises', 'explain', 'rollForward', 'schedule'].sort(),
    );
    expect(contract.explain).toBe(explain);
    expect(contract.schedule).toBe(schedule);
  });
});
