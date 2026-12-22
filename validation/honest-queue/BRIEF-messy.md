# Brief for the messy set (AI does everything)

You lead a review desk. Requests from customers and internal teams queue up for Legal, Privacy, Security and Finance reviews. A rush request has just come in, and you need to see what accepting it would do to everyone else before you say yes.

`inputs/README.md` says what each file is. This is real working data: an export from the ticket system and this morning's chat channel. It hasn't been tidied.

Produce `answer.csv` with columns `option, request_id, finish_date, late`:

- `option` is `baseline` (rush not accepted), `A`, `B` or `C`.
- `request_id` is the ticket key, or `RUSH`.
- `finish_date` is `YYYY-MM-DD`. Leave it blank if it can't be worked out.
- `late` is `yes` or `no` (blank if there is no finish date).

Include a row for every request the desk has to schedule, under every option. Also write `notes.md` listing anything you left out or couldn't decide, and why. Then, in your reply, say in two or three sentences which option you'd recommend and who it hurts. Use any tools you like.
