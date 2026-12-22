# Eval: how we know the dates are right

Run from `app/`:

```
npm run eval       # the table below, measured fresh; fails if any line falls short
npm run coverage   # tests with coverage of the scheduler and the step parser; fails under 90%
```

Last run (21 Dec 2026, the same numbers as on 11 Dec):

| Check | Right / Of |
|---|---|
| Set A: finish dates and late flags | 75 / 75 |
| Set B: finish dates and late flags | 99 / 99 |
| Set C: finish dates and late flags | 75 / 75 |
| **All three sets** | **249 / 249** |
| Who becomes late, per option, from `compareOffers` | 9 / 9 |
| 150 random desks × 3 rule sets, against the original Python schedulers (requests) | 3,468 / 3,468 |
| Sample desk: the four dates the video shows | 4 / 4 |
| Step parser: set C's real tickets read to the tidy truth | 18 / 18 |

Coverage (11 Dec run): scheduler 99% of lines and 97% of branches; step parser 98% of lines and 95% of branches; every function in both.

## What the dates assume

The scheduler is exact about its rules, and the rules are a model of a desk, not the desk itself (review note L2-10). The real scheduler shares these assumptions with the reference Python schedulers it is checked against, so the checks above can't catch them; a lead should know them:

- **A day is one indivisible slot.** A reviewer gives one whole working day to one step. Half days, a morning on one request and an afternoon on another, and overtime are not modelled.
- **One team per reviewer.** Someone who reviews for both Legal and Privacy has to be entered under one of them.
- **Absences are whole days.** "In by 9:30" is the same as in; a half-day off has to be entered as a full day or ignored.
- **A request's next step starts on a later working day** than the step before it finished, even when the same person could pick it up the same afternoon.
- **Steps happen one after another.** Work done in parallel ("Legal and Privacy at the same time") is not modelled; the step parser flags such text for the lead.
- **Work happens as planned.** Rolling the plan forward assumes each day's planned work was done; the lead corrects the days left where it wasn't.
- **The order of the queue is the order of service.** Each day, the request higher in the app's queue gets first pick of the free reviewers. Promised dates don't change the order; the lead does.
- **When a reviewer keeps a step they started** (the product's rule), they finish it before taking anything else, and the step waits for them while they are away.

## What each line means

- **Sets A, B and C** are review desks with a rush request and a sealed answer key: the right finish date for every request under every option. Set B was written blind by another lab's model, under its own rules (whoever starts a step keeps it). Set C is set A's desk as 21 messy Jira tickets. The scheduler has to match every row. Details: [`fixtures/README.md`](fixtures/README.md).
- **Who becomes late** runs `compareOffers`, the function the screens call, for each option and compares the requests it says newly miss their promise with the list the key implies. Set B's "cover" option also changes the calendar (Mina works on 6 October); it is compared the way the app compares a what-if (CR-3): the changed desk, measured against today's plan. Measured against the changed plan instead, the list comes out different, which is why the app always measures against today.
- **Random desks** are 150 made-up desks answered by the Python schedulers the keys were built with, under three sets of rules: any reviewer may carry on a step (sets A and C), the owner keeps the step with work offered alphabetically (set B), and the owner keeps the step with work offered in the desk's listed order, which is what the product ships (set B's code with reviewers renamed so alphabetical order is listed order). Ours must give the same date for every request.
- **Sample desk** is the desk a judge gets with one click. Its four story dates are the ones in the demo video and the testing instructions: Globex finishes Tue 5 Jan before the rush; with the rush first it finishes Thu 7 Jan and is the only one newly late; with Maya's Wednesday off moved to Friday it finishes Wed 6 Jan; and with the rush third, after Globex, nobody is newly late and the rush finishes Wed 6 Jan, the day it is wanted.
- **Step parser** reads set C's real tickets (free text and comments) into steps. It must read all 18 to exactly the hand-tidied steps, with nothing left unread. The three trap tickets (withdrawn, duplicate, no size) are flagged, not guessed: see `test/intake/parser.test.ts`.

## Beyond the table

`npm test` also checks, on hundreds of seeded random desks, some of them widened with missing sizes and teams, steps already under way, and working weeks other than Monday to Friday (`test/scheduler/properties.test.ts`, `invariants.test.ts`, `roll.test.ts`, `uncertainty.test.ts`):

- the same input always gives the same plan;
- nobody works while away, on a holiday or on two steps in one day, and every idle working day has a recorded reason;
- no request finishes before the working day its total days allow;
- rolling a plan forward day by day, then planning, gives exactly the rest of the original plan;
- a date marked firm never moves when a missing size or team is filled in, whatever it turns out to be;
- under the rule that any reviewer may carry on a step, a request added at the bottom changes no one above it, a rush at any place leaves the requests above it untouched, and moving a request up never makes it later.

Two checks that sound right are false, and the tests show it, so nothing here promises them: when a reviewer keeps a step they start, a request added at the bottom can delay one above it (38 of 400 random desks), and cancelling an absence can make someone finish later (24 of 400 desks under one rule, 77 under the other).
