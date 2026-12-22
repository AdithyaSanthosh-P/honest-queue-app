import type { SchedulerErrorCode } from '../../shared/scheduler';

/**
 * Thrown when inputs are malformed (a date that isn't a date, a step for a team
 * the desk doesn't have). Inputs that are merely incomplete never throw: the
 * request gets no date and the plan says what is missing.
 * `code` is stable; `message` is plain words.
 */
export class SchedulerError extends Error {
  readonly code: SchedulerErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(code: SchedulerErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SchedulerError';
    this.code = code;
    this.details = details;
  }
}
