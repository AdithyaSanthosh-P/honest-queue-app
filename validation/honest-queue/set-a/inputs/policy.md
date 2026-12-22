# Review desk scheduling rules

1. Working days are Monday to Friday, except company holidays. Nobody works on other days.
2. Each request goes through its steps in order. A step like `Legal:2` needs two working days of one Legal reviewer's time. The days don't have to be consecutive or done by the same person, unless the step names a reviewer (`Legal[Ana]:1`), in which case only that person can do it.
3. A reviewer works on one step per day and finishes that day's work that day. A step can't have two reviewers on the same day.
4. A step can start on the working day after the previous step finished, not the same day.
5. Each morning, each team goes down the queue in rank order (rank 1 first). Each step that is ready gets the first free reviewer who can do it, taking reviewers in the order listed in `reviewers.csv`. Absent reviewers are not free.
6. A request's finish date is the day its last step is finished. It is late if that is after its deadline.
