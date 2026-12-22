/**
 * The front-end kit (plan T-301): what every Honest Queue screen is built from.
 *
 *  - `backend.ts`, `BackendContext.tsx`, `useResolver.ts`: reaching the resolvers. Screens get a
 *    `Backend` from `BackendProvider` and never touch `@forge/bridge`; `forge.ts` builds the real
 *    one, and tests use the stand-in services from `shared/fakes`.
 *  - `states.tsx`: every state in architecture §9, worded per surface, and `ResultView`.
 *  - `dates.tsx`, `words.ts`: dates, badges and the frozen-clock banner, in one wording.
 *  - `rovo.tsx`: the "Ask Rovo" button, shown only when Rovo is on.
 *
 * `forge.ts` is not re-exported here, so importing the kit never loads the bridge.
 */
export { createBridgeBackend, UNREACHABLE_MESSAGE, UNREADABLE_MESSAGE, type InvokeFunction } from './backend';
export { BackendProvider, useBackend } from './BackendContext';
export { SETUP_TOO_LONG_MESSAGE, useResolver, type Loadable } from './useResolver';
export { useTypedText, type TypedText } from './typedText';
export {
  EmptyMessage,
  EMPTY_WORDS,
  ErrorState,
  Announce,
  Loading,
  LOADING_WORDS,
  NO_PERMISSION_WORDS,
  NOT_CONFIGURED_WORDS,
  PORTAL_PROBLEM_WORDS,
  ResultView,
  SETTING_UP_WORDS,
  type Surface,
} from './states';
export { ClockBanner, clockBannerWords, DateBadges, dateBadgeElements, DateBasis, FinishDate } from './dates';
export {
  dateBadges,
  finishWords,
  formatDayWithYear,
  moveWords,
  noDateReason,
  promisedWords,
  requestInSentence,
  requestShort,
  requestText,
  rowDateFacts,
  type Badge,
  type DateFacts,
  type MoveFacts,
} from './words';
export { AskRovoButton, ROVO_DID_NOT_OPEN, useRovoEnabled } from './rovo';
