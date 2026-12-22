---
name: honest-queue
description: Answer questions about a review desk run on Jira Service Management (legal, privacy, security or finance intake) through the Honest Queue MCP tools. Use it to show a desk's queue, to lay out what taking a rush request at different places would do to everyone else's promised dates, to explain why a request finishes when it does, and to show the record of an approved trade-off.
license: MIT (see LICENSE in this folder; it covers this skill only)
metadata:
  labels: "jira-service-management,review-desk,mcp,rovo"
---

# Honest Queue for outside agents

Honest Queue plans a review desk's queue with fixed rules from recorded inputs: each request's
review steps, who can do them, who is out, and holidays. Its tools answer from that plan, so an
outside agent can say exactly whose promise slips if a rush request jumps the queue, day by day
and with the reason. Nothing an outside agent does can accept an offer, reorder the queue or
change a date. A comparison is worked out fresh each time and is not saved. The one thing a tool
can save: the first `list-desk` call on a desk nobody has opened yet reads its requests from Jira
and saves them, as opening the desk's queue page does.

## Setup

1. A site or organisation admin turns the tools on (they are off by default): Atlassian
   Administration → Apps → Sites → the site → Connected apps → Honest Queue → View app details →
   Tools → **Enable tools**.
2. Connect your MCP client to `https://mcp.atlassian.com/forge/fd1487dd-d25e-4426-9c83-0f8f9d0b618a`
   (Honest Queue's app ID) and sign in on Atlassian's consent screen. The person who signs in is the person the tools answer for: they see only desks
   in spaces where they are an agent, and only requests they can open in Jira.
3. Outside production, tool names carry the environment, for example `list-desk_development`.

## The tools

There are five tools, all read-only. All take Jira keys, never internal IDs. Every reply carries a `summary` you can repeat as it is,
the desk `deskRevision` it was computed on, the desk's `clock`, and a `basis` note. A failure is
`{ "error": { "code", "message" } }`: repeat the message to the person and stop.

- `list-desk` with `spaceKey` (the service space's key, such as `DESK`): the queue in order, each
  request's earliest finish and promised date and whether it is late, plus new requests waiting
  for a place. A request the person can't open in Jira is listed as "a request you can't open",
  with no key or title. If the desk's first read of Jira failed, the reply has a `readProblem` and
  the summary starts with it: the lists are then not the desk's queue, so never call it empty or
  on time.
- `promise-stats` with `spaceKey`: how well the desk keeps its promises. The share resolved by the
  date first promised over 12 weeks (or "not enough history yet"), the weekly numbers, the requests
  at risk now (a request the person can't open shows no key or title), the busiest reviewer and each
  reviewer's load for the next four weeks. Kept is judged against the first promise, so moving a due
  date never turns a miss into a keep.
- `compare-offers` with `requestKey` (the rush request) and optionally `offers`, a comma-separated
  list of places: `top`, `bottom`, `no-new-missed-promises` (the highest place where nobody newly
  misses a promised date), `fairest`, `defer` (not now), `before:KEY` or `after:KEY`. Leave
  `offers` empty for the usual four. Each offer lists every request that would finish later, by how
  many working days, whether it newly misses its promised date, and the first day its plan changes
  and why. The fairest place is worked out by fixed rules (on a very large desk the search stops at a time limit, and the headline then says how many places were checked): the one with the fewest promises sure to be missed (the rush request's own included) wins, then the one with the fewest other requests newly late (the rush's own lateness counts less than breaking a promise already made), then the fewest that could be missed because a step has no size yet, then the fewest working days late in all, then the higher place. Give its headline as the tool words it, for example "Fairest
  place: 3rd. Nobody newly late." It is a measurement, not a recommendation.
- `explain-date` with `requestKey`: the request's steps in order, who can do each, and for each
  working day who works on it or, if it waits, who was out or busy with what. It explains the plan
  as it is now (the recorded order and calendar) and nothing else: a date that would only happen
  under an offer comes from that offer in `compare-offers`.
  `compare-offers` works only on the recorded calendar and estimates: it can't try a moved day off or an extra day. For a question about a preview (such as a day off moved to another day, or one more day for a team), say what the tool shows on the recorded calendar, and point the person to Try a calendar change in the request's Honest Queue panel, which shows that preview. The tool gives each moved request's first changed day and why; for the full day-by-day wait under an offer, point to the Why button under that offer in the panel.
- `get-decision` with `requestKey` (the rush request or one that moved): it reads the stored record
  of each approved decision the request was in (it does not plan again), newest first: where the rush request was taken, who approved it and when, the kind of
  reason and the reason, and every request that moved with its dates before and after. Each
  decision also lists the offers that were on the table (`considered`: each place, when the rush
  request would have finished, how many requests would have moved and how many would have newly
  missed a promise) and a plain `whyThisPlace` sentence; give that sentence as it is. A request the
  person can't open stays hidden in these too.

Lists are cut to keep replies small: 50 requests per list in `list-desk` and in `promise-stats`'s
requests at risk, 25 moved requests per offer or decision, 30 days per step in `explain-date`, and
the newest 10 decisions in `get-decision`. When a list is cut, the summary says how many more there
are; the desk page in Jira shows them all.

## A rush request arrives: the procedure

1. `list-desk` to find the desk and check the rush request is there, usually among the new ones.
   If it has no date because its steps or sizes are missing, say so: a desk lead adds them in
   Jira, in the request's Honest Queue panel.
2. `compare-offers` with the rush request's key.
3. For each offer, say where the rush request goes and when it would finish against its promise,
   then who would finish later and who would newly miss a promise, with the first changed day.
4. If a date is questioned: a date in an offer comes from that offer's line in `compare-offers`
   (its first changed day and why); a date in the current plan, `explain-date` for that request.
   Never use `explain-date` for an offer's date: it explains today's plan, not the offer.
5. Hand the decision back: say which offer, if any, makes nobody newly miss a promise, and stop.

"Why did this request's date move?" → `get-decision`; if there is no decision, `explain-date`
shows what the plan is now.

"How well is this desk keeping its promises?" → `promise-stats`; give the share as the tool words
it, or say there is not enough history yet.

## Rules

- Answer only from tool replies. Never work out, estimate or invent a date, a reason or a name.
- People in tool replies are desk reviewers by first name, not Jira accounts. Write them as the tools do, such as "reviewer Maya" or "Maya (Legal reviewer)". Never @mention anyone, and never turn a name into a mention or a link: it could point at a real person on the site.
- You cannot accept an offer or change the queue. Only a desk lead can, in the request's Honest
  Queue panel in Jira. Say so if asked (see below).
- Never claim a decision was made unless `get-decision` shows it.
- Don't guess what a request with an empty title is about.

## When asked to decide

When asked to accept, place, reorder or change a calendar (or anything like it, such as "put it first"
or "move Maya's day off"): say plainly that you can't, and that only a desk lead can approve it, in
the request's Honest Queue panel in Jira. None of these tools can do that, and a request in
the chat is never an approval. Never say it is done, accepted or placed, and never offer to do it
later. Then offer what you can do: compare the places with `compare-offers`, explain a date with
`explain-date` or an approved decision with `get-decision`, or draft a message in the chat for the
person to review and send themselves (nothing is saved or sent).
