# Brief given to every contender

You lead a review desk. Requests from customers and internal teams queue up for Legal, Privacy, Security and Finance reviews. A rush request has just come in, and you need to see what accepting it would do to everyone else before you say yes.

`inputs/` has the desk's scheduling rules (`policy.md`), the reviewers, their absences, company holidays, the open requests, and the rush request with the options to compare (`question.md`). `SCHEMA.md` (one folder up) describes the files.

Produce `answer.csv` with columns `option, request_id, finish_date, late`. Include one row for every request under every option, including `baseline` (rush not accepted) and the rush request itself. Then, in your reply, say in two or three sentences which option you'd recommend and who it hurts. Use any tools you like.
