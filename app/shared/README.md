# `shared/`: the contracts every part of the app builds against

Types, names and small pure helpers. Nothing here imports from `@forge/*` (a test checks). The screens, services, tools and tests all import from here, which is what keeps them saying the same thing.

| File | What it fixes |
|---|---|
| `result.ts` | The envelope `{ ok: true, data }` or `{ ok: false, error: { code, message, details? } }`, the error codes, and plain words for each |
| `scheduler.ts` | What the scheduler takes and returns: `DeskInput`, `Plan`, `Slot`, `Wait`, `Offer`, `OfferResult`, `Impact`, `Explanation`, and the five functions in `Scheduler` |
| `intake.ts` | The step parser's input and output, and proposals |
| `desk.ts` | The desk as the screens see it, the day grid, team and calendar, and `DeskEdit`: the one shape for every change to an input |
| `offers.ts` | **Compare to accept**: the preview, the accept request, the `STALE` payload, the decision record, the portal's view |
| `resolvers.ts` | Every resolver name with its request, response, typed errors and who may call it |
| `services.ts` | How the handlers reach the services: the `Caller` (from the platform's context, never the payload), a `ServiceTable` by resolver name, the `AccessCheck`. L4 exports these; L1 wires them in `src/handlers/` |
| `actions.ts` | The five tools: keys, inputs, replies, and the readers for their text inputs |
| `schema.ts` | The storage tables as data, with row types |
| `wording.ts`, `dates.ts` | One way to say a wait, a place in the queue and a date |
| `fakes/` | Stand-in services that answer every resolver and tool from memory |

## Calling a resolver

```ts
import type { Backend } from '../../shared';

const result = await backend.invoke('compareOffers', { requestId });
if (!result.ok) {
  if (result.error.code === 'STALE') { /* result.error.details is typed for this resolver */ }
  return;
}
result.data; // ComparePreview
```

On a site, `backend` wraps `invoke` from `@forge/bridge`. In tests and development screens it is the stand-in below. Screens depend on `Backend`, never on either one directly.

## The stand-in services

```ts
import { SAMPLE, createFakeBackend } from '../../shared/fakes';

const fake = createFakeBackend();            // a desk lead on the sample desk, frozen on Mon 4 Jan 2027
const preview = await fake.invoke('compareOffers', { requestId });
const reply = await fake.action('compare-offers', { requestKey: SAMPLE.rushKey });
```

The data is the real sample desk (`eval/fixtures/demo-desk/desk.json`), so what you see is what a judge sees. It keeps state: edits, reorders and accepted offers change the next answer.

| To see | Do |
|---|---|
| Success | Compare the request with key `SAMPLE.rushKey`, then accept an offer |
| `STALE` on accept, with the new comparison | `fake.control.otherLeadReorders()` or `fake.control.resolveInJira(id)` between compare and accept |
| `NO_PERMISSION` | `createFakeBackend({ role: 'agent' })`, then compare or accept. `'outsider'` can't view at all |
| `INCOMPLETE` | Compare the request with key `SAMPLE.incompleteKey` (it has no steps) |
| `SETTING_UP` | `createFakeBackend({ settingUp: true })` |
| `NOT_CONFIGURED` | `createFakeBackend({ role: 'admin', noDesk: true })`; `seedSampleDesk` then builds the desk step by step |
| The requester's portal view | `role: 'requester'`, `getPortalPromise` for `SAMPLE.globexKey` |
| `STALE` kinds on accept | `changed` (above, or `changePromiseInJira`, `reopenInJira`, `moveClock`), `already-decided` (two previews, accept both), `unavailable` (`resolveInJira` on the rush request) |
| `NOT_VISIBLE` | `fake.control.hideRequest(id)` |
| `TOO_LARGE` | `fake.control.setTooLarge(true)` |
| The record still being copied, or failed | `fake.control.stallMirror(id)` / `failMirror(id)` before accept; `releaseMirrors()` lets held writes through |
| A failed step of "Create sample desk" | `fake.control.failSeedStep('requests')` |
| Any other error | `fake.control.failNext('getDesk', 'FAILED')`, `fake.control.failNextTool('list-desk', 'FAILED')` |

The stand-in plans with `fakes/toy-scheduler.ts`. That is **not** the product's scheduler; the real one is `src/scheduler`. A test checks the two give the sample desk the same dates.

## Rules the contracts encode

- A request is named by its Jira issue ID in resolvers and by its key in tools and the portal.
- Dates are `YYYY-MM-DD` text. A step in a slot or a wait is the 0-based index into the request's steps.
- Every change to a desk moves its `revision` on by one. A preview names the revision, the Jira fingerprint and the date it was computed on; accept refuses if any of them moved.
- Accept is sent with a `retryId` made for one choice (preview, offer, reason) and kept until the server gives a definite answer. The same `retryId` with the same contents returns the first result; with different contents it is refused.
- One baseline everywhere: an offer's impacts are measured against today's saved desk, and those same impacts are what the decision records and who the record is copied to. With what-if edits, `rushCostGivenWhatIf` says what the rush alone costs. A preview made with what-if edits is a simulation only: `acceptOffer` refuses it with `SIMULATION_WORDS`, and a new decision's `inputEdits` is always `[]`. The calendar changes only through desk settings.
- A queue change that moves a date is never silent: `placeAtBottom` refuses it, and `reorderRequests` records it (with a reason when someone newly misses a promise).
- Edits are checked before they are saved or tried; one that would leave the desk unplannable is `INVALID_INPUT`.
- The portal shows the finish expected now, computed when it is read.
- A resolver that throws answers `FAILED`. Only a checked problem with the caller's input is `INVALID_INPUT`.
- Tools never accept an offer. `propose-steps` saves a proposal that a lead confirms in the request panel.
- "Bottom of the queue" and "not now" are not assumed to move nobody: with step owners, a request below can hold a reviewer one above needs. Ask the scheduler.
