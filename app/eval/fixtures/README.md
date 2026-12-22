# Test sets for the scheduler

Three review desks with a rush request each, and the right finish date for every request under every option. The scheduler has to reproduce every row exactly.

| Set | Desk | Rows in the key | Rules (`policy.md`) | Where it came from |
|---|---|---|---|---|
| `set-a` | 18 requests, 6 reviewers, January 2027 | 75 | Any free reviewer on the team does each day; reviewers are offered work in listed order | `validation/honest-queue/set-a` and `set-a-sealed` |
| `set-b` | 24 requests, 8 reviewers, October 2026 | 99 | Whoever starts a step keeps it; reviewers are offered work in alphabetical order. Written blind by another lab's model. | `validation/honest-queue/set-b` and `set-b-sealed` |
| `set-c` | Set A's desk as it reads after 21 messy tickets are tidied by hand (3 dropped: one withdrawn, one duplicate, one with no size) | 75 | Same as set A | `validation/honest-queue/set-c-sealed/tidy-truth` and `set-c-sealed` |

## Files in each set

| File | Contents |
|---|---|
| `reviewers.csv` | `reviewer, team`, in the desk's listed order |
| `calendar.csv` | `date, reviewer, available`: one row per full-day absence |
| `holidays.csv` | `date, name`: days nobody works |
| `requests.csv` | `request_id, customer, rank, deadline, steps`. `steps` reads like `Legal[Ana]:2>Privacy:1`: team, optional named reviewer, working days |
| `policy.md`, `question.md` | The rules and the question exactly as the test gave them |
| `options.json` | The question in a form code can read: today, the rules, the rush request, and where each option puts it. Set B's `cover` option also removes one absence. |
| `answer-key.csv` | `option, request_id, finish_date, late` (sets A and B also carry `trap`, a note on what the row was meant to catch) |

## Random desks: `reference-cases.json`

150 made-up desks (1,156 requests), each answered twice by the original Python schedulers the keys were made with: once under set A's rules (`validation/honest-queue/kernel/schedule.py`) and once under set B's (`validation/honest-queue/set-b-sealed/simulate.py`). Each desk also has a third answer, under the rules the product ships (the owner keeps the step, work offered in the desk's listed order): set B's code run with each reviewer renamed so that alphabetical order is listed order. The TypeScript scheduler must give the same finish date for every request under all three (`test/scheduler/reference.test.ts`). Set A's and set B's rules give different answers on 107 of the 150 desks, and alphabetical and listed order on 66, so a mix-up between them can't pass.

To rebuild it, from the repository root: `python -I app/eval/reference/make_cases.py`. The same seed writes the same file.

## Set C as it arrived: `set-c/messy/`

The raw inputs set C was tidied from, for the step parser (`test/intake/parser.test.ts`): `queue-export.csv` (21 tickets as Jira exported them, with free-text descriptions and comments), `team.md`, `team-channel.txt`, and `hazards.json`, the three trap tickets (one withdrawn, one duplicate, one with no size). The parser must read the 18 real tickets to exactly the steps in `set-c/requests.csv`. Copied from `validation/honest-queue/set-c/inputs` and `set-c-sealed/set-c-hazards.json`.

## The sample desk: `demo-desk/`

The desk behind "Create sample desk" and the video. It has its own page: [`demo-desk/README.md`](demo-desk/README.md).

## Copies

The CSV and `.md` files are copies. Do not edit them: change the originals under `validation/` and copy again. `options.json` for sets A and B was written by hand from `question.md`; set C's comes from `set-c-options.json` with the rules added.
