# Security and privacy

A tool that reorders a legal desk's work sees sensitive things. These are the rules it follows, and where each one stops.

## The short version

- **Nothing leaves Atlassian.** The app declares no outside network access, so Forge blocks any. Its data sits in Forge SQL on Atlassian's platform.
- **Only a desk lead can decide.** Nobody else can accept an offer or change the order. No agent, tool or automation rule can.
- **You see only what Jira lets you see.** Jira's own permissions, issue security included, are checked for each request. One you can't open appears with no key and no title.
- **If a check can't be made, the answer is no.** When Jira doesn't answer, access is refused.
- **Customers see only their own request.** The portal has its own back end, which knows how to do nothing else.

## Who can do what

| Person | Can | Can't |
|---|---|---|
| Customer | See their own promised and expected dates; if they raised the request, ask for another date the plan can keep | See any other request, reviewer or reason |
| Agent on the desk | See the queue, compare, open reasons | Accept, reorder or edit the desk |
| Desk lead | Everything above, plus accept, reorder, edit steps and days off, message customers | See requests Jira hides from them |
| Jira admin | Create and remove the sample desk | |
| Rovo agent | Read; save a proposal or a draft for a lead to review | Accept, place, reorder, change a date, send anything |
| Outside agent over MCP | Read, as the person who signed in | Everything else |

One detail, for completeness: if nobody has opened a desk yet, the first `list-desk` call reads its requests from Jira and saves them, exactly as opening the queue page does.

## Messages to customers

A message to one customer must never reveal another. So:

1. The draft is built only from that customer's own dates and the kind of reason ("a deal or contract deadline"), never the lead's own words.
2. Every save and every send is checked on the server for other requests, reviewers' names, the lead's written reason, and dates the plan didn't give. Look-alike letters are caught too.
3. **Send** stays blocked until the problems are gone, and the lead reads it before it goes.

A text check can be fooled by a clever rewording. That's why the last check is a person.

## What it stores

| What | Personal details in it |
|---|---|
| The desk, its reviewers and days off | Names, and Atlassian account IDs where linked |
| Requests and steps | Key, title, promised date, and sometimes the short quote a step was read from. Never the description |
| Decisions | Who approved, when, their reason, and which requests moved |
| Customer messages | The draft, the text sent, and who sent it |
| Dates picked in the portal | The customer's account ID and their choice |

On each moved request in Jira it writes one internal note and one small marker (IDs, the date and the kind of reason). Logs hold names of actions, timings and error types, not request text or reasons. An event log line can hold a request's internal number.

## Permissions it asks for

| Permission | Why |
|---|---|
| `read:jira-work` | Read the desk's requests and check who can open them |
| `write:jira-work` | Write the note and marker; label, date and remove sample requests |
| `read:jira-user` | Show names, and pick reviewers and leads |
| `read:servicedesk-request` | Read queues, and check a customer can see their own request |
| `write:servicedesk-request` | Post the lead's message; create sample requests |
| `manage:jira-configuration` | Create the sample desk's own service space. Used only after checking the person is a Jira admin. The app never deletes a space |
| `storage:app` | Forge storage. The app keeps its data in Forge SQL, whose docs name no permission, so this one may not be needed. We kept it because we hadn't tested without it |

## Where the protection stops

- What's already written in Jira stays under Jira's permissions. Tightening a request's security later doesn't take back a note.
- Counts can include requests you can't open ("4 others move"), without naming them.
- MCP access is off until a site admin turns it on. Once on, the outside client you connect receives the answers to the questions you ask it.

Found something? Please open an issue on this repo without including any private data.
