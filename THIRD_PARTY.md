# Third-party notices

Read from `app/package.json` and the installed packages' own `package.json` files on 21 Dec 2026. Honest
Queue copies no third-party source into this repository; the packages below are installed by npm and
bundled by Forge at deploy.

## Runtime dependencies (bundled into the app)

| Package | Version | Licence |
|---|---|---|
| `@forge/api` | 8.6.0 | Atlassian Developer Terms (`LICENSE.txt` in the package) |
| `@forge/bridge` | 7.5.0-next.7 | Atlassian Developer Terms |
| `@forge/events` | 3.0.12 | Atlassian Developer Terms |
| `@forge/react` | 12.6.1-next.2 | Atlassian Developer Terms |
| `@forge/resolver` | 2.0.2 | Atlassian Developer Terms |
| `@forge/sql` | 4.0.12 | Atlassian Developer Terms |
| `react` | 18.3.1 | MIT |

Their own dependencies, counted by licence: MIT (153 packages), Apache-2.0 (83, mostly `@atlaskit/*`
and ProseMirror), ISC (12), Atlassian Developer Terms (11 `@forge/*`), BSD-2-Clause (9), BSD-3-Clause
(2), 0BSD (1, `tslib`), Python-2.0 (1, `argparse`). Each package's licence text ships inside it under
`app/node_modules/`.

## Development only (not bundled)

TypeScript, ESLint and its TypeScript and React Hooks plugins, Vitest and its V8 coverage, esbuild,
`react-test-renderer`, `yaml`, and type packages for Node and React. Each is under its own licence (MIT,
Apache-2.0 or BSD).

## Other material

- `skills-open/honest-queue/`: the open skill for outside agents, under the MIT licence in that folder.
- `validation/honest-queue/`: reference schedulers and keyed test sets written for this project; set B
  was written blind by another lab's AI model for this project. No outside data set is used.
- The sample desk's companies and people (Globex, Umbrella, Maya and the rest) are invented.
- Forge, Jira, Jira Service Management, Rovo and Atlassian are trademarks of Atlassian. Honest Queue is
  not made or endorsed by Atlassian.
