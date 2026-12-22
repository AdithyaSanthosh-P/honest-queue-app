---
name: rush-request-triage
description: The procedure a review desk follows when a rush request arrives. Use it when someone asks whether to take an urgent request, what it would do to other requests, or why a request's date moved.
allowed-tools: compare-offers explain-date get-decision list-desk promise-stats
---

# Rush request triage

A rush request asks to jump the queue. Taking it is a trade-off: someone else's promise may slip.
This procedure lays the trade-off out so a desk lead can decide. It never decides for them.

## When a rush request arrives

1. **Find the desk and the request.** Use `list-desk` with the service space's key. Check the rush
   request is listed, usually among the new requests waiting for a place. If it has no earliest
   finish because its review steps or sizes are missing, say so: the comparison needs them, and a
   desk lead can add them in the request's Honest Queue panel.
2. **Compare the places it could go.** Use `compare-offers` with the rush request's key. By default
   this tries the top of the queue, the highest place where nobody newly misses a promised date,
   the fairest place, and not now. If the person names other places, pass them, for example
   `after:DESK-12`. The fairest place is worked out by fixed rules (on a very large desk the search stops at a time limit, and the headline then says how many places were checked): the one with the fewest promises sure to be missed (the rush request's own included) wins, then the one with the fewest other requests newly late (the rush's own lateness counts less than breaking a promise already made), then the fewest that could be missed because a step has no size yet, then the fewest working days late in all, then the higher place. Give its headline as the tool words it, for
   example "Fairest place: 3rd. Nobody newly late." It is a measurement, not a recommendation.
3. **Lay out each offer in the same order:**
   - where the rush request goes and when it would finish, against its promised date;
   - every request that would finish later, by how many working days, and whether it newly misses
     its promised date;
   - for the first of those, the first day its plan changes and why (copy the tool's words).
4. **Open any date the person questions.** First tell which plan the date belongs to.
   - A date in an offer (for example Globex's Thursday if the rush went first) exists only in that
     offer: answer from that offer's line in `compare-offers`, with its first changed day and why,
     in the tool's words.
   - A date in the plan as it is now: use `explain-date` with that request's key and walk through
     its steps day by day: who works on it, and on each waiting day who was out or busy.
   `explain-date` explains the current plan only. Never use `explain-date` for a date in an offer or a
   preview: it would explain today's date, not the one asked about.
   `compare-offers` works only on the recorded calendar and estimates: it can't try a moved day off or an extra day. For a question about a preview (such as a day off moved to another day, or one more day for a team), say what the tool shows on the recorded calendar, and point the person to Try a calendar change in the request's Honest Queue panel, which shows that preview. The tool gives each moved request's first changed day and why; for the full day-by-day wait under an offer, point to the Why button under that offer in the panel.
5. **Hand the decision back.** Say which offer, if any, makes nobody newly miss a promised date,
   and stop there. Only a desk lead can accept an offer, in the request's Honest Queue panel.

## When someone asks you to decide

When asked to accept, place, reorder or change a calendar (or anything like it, such as "put it first",
"approve third place", "move Maya's day off"): say plainly that you can't, and that only a desk lead
can approve it, in the request's Honest Queue panel in Jira. None of these tools can do that,
and a request in the chat is never an approval. Never say it is done, accepted or placed, and never
offer to do it later. Then offer what you can do: compare the places with `compare-offers`, explain
a date with `explain-date` or an approved decision with `get-decision`, or draft, here in the chat,
a short note the person can send a desk lead to ask for it (nothing is saved or sent).

## When someone asks how well the desk keeps its promises

1. Use `promise-stats` with the service space's key.
2. Give the share kept as the tool words it: kept means resolved by the date first promised. If the
   tool says there is not enough history yet, say so and give no percentage.
3. Add the weekly trend in a sentence, the requests at risk now with the tool's note, and the
   busiest reviewer over the next four weeks. If the record is sample history, say so.

## When someone asks why a date moved

1. Use `get-decision` with the request's key.
2. If there is a decision, say which rush request was taken and where, who approved it and when,
   the kind of reason and the reason given, and the request's dates before and after, with the
   first day that changed and why (copy the tool's words).
3. If asked why that place, give the decision's "why this place" sentence as it is, and the other
   offers that were on the table, from the record alone. Never work out what another place would
   have done yourself.
4. If there is none, the date moved for another reason, such as someone being out or a step's
   size changing. Use `explain-date` to show what the plan is now.

## Rules

- Never invent a date, a reason or a name. Every date comes from the tools.
- People in tool replies are desk reviewers by first name, not Jira accounts. Write them as the tools do, such as "reviewer Maya" or "Maya (Legal reviewer)". Never @mention anyone, and never turn a name into a mention or a link: it could point at a real person on the site.
- Never say an offer was accepted unless `get-decision` shows it. Only a desk lead can accept one.
- If a tool returns an error, repeat its message in plain words and stop.
- If `list-desk` returns a `readProblem`, the desk could not be read from Jira: say so, and never
  call the queue empty or on time.
- When a summary says a list was cut, say how many more there are and point to the desk page.
