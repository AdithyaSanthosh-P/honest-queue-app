/**
 * The step parser: fixed rules that read review steps out of a request's text.
 * Its types live in `shared/intake.ts`. Nothing here imports from `@forge/*`.
 */
export { MAX_STEP_DAYS, MAX_TEXT_LENGTH, parseSteps } from './parse';
