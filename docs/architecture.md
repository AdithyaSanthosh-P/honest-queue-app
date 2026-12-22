# Architecture

Honest Queue answers one question the same way everywhere: *if this request goes here, who finishes when, and whose promise breaks?* The design follows from that. There is **one engine**, and every screen, tool and rule asks it.

```mermaid
flowchart LR
  subgraph Where people work
    DQ[Queue page]
    RP[Request panel]
    PP[Customer portal]
    GS[Get started]
    DB[Dashboard and gadget]
  end
  subgraph Where agents and rules work
    RA[Rovo agent and skill]
    MC[Outside agents over MCP]
    AU[Jira Automation]
  end
  H[Thin handlers<br/>who is asking, are they allowed]
  S[Services<br/>offers, decisions, messages, sample desk]
  E[Scheduling engine<br/>plain TypeScript, no AI, no platform calls]
  Q[(Forge SQL)]
  J[Jira and Jira Service Management]
  DQ & RP & PP & GS & DB --> H
  RA & MC & AU --> H
  H --> S
  S --> E
  S --> Q
  S --> J
```

| Part | Where | Its job |
|---|---|---|
| Engine | [`app/src/scheduler/`](../app/src/scheduler) | Works out every date, every comparison and every reason. Imports nothing from Atlassian, so it runs and tests anywhere |
| Step reader | [`app/src/intake/parser/`](../app/src/intake/parser) | Turns "Legal 2 days, then Privacy" into steps, quoting the words each came from |
| Services | [`app/src/services/`](../app/src/services) | Offers, decisions, customer messages, access checks, alerts, the sample desk |
| Handlers | [`app/src/handlers/`](../app/src/handlers) | Thin entry points. Take the caller from Atlassian, never from what the screen sends |
| Store | [`app/src/store/`](../app/src/store) | Forge SQL tables, one chain of upgrades |
| Shared types and wording | [`app/shared/`](../app/shared) | Keeps every screen and tool saying the same thing |

## How the engine thinks

Each request has ordered review steps: a team, a number of working days and, sometimes, one named reviewer. Every working day the engine goes down the queue. The request nearest the top gets first pick of the reviewers who are free. Whoever starts a step keeps it. A step nobody can take that day waits, **and the engine writes down why**.

That record of waiting is the product. "Thu 7 Jan" is only a date. "Maya only, and Maya is out Wednesday" is something a lead can act on.

For a rush request it then tries the places the request could go and offers a short list:

1. **At the top**, because that's what people ask for.
2. **The highest place where nobody newly misses a promise.**
3. **The fairest place**, ranked by fewest promises missed (the rush's own included), then fewest other requests newly late, then fewest that might be, then fewest days late, then the higher place.
4. **Not now.**

Offers with the same result become one card.

## What happens when a lead accepts

```mermaid
sequenceDiagram
  participant L as Desk lead
  participant A as Honest Queue
  participant E as Engine
  participant D as Forge SQL
  participant J as Jira
  L->>A: Compare offers
  A->>J: What's open now? Is this person allowed?
  A->>E: Work out each place
  E-->>L: Who moves, who breaks, and why
  L->>A: Accept third place, with a reason
  A->>J: Read again. Has anything changed?
  alt something changed since the comparison
    A-->>L: "This changed since you looked", with the new trade-off
  else nothing changed
    A->>D: One insert: order, decision, reason, everyone it moved
    A-->>L: The record
    A->>J: In the background: a note on each moved request
  end
```

If the background notes are interrupted, a daily job finishes what's still owed. A failed note never undoes a decision.

## The decisions that shaped it

**The app owns the queue order.** A Jira Service Management queue is a saved filter, with no way to reorder it. So we keep an exact, versioned order ourselves, and a new request arrives "waiting for a place". That moment is the rush decision.

**A decision is one database insert.** We tested Forge SQL on a real site before trusting it. `BEGIN` and `ROLLBACK` are accepted and do nothing, and two statements in one call are refused. So there are no transactions to lean on. Instead, a decision is one row in a list that is only ever added to, holding the new order, the decision and everyone it moved. The row number is unique, so two leads can't both win. In our tests, eight competing writes gave one winner, and a function killed straight after the insert still left a whole decision that the next read picked up.

**Fixed rules decide; AI proposes.** The same inputs must always give the same dates, a second comparison should cost nothing, and the app has to work with Rovo switched off. So AI can suggest steps, explain and draft, and a person confirms.

**One set of tools for Rovo and MCP.** Each tool is declared once and offered to both. The five that outside agents can use are read-only. Accepting an offer is not a tool, for anyone.

**The record goes where people look.** The full decision lives in the app's storage. Each moved request also gets an internal note and a searchable marker, so agents find it without opening Honest Queue.

**The sample desk's clock is frozen.** It is always Monday 4 January 2027 there, so the guide, the video and your screen agree on any day. Real desks use the real date in their own time zone.

**Atlassian's own components on every screen.** It looks and behaves like Jira because it's built from the same parts. The one exception is the drag preview, which UI Kit can't do, so it runs in a small frame, with the table and its keyboard buttons still the default.

## Speed

A desk of 200 open requests is the most one desk plans. Measured on a laptop, through the real services with a stand-in for Jira and the database:

| Action | Time |
|---|---|
| Compare 3 places | 0.64 s |
| Compare 6 places | 0.73 s |
| Accept, with 133 requests moving | 0.51 s |

On a real site, with the 18-request sample desk, comparing took 0.88 s and accepting 1.64 s. We haven't timed a 200-request desk on a live site. The test behind the first table fails if a comparison reaches 5 s: `npm test -- desk-200`.

## Forge modules used

`jiraServiceManagement:queuePage`, `jiraServiceManagement:portalRequestDetailPanel`, `jira:issuePanel`, `jira:adminPage`, `jira:dashboardGadget`, `jira:entityProperty`, `rovo:agent`, `rovo:skill`, `rovo:mcp`, `action`, `automation:actionProvider`, `trigger`, `scheduledTrigger`, `consumer`, `sql`.

The full list, with every permission, is in [`app/manifest.yml`](../app/manifest.yml), and a test fails if it changes by accident.
