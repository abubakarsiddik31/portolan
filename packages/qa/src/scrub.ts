import { redactText, redactValues } from "./fixtures.js";
import type { CaseResult, StepEvent } from "./runner.js";

/**
 * Scrub resolved secrets from the free-text fields of a result.
 *
 * Structural fields (`case_id`, `status`, `fail_code`, an event's `kind`) are
 * left alone: a short secret such as `admin` must not rewrite a case id or a
 * status the store and `verify` read back.
 */
export function scrubResult(result: CaseResult, secrets: Set<string>): CaseResult {
  if (secrets.size === 0) return result;
  const scrub = (value: unknown): unknown => redactValues(value, [], secrets);

  return {
    ...result,
    ...(result.fail_reason !== undefined
      ? { fail_reason: redactText(result.fail_reason, [], secrets) }
      : {}),
    ...(result.expected !== undefined ? { expected: scrub(result.expected) } : {}),
    ...(result.actual !== undefined ? { actual: scrub(result.actual) } : {}),
    ...(result.events !== undefined
      ? { events: result.events.map((event) => scrubEvent(event, secrets)) }
      : {}),
  };
}

export function scrubEvent(event: StepEvent, secrets: Set<string>): StepEvent {
  return event.detail === undefined
    ? event
    : { ...event, detail: redactValues(event.detail, [], secrets) };
}
