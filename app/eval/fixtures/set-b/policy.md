# Review desk scheduling policy

The desk works Monday through Friday, except on the dates in holidays.csv. The calendar records full-day absences. A reviewer is available on every other desk day. Each reviewer can give one day of work to one step per desk day. Reviewers work only for their listed team.

At opening, keep every unfinished step with the reviewer who started it. An absent owner keeps the step and resumes on return. Then go down the effective queue once, from highest to lowest priority. For each request ready to start a step, assign an available reviewer who has no step. A name in brackets requires that reviewer. For a team-only step, take the eligible reviewer whose name comes first in alphabetical order. If there is no eligible reviewer, leave the request waiting and continue down the list. Assignments take effect immediately.

A step receives its first day of work on its assignment date. At close, credit the day to each assigned reviewer who was present. A completed step releases its owner for the next desk day. Its successor can first be assigned at the next desk opening, even if the two steps use the same team. The finish date is the close of the final step. A request is late when that date falls after its stated calendar deadline.

Run each plan from the same opening queue. Inserting at a rank places the new request ahead of the request currently at that rank and preserves the order of the others. Deadlines do not change queue order.
