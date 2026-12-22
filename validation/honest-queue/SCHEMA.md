# Honest Queue test: file formats

A scenario is a review desk (Legal, Privacy and so on) with a queue of requests, a calendar of who is in when, and a rush request someone wants to accept. The question is what accepting it does to everyone else's finish dates.

## Scenario folder: `inputs/`

| File | Contents |
|---|---|
| `policy.md` | The exact rules the desk schedules by, so there is one right answer. |
| `reviewers.csv` | `reviewer, team` |
| `calendar.csv` | `date, reviewer, available` (`no` rows only; everyone else is in on every working day). |
| `holidays.csv` | `date, name` (nobody works). |
| `requests.csv` | `request_id, customer, rank, deadline, steps`. `rank` 1 is done first. `steps` is an ordered list like `Legal:2>Privacy:1` (team and working days), optionally naming one reviewer: `Legal[Ana]:1`. |
| `question.md` | Today's date, the rush request, and the options to compare (for example, the rush at rank 1 vs at rank 4). |

## Expected answer: `answer.csv`

One row per request per option, including the rush request.

| Column | Meaning |
|---|---|
| `option` | option label from `question.md`, plus `baseline` for "rush not accepted" |
| `request_id` | |
| `finish_date` | the working day its last step is finished |
| `late` | `yes` if `finish_date` is after `deadline`, else `no` |

## Answer key (sealed)

Same columns, every request and option, plus `trap` on rows a trap is aimed at.
