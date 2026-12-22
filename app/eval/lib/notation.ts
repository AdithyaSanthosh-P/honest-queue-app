import type { TidyStep } from './tidy';

/**
 * The short way the test sets write a request's steps: `Legal[Ana]:2>Privacy:1`
 * means two days of Legal that only Ana can do, then one day of Privacy.
 */
const STEP = /^([^[\]:>]+?)(?:\[([^[\]:>]+)\])?:(\d+)$/;

export function parseSteps(text: string): TidyStep[] {
  return text.split('>').map((part) => {
    const match = STEP.exec(part.trim());
    if (!match) throw new Error(`Can't read the step "${part}" in "${text}"`);
    const step: TidyStep = { team: match[1].trim(), days: Number(match[3]) };
    if (match[2] !== undefined) step.reviewer = match[2].trim();
    return step;
  });
}

export function formatSteps(steps: readonly TidyStep[]): string {
  return steps
    .map((step) => `${step.team}${step.reviewer === undefined ? '' : `[${step.reviewer}]`}:${step.days}`)
    .join('>');
}
