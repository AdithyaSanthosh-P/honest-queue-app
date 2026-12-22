<div align="center">

# Honest Queue

### Say yes to the rush without breaking the promises you've already made.

A Jira Service Management app that shows a desk lead **whose promise breaks, and exactly why**, before they accept an urgent request.

[![CI](https://github.com/AdithyaSanthosh-P/honest-queue-app/actions/workflows/ci.yml/badge.svg)](https://github.com/AdithyaSanthosh-P/honest-queue-app/actions/workflows/ci.yml)

**[Watch the demo (4 min)](https://youtu.be/EldhEWNt5VI)** · **[Install it](#try-it)** · **[Try it in 15 minutes](docs/try-it.md)** · **[Devpost](https://devpost.com/software/honest-queue)**

</div>

> **This is a clean copy, not the whole history.** We built Honest Queue in a private working repo: **684 commits between 11 and 21 December 2026**. That repo is also full of planning notes, research and drafts, so for judging we published the app, its tests and its docs here as a fresh repo. The few commits you see are the publishing, not the work. [What was left out](#about-this-repo).

![Put the NDA first and Globex is late; put it third and every promise is kept](docs/images/compare.png)

## The problem

It's Monday. The CEO needs an NDA by Wednesday. You've already promised Wednesday to Globex.

Every legal, privacy, security and finance desk lives this. The person asking sees one deadline. The desk lead has to guess what "yes" does to everyone else's, and usually finds out on Thursday, from an unhappy customer.

A priority label can't answer the question that matters: **if I say yes to this, whose promise do I break?**

## The answer, in one look

| Where the NDA goes | NDA finishes | Globex finishes | Promises broken |
|---|---|---|---|
| First | Tuesday | **Thursday, a day late** | 1 |
| **Third** | Wednesday, on time | Tuesday, on time | **0** |

Same people, same week. The obvious choice, "put the CEO first", breaks a promise for nothing. Third place keeps every one. Honest Queue tried all 19 places to find it.

And it shows its working. Globex needs Legal, then Privacy. Only Maya can do its Privacy review, and Maya is off on Wednesday. So one day gained for the CEO costs Globex two:

![One handoff and one day off make Globex late](docs/images/why-globex-is-late.png)

## What a desk lead can do

- **Compare before saying yes.** See every request that would move, its old and new date, and which promises would break.
- **Open any late date to its reason.** Day by day, in plain words: who worked on it, who was busy, who was out.
- **Try a change safely.** What if Maya's day off moved to Friday? The preview answers without touching the calendar, and a preview can't be accepted.
- **Decide on the record.** Who approved it, why, what else was on the table, and everyone it moved. Each moved request gets the note.
- **Tell the customer before they ask.** A draft built only from that customer's own dates. The lead reviews and sends it.
- **Give customers the truth.** The portal shows the date promised and the date expected now, and nothing about anyone else.

![The decision, and everyone it moved](docs/images/record.png)

## Fixed rules set every date. AI only proposes. A person always decides.

No AI model works out a date anywhere in Honest Queue. One scheduling engine, written in plain TypeScript, answers every screen and every tool, so the same inputs always give the same dates.

AI does what it's good at: suggesting review steps from messy text, explaining an answer, drafting a message. It has no way to accept an offer. Ask it to, and it says no:

<img src="docs/images/rovo-refuses.png" alt="Asked to accept an offer, the Rovo agent refuses and says only a desk lead can approve" width="640">

## The same answer for outside agents, over Atlassian MCP

Connect Claude Code, or any MCP client, and ask *"where can this NDA go, and whose promise breaks?"* You get the engine's calculated answer, not a model's guess.

| Tool | What it answers |
|---|---|
| `list-desk` | What's in the queue, what's promised, what's late |
| `compare-offers` | Each place a rush could go, who moves, and who breaks a promise |
| `explain-date` | Day by day, who works on a request or why it waits |
| `get-decision` | Who approved it, when, why, and what moved |
| `promise-stats` | Promises kept over 12 weeks, what's at risk, how loaded each reviewer is |

**An agent can ask anything and change nothing.** No tool can accept an offer, place a request, reorder the queue or move a date. Every answer follows the signed-in person's own Jira permissions, so a request they can't open stays unnamed.

We also wrote an open skill that teaches any agent how to handle a rush request properly: **[`skills-open/honest-queue/skill.md`](skills-open/honest-queue/skill.md)**, free to reuse under the MIT licence.

## Don't take our word for it

A tool that promises dates has to be right. Clone this repo and check: every line below runs on your machine, with no Atlassian account.

![3,468 of 3,468 dates match the reference schedulers](docs/images/tests.png)

| What we checked | Result | Run it (in `app/`) |
|---|---|---|
| Finish dates on three test desks with answer keys, one written blind by another lab's AI model under its own rules | **249 of 249** exact | `npm run eval` |
| Dates against separately written Python schedulers, on 150 random desks and three rule sets | **3,468 of 3,468** exact | `npm run eval` |
| Who becomes late, under every option | **9 of 9** | `npm run eval` |
| The demo's story: every date in the video | **4 of 4** | `npm run eval` |
| Automated tests in this copy (our private repo has 1,802; the other 54 check documents we left out) | **1,748** passing | `npm test` |
| Test coverage of the engine and the step reader | over 90%, or the build fails | `npm run coverage` |

```
cd app
npm ci
npm test
npm run eval
```

**And where it's weaker, we say so.** Reading review steps out of free text is hard. On four sets of requests written blind by another AI model, our reader got 34 of 48 right or flagged them for the lead, and got 14 confidently wrong. That's exactly why a desk lead confirms every suggestion before it counts. More on what the dates assume: [`app/eval/README.md`](app/eval/README.md).

## Built to be trusted

- **"Accept" can't half-happen.** Forge SQL takes `BEGIN` and `ROLLBACK` without an error, and does nothing with them. So a decision is one single insert: it exists whole or not at all. We fired eight competing writes at once and exactly one won.
- **Nobody overwrites anybody.** If the desk changed while you were deciding, you see the new trade-off instead of silently saving the old one.
- **Customers never see each other.** Drafts are checked on the server for other requests, reviewer names and dates the plan never gave, and Send stays blocked until they're gone. Then a person reads it.
- **Nothing leaves Atlassian.** No outside servers, no outside network calls. Atlassian labels it **Runs on Atlassian**.

How it all fits together: **[Architecture](docs/architecture.md)** · **[Security and privacy](docs/security.md)**

## One engine, everywhere the desk already works

| Where | What it does there |
|---|---|
| Jira Service Management queue | The desk's real order, each reviewer's day, and dragging with every date shown live |
| Request panel | Compare, explain, preview, accept, message the customer |
| Customer portal | The customer's own dates, and dates they can ask for that break nobody else's promise |
| Dashboard and Jira gadget | Promises kept, workload, what's at risk |
| Jira Automation | "Check promise impact" as a step in any rule |
| Rovo | An agent with seven actions, and a reusable skill |
| Atlassian MCP | Five read-only tools for outside agents |

## Try it

**[Install Honest Queue on your Jira site](https://developer.atlassian.com/console/install/fd1487dd-d25e-4426-9c83-0f8f9d0b618a?signature=AYABeBc9NfSqCUzB8%2BBdQ%2Bs01k8AAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBQfXg1d%2FeK1ZR2hNBHn2qIAAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDF1IZhIqLPO1UW6C5QIBEIA77rN7tUJrJ9vOQ7K%2Fq97qeUCerMoaSTtDa7bStINErQDmrzt3E%2FVxcjvmV%2FhFbxyaEz%2FrHI9wFXnMjCgAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgENcxGqnt%2FeYJ2XgxYe3NHuAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMBgblo5hZvVkNLZ1eAgEQgDtqYAppa2LlQoRGh1Qs2vQ9BbHcpW2hlchHOtef4lOUpIsQacv4yrOxL29Xe8JigyrgR%2BEb4cUWxutmdwAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAWi7n6KbaZZN9l8gzSw9U4YAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAz9gx65aSgNnj%2FAXDACARCAOwkMhgJ%2BNxBOeuhruQgoepjy97sx1y1h%2Ff2BdFBLIaIGVF%2FAVJk5dKc51CcLJ7VfJDTmOZld8waC8JEPAgAAAAAMAAAQAAAAAAAAAAAAAAAAAPnNQnGiDZQMdKHr8cfwBFj%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADLP2ngxGK7CaKJ%2Ftuo%2FYFCED5oYowFk8W1RFKsl3xxexS%2Fx5Y7W6%2FUzPQXR0Pmbw2bTcvfmKYm9zvanFp%2Bl5wHJrxI%3D&product=jira)**

You need Jira Service Management and a site admin account. One click builds a complete sample desk in about two minutes, with its clock frozen so every date matches our guide and video on any day.

Then follow **[Try it in 15 minutes](docs/try-it.md)**.

## What it doesn't do yet

- A working day is one whole slot, and review steps run one after another. Half days and parallel reviews are next.
- One desk per service space, with up to 200 open requests.
- Dates are the earliest finish in this queue order, from what the desk has recorded. They're as good as the steps and days off you give it.

## About this repo

| | |
|---|---|
| **Copied unchanged** | The app's own code in `app/src/`, `app/shared/` and `app/manifest.yml`, from the last commit behind the live version |
| **Left out** | Planning notes, research, internal reviews, submission drafts, coding-assistant setup, and the tests that only check those documents |
| **Written or tidied for this copy** | This README, the guides in `docs/`, the licence, the CI file, and small edits to notes and two test files |
| **You'll notice** | Some code comments mention files like `docs/spikes/T-005.md` or a review by name. Those live in the private repo; we left the comments in, because they say why the code is the way it is |

| Folder | What's in it |
|---|---|
| [`app/`](app) | The Forge app, its tests and its accuracy checks |
| [`docs/`](docs) | Try it, architecture, security |
| [`skills-open/`](skills-open/honest-queue) | The open MCP skill (MIT) |
| [`validation/`](validation/honest-queue) | The reference Python scheduler and the three test desks with their answer keys |

**How we built it:** Claude Code wrote most of the code, tests and docs with us, and OpenAI Codex reviewed it independently.

**Team:** Adithya Santhosh, Jaivarshan V, Avaram Mahmood. Built for Codegeist 2026, Apps for Business Teams.

**Licence:** all rights reserved, shared so you can read it and run its tests ([LICENSE](LICENSE)). The open skill is MIT. Third-party packages: [THIRD_PARTY.md](THIRD_PARTY.md). The companies and people in the sample desk are invented. Honest Queue is not made or endorsed by Atlassian.
