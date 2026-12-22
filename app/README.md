# Honest Queue: the Forge app

What it is and why it matters: [the main README](../README.md). How it is built: [docs/architecture.md](../docs/architecture.md).

```
npm ci
npm test            # every test
npm run eval        # the accuracy table, measured fresh
npm run coverage    # scheduler and step parser; fails under 90%
npm run typecheck
npm run lint
```

| Folder | What is in it |
|---|---|
| `src/scheduler/` | The engine that sets every date. Plain TypeScript, no AI, no platform calls |
| `src/intake/parser/` | Reads review steps out of a request's text, by fixed rules |
| `src/services/` | Offers, decisions, customer messages, access checks, the sample desk |
| `src/handlers/` | Thin entry points: screens, Rovo and MCP tools, Automation, events, queue jobs |
| `src/frontend/`, `src/frame/` | Every screen, in Atlassian's UI Kit, and the drag preview |
| `src/store/`, `src/jira/` | Forge SQL and Jira's APIs |
| `shared/` | The types and wording every part agrees on |
| `rovo/` | The agent's instructions, its skill, and transcripts of real conversations |
| `eval/` | Test desks with answer keys, and how the accuracy numbers are measured |
| `test/` | Tests across the whole app, including the judge's path end to end |
