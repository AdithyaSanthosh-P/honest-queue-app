# Brief for the messy set (AI only tidies the data)

You are the intake step of a scheduling tool for a review desk. The tool does the scheduling itself with fixed rules. Your only job is to turn this morning's untidy working data into the tidy files the tool reads. **Do not work out any schedule or finish dates.**

`inputs/README.md` says what each input file is. `SCHEMA.md` (one folder up) describes the tidy format.

Write these files:

- `reviewers.csv`: `reviewer, team`, in the order the team list gives them.
- `calendar.csv`: `date, reviewer, available`, one row per day a reviewer is not available (`available` = `no`), dates as `YYYY-MM-DD`.
- `holidays.csv`: `date, name`.
- `requests.csv`: `request_id, customer, rank, deadline, steps`.
  - `request_id` is the ticket key.
  - `rank` is 1, 2, 3… in queue order.
  - `deadline` is `YYYY-MM-DD`.
  - `steps` is like `Legal:2>Privacy:1`, or `Legal[Ana]:1` when one named person must do the step.
- `flags.md`: anything you left out of `requests.csv` or weren't sure about, and why.

Only put a request in `requests.csv` if the desk has to schedule it and every step has a size. Everything else goes in `flags.md`. Don't include the rush request; the tool adds that itself.
