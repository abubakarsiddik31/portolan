import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { EvidenceMode } from "../config.js";
import { QaError, type QaErrorCode } from "../errors.js";
import { caseNames, redactValues } from "../fixtures.js";
import type { CaseResult, RunInput, StepEvent } from "../runner.js";
import { scrubEvent, scrubResult } from "../scrub.js";
import {
  type HttpCheck,
  type HttpStep,
  isHttpCheck,
  isHttpStep,
  isMutating,
  type QaCase,
  type QaStep,
  requestMutates,
} from "../spec.js";
import { authHeaders } from "./auth.js";
import { describeResponse, evaluateHttpCheck } from "./checks.js";
import { type HttpResult, sendRequest } from "./client.js";
import { getPath } from "./json.js";
import { newUniqueBase, resolveTemplate, type TemplateState } from "./template.js";

/** One request and its response, kept for the evidence folder. */
type Exchange = {
  phase: "setup" | "step" | "teardown";
  index: number;
  request: {
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: string;
  };
  response: {
    status: number;
    headers: Record<string, string>;
    body: string;
    truncated: boolean;
    ms: number;
    ttfb_ms: number;
    /** The first events of a stream, with when each arrived. */
    events?: { name: string; data: string; at: number }[];
  };
};

const EVIDENCE_EVENTS = 200;

/** Evidence keeps this much of a body. The runner never stores a whole response. */
const EVIDENCE_BODY = 16_384;

class Failure extends Error {
  constructor(
    readonly code: QaErrorCode,
    message: string,
    readonly step: number | undefined,
    readonly expected?: unknown,
    readonly actual?: unknown,
  ) {
    super(message);
    this.name = "Failure";
  }
}

/**
 * Run one http case: its requests in order, each step's checks as it goes, the
 * case's checks on the last response, and the teardown whether or not the rest
 * passed. There is no browser and no model in this path.
 *
 * A request step, teardown included, must return 2xx unless a `status` check
 * says otherwise. A sign-in that returns 401 cannot pass silently, and a cleanup
 * that returns 500 is reported instead of leaving data behind unnoticed.
 */
export async function runHttpCase(
  spec: QaCase,
  attempt: number,
  input: RunInput,
  evidenceMode: EvidenceMode,
): Promise<CaseResult> {
  const now = input.now ?? (() => new Date());
  const started = now().getTime();
  const events: StepEvent[] = [];
  const exchanges: Exchange[] = [];
  const secrets = input.secretValues ?? new Set<string>();
  const redact = input.redact ?? [];
  const state: TemplateState = {
    context: {
      fixtures: input.fixtures ?? {},
      env: input.env ?? process.env,
      redact,
      secrets,
    },
    saved: new Map(),
    uniqueBase: newUniqueBase(),
  };

  let last: HttpResult | undefined;
  let failure: Failure | undefined;

  // A teardown step may skip only for a value some earlier step promised to save; a
  // typo in `${save.x}` must fail, not leave data behind unnoticed.
  const declared = new Set(
    [...spec.setup, ...spec.steps].flatMap((step) =>
      isHttpStep(step) ? Object.keys(step.save ?? {}) : [],
    ),
  );

  const run = async (
    phase: "setup" | "step" | "teardown",
    steps: QaStep[],
    stopOnFailure: boolean,
  ): Promise<Failure[]> => {
    const failures: Failure[] = [];

    for (const [index, raw] of steps.entries()) {
      if (!isHttpStep(raw)) continue;
      const stepStarted = now().getTime();
      const needsStatus = !hasStatusCheck(raw, spec, phase, index);

      try {
        const context: RequestContext = {
          step: raw,
          spec,
          input,
          state,
          secrets,
          phase,
          index,
          exchanges,
          requireSuccess: needsStatus,
        };
        const response =
          raw.samples === undefined
            ? await executeRequest(context)
            : await executeSampled(context, raw.samples);
        if (phase === "step") last = response;
        events.push({
          at: now().toISOString(),
          phase,
          index,
          kind: `http:${raw.request.method}`,
          ok: true,
          ms: now().getTime() - stepStarted,
          detail: { path: raw.request.path, status: response.status },
        });
      } catch (error) {
        // A cleanup step for something that was never created has nothing to clean.
        if (
          phase === "teardown" &&
          error instanceof QaError &&
          error.code === "invalid_request" &&
          typeof error.details?.missing === "string" &&
          declared.has(error.details.missing)
        ) {
          events.push({
            at: now().toISOString(),
            phase,
            index,
            kind: `http:${raw.request.method}`,
            ok: true,
            ms: now().getTime() - stepStarted,
            detail: { path: raw.request.path, skipped: "nothing to clean up" },
          });
          continue;
        }

        const typed = toFailure(error, index);
        events.push({
          at: now().toISOString(),
          phase,
          index,
          kind: `http:${raw.request.method}`,
          ok: false,
          code: typed.code,
          ms: now().getTime() - stepStarted,
          detail: { path: raw.request.path, reason: typed.message },
        });
        failures.push(typed);
        if (stopOnFailure) return failures;
      }
    }

    return failures;
  };

  const setupFailures = await run("setup", spec.setup, true);
  failure = setupFailures[0];

  if (failure === undefined) {
    failure = (await run("step", spec.steps, true))[0];
  }

  if (failure === undefined && last !== undefined) {
    for (const [offset, check] of spec.expect.entries()) {
      if (!isHttpCheck(check)) continue;
      let outcome: ReturnType<typeof evaluateHttpCheck>;
      try {
        outcome = evaluateHttpCheck(resolveCheck(check as HttpCheck, state), last);
      } catch (error) {
        // A bad placeholder in a check fails this case; teardown and the rest of the run go on.
        failure = toFailure(error, spec.steps.length + offset);
        break;
      }
      events.push({
        at: now().toISOString(),
        phase: "check",
        index: offset,
        kind: `check:${Object.keys(check)[0] ?? "unknown"}`,
        ok: outcome.ok,
      });
      if (!outcome.ok) {
        failure =
          "status" in check && unauthenticated(check.status, last)
            ? rejectedCredential(input, spec.steps.length + offset, last, outcome.expected)
            : new Failure(
                "assertion_failed",
                outcome.message,
                spec.steps.length + offset,
                outcome.expected,
                outcome.actual,
              );
        break;
      }
    }
  }

  // Teardown removes what the case created. It runs after a failure too, and
  // one failing step does not skip the rest.
  const teardownFailures = await run("teardown", spec.teardown ?? [], false);

  const finished = (): number => now().getTime() - started;
  let result: CaseResult;

  if (failure !== undefined) {
    result = failedResult(spec, attempt, finished(), failure, events);
  } else if (teardownFailures.length > 0) {
    const first = teardownFailures[0] as Failure;
    result = failedResult(
      spec,
      attempt,
      finished(),
      new Failure(
        "op_failed",
        `the case passed but teardown failed, so it may have left data behind: ${first.message}`,
        undefined,
      ),
      events,
    );
  } else {
    result = {
      case_id: spec.id,
      status: "pass",
      attempt,
      duration_ms: finished(),
      events,
    };
  }

  if (
    input.evidenceRoot !== undefined &&
    evidenceMode !== "none" &&
    (result.status !== "pass" || evidenceMode === "all")
  ) {
    const dir = writeHttpEvidence({ spec, result, exchanges, input, secrets });
    if (dir !== undefined) result.evidence_dir = dir;
  }

  return result;
}

type RequestContext = {
  step: HttpStep;
  spec: QaCase;
  input: RunInput;
  state: TemplateState;
  secrets: Set<string>;
  phase: "setup" | "step" | "teardown";
  index: number;
  exchanges: Exchange[];
  /** The step names no status check, so it must return 2xx. */
  requireSuccess: boolean;
};

async function executeRequest(context: RequestContext): Promise<HttpResult> {
  const { step, spec, input, state, secrets } = context;
  const request = step.request;
  const method = request.method;
  const mutating = requestMutates(request);

  if (mutating && spec.effect === "read") {
    throw new QaError(
      "precondition_failed",
      `${method} changes server state but the case says effect: read`,
    );
  }
  if (mutating && input.environment !== undefined && !input.environment.writes) {
    throw new QaError(
      "precondition_failed",
      `environment "${input.environment.name}" is read-only and ${method} changes server state`,
    );
  }
  if (mutating && spec.effect === "irreversible" && step.confirm !== true) {
    throw new QaError(
      "precondition_failed",
      `${method} ${request.path} is irreversible; the step needs confirm: true`,
    );
  }
  if (
    (method === "GET" || method === "HEAD") &&
    (request.body !== undefined || request.form !== undefined)
  ) {
    throw new QaError("invalid_request", `${method} cannot carry a body`);
  }

  // A secret may not appear in a URL: it would leave the machine and be
  // echoed back in a failure.
  const path = String(resolveTemplate(request.path, state, { allowEnv: false }));
  const query = resolveTemplate(request.query ?? {}, state, { allowEnv: false }) as Record<
    string,
    unknown
  >;
  const url = buildUrl(input, path, query);

  // `safe: true` says a POST only reads. On a read-only environment that claim is the
  // operator's to make, not the case author's.
  if (
    isMutating(method) &&
    request.safe === true &&
    input.environment !== undefined &&
    !input.environment.writes &&
    !vouchedSafe(input.environment.safeRequests, method, path)
  ) {
    throw new QaError(
      "precondition_failed",
      `environment "${input.environment.name}" is read-only and ${method} ${path} is only declared safe by the case; list "${method} ${path}" under safeRequests for the environment in .portolan/config.json if it only reads`,
    );
  }

  const headers: Record<string, string> = {
    accept: "application/json, */*;q=0.5",
    ...credentialHeaders(request.auth, input, secrets),
  };
  const custom = resolveTemplate(request.headers ?? {}, state, { allowEnv: true }) as Record<
    string,
    unknown
  >;
  for (const [name, value] of Object.entries(custom)) headers[name.toLowerCase()] = String(value);

  if (step.idempotency_key !== undefined) {
    headers["idempotency-key"] = String(
      resolveTemplate(step.idempotency_key, state, { allowEnv: false }),
    );
  }

  let body: string | undefined;
  if (request.body !== undefined) {
    body = JSON.stringify(resolveTemplate(request.body, state, { allowEnv: true }));
    headers["content-type"] ??= "application/json";
  } else if (request.form !== undefined) {
    const form = resolveTemplate(request.form, state, { allowEnv: true }) as Record<
      string,
      unknown
    >;
    body = new URLSearchParams(
      Object.entries(form).map(([key, value]): [string, string] => [key, String(value)]),
    ).toString();
    headers["content-type"] ??= "application/x-www-form-urlencoded";
  }

  const response = await sendRequest({
    method,
    url: url.toString(),
    headers,
    ...(body !== undefined ? { body } : {}),
    timeoutMs: step.timeout_ms ?? input.timeoutMs ?? 15_000,
    mutating,
    ...(request.stream !== undefined ? { stream: request.stream } : {}),
  });

  context.exchanges.push({
    phase: context.phase,
    index: context.index,
    request: { method, url: url.toString(), headers, ...(body !== undefined ? { body } : {}) },
    response: {
      status: response.status,
      headers: response.headers,
      body: response.bodyText.slice(0, EVIDENCE_BODY),
      truncated: response.truncated || response.bodyText.length > EVIDENCE_BODY,
      ms: Math.round(response.ms),
      ttfb_ms: Math.round(response.ttfbMs),
      ...(response.stream !== undefined
        ? {
            events: response.stream.events.slice(0, EVIDENCE_EVENTS).map((event) => ({
              name: event.name,
              data: event.data.slice(0, 500),
              at: Math.round(event.at),
            })),
          }
        : {}),
    },
  });

  // A failed check must not leave what the step created without a name: save what
  // can be saved first, so teardown can still remove it.
  let failure: Failure | undefined;
  try {
    failure = firstFailure(context, response, path, method);
  } catch (error) {
    failure = toFailure(error, context.index);
  }
  if (failure !== undefined) {
    saveValues(step, response, state, secrets, context.index, { lenient: true });
    throw failure;
  }

  saveValues(step, response, state, secrets, context.index, { lenient: false });
  return response;
}

/** The first check that fails on a response, or the 2xx rule when the step names no status. */
function firstFailure(
  context: RequestContext,
  response: HttpResult,
  path: string,
  method: string,
): Failure | undefined {
  for (const check of context.step.expect ?? []) {
    const outcome = evaluateHttpCheck(resolveCheck(check, context.state), response);
    if (!outcome.ok) {
      if ("status" in check && unauthenticated(check.status, response)) {
        return rejectedCredential(context.input, context.index, response, outcome.expected);
      }
      return new Failure(
        "assertion_failed",
        outcome.message,
        context.index,
        outcome.expected,
        outcome.actual,
      );
    }
  }

  if (context.requireSuccess && (response.status < 200 || response.status >= 300)) {
    if (response.status === 401)
      return rejectedCredential(context.input, context.index, response, "2xx");
    return new Failure(
      "assertion_failed",
      `${method} ${path} returned ${response.status}; a request with no status check must return 2xx`,
      context.index,
      "2xx",
      describeResponse(response),
    );
  }

  return undefined;
}

/** A 401 the check did not ask for: the credential was rejected, not the behaviour under test. */
function unauthenticated(want: number | number[] | string, response: HttpResult): boolean {
  if (response.status !== 401) return false;
  return !(Array.isArray(want) ? want.includes(401) : want === 401 || want === "4xx");
}

/**
 * Report a 401 as a credential problem. Counting it as an assertion failure would make a
 * missing or expired token look like an API bug, and counting it as a rejection would let
 * an invalid-input case pass without ever reaching validation.
 */
function rejectedCredential(
  input: RunInput,
  index: number,
  response: HttpResult,
  expected: unknown,
): Failure {
  const profile = input.environment?.profile;
  return new Failure(
    "auth_missing",
    `the API answered 401, so the credential${profile === undefined ? "" : ` for profile "${profile}"`} was missing, wrong or expired; this case did not reach the behaviour it tests`,
    index,
    expected,
    describeResponse(response),
  );
}

/**
 * Send the same request `samples` times and judge the pass rate, for an endpoint
 * whose output varies. A sample fails on a failed check or a timeout; anything that
 * says the harness or the target is broken (a refused connection, missing
 * credentials) ends the step at once, because more samples would not help.
 */
async function executeSampled(context: RequestContext, samples: number): Promise<HttpResult> {
  const needed = context.step.min_pass_rate ?? 1;
  const failures: { sample: number; reason: string; expected?: unknown; actual?: unknown }[] = [];
  let last: HttpResult | undefined;

  for (let sample = 1; sample <= samples; sample += 1) {
    try {
      last = await executeRequest(context);
    } catch (error) {
      if (error instanceof Failure && error.code === "auth_missing") throw error;
      const failed =
        error instanceof Failure || (error instanceof QaError && error.code === "timeout");
      if (!failed) throw error;
      failures.push({
        sample,
        reason: error.message,
        ...(error instanceof Failure ? { expected: error.expected, actual: error.actual } : {}),
      });
    }
  }

  const passed = samples - failures.length;
  const rate = passed / samples;
  if (last !== undefined && rate >= needed) return last;

  const percent = (value: number): string => `${Math.round(value * 100)}%`;
  throw new Failure(
    "assertion_failed",
    `${passed}/${samples} samples passed (${percent(rate)}), below the required ${percent(needed)}; ${failures
      .slice(0, 3)
      .map((item) => `sample ${item.sample}: ${item.reason}`)
      .join("; ")}`,
    context.index,
    { min_pass_rate: needed },
    { passed, samples, failures: failures.slice(0, 5) },
  );
}

/**
 * Fill placeholders in the values a check compares against, so a step can check
 * that a response echoes what an earlier step saved. A schema is left alone: its
 * keywords are not values, and a regex there must not be read as a placeholder.
 */
function resolveCheck(check: HttpCheck, state: TemplateState): HttpCheck {
  if ("json" in check || "header" in check) {
    return resolveTemplate(check, state, { allowEnv: false }) as HttpCheck;
  }
  return check;
}

function saveValues(
  step: HttpStep,
  response: HttpResult,
  state: TemplateState,
  secrets: Set<string>,
  index: number,
  options: { lenient: boolean },
): void {
  const redact = state.context.redact.map((token) => token.toLowerCase());

  for (const [name, path] of Object.entries(step.save ?? {})) {
    let value: unknown;
    let found = false;

    if (path.startsWith("header:")) {
      const header = response.headers[path.slice("header:".length).toLowerCase()];
      found = header !== undefined;
      value = header;
    } else if (response.json !== undefined) {
      const looked = getPath(response.json, path);
      found = looked.found;
      value = looked.found ? looked.value : undefined;
    }

    // After a failed check there may be nothing to save; the check failure is the news.
    if (!found && options.lenient) continue;
    if (!found) {
      throw new Failure(
        "assertion_failed",
        `could not save "${name}": the response has no ${path}`,
        index,
        { save: name, path },
        describeResponse(response),
      );
    }

    state.saved.set(name, value);

    // A saved token or password is a secret like any other.
    const secretish = redact.some(
      (token) => name.toLowerCase().includes(token) || path.toLowerCase().includes(token),
    );
    if (secretish && typeof value === "string" && value.length >= 4) secrets.add(value);
  }
}

function hasStatusCheck(
  step: HttpStep,
  spec: QaCase,
  phase: "setup" | "step" | "teardown",
  index: number,
): boolean {
  if (step.expect?.some((check) => "status" in check) === true) return true;
  // The case's own checks run on the last step's response.
  return (
    phase === "step" &&
    index === spec.steps.length - 1 &&
    spec.expect.some((check) => isHttpCheck(check) && "status" in check)
  );
}

function vouchedSafe(list: string[] | undefined, method: string, path: string): boolean {
  const request = `${method} ${path}`;
  return (list ?? []).some((entry) =>
    entry.endsWith("*") ? request.startsWith(entry.slice(0, -1)) : entry === request,
  );
}

function credentialHeaders(
  auth: string | undefined,
  input: RunInput,
  secrets: Set<string>,
): Record<string, string> {
  if (auth === "none") return {};
  const environment = input.environment;
  const env = input.env ?? process.env;

  if (auth !== undefined) {
    const found =
      environment?.profileAuth !== undefined && Object.hasOwn(environment.profileAuth, auth)
        ? environment.profileAuth[auth]
        : undefined;
    if (found === undefined) {
      throw new QaError(
        "auth_missing",
        environment === undefined
          ? `request asks for profile "${auth}" but the run has no environment`
          : `environment "${environment.name}" has no API credentials for profile "${auth}"`,
      );
    }
    return authHeaders(found, env, secrets);
  }

  return environment?.auth === undefined ? {} : authHeaders(environment.auth, env, secrets);
}

/**
 * The URL for a request. A path joins the base URL's origin and path prefix; an
 * absolute URL must already be on that origin. Both are checked, so a case can
 * never send a credential to another host.
 */
function buildUrl(input: RunInput, path: string, query: Record<string, unknown>): URL {
  const base = new URL(input.environment?.baseUrl ?? input.baseUrl);
  const origin = input.environment?.origin ?? base.origin;
  let url: URL;

  if (/^https?:\/\//i.test(path)) {
    url = new URL(path);
    if (url.origin !== origin) {
      throw new QaError(
        "precondition_failed",
        `request to ${url.origin} leaves the environment origin ${origin}`,
      );
    }
  } else if (path.startsWith("/")) {
    // Concatenate instead of `new URL(path, base)`, which treats `//host/x` as another host.
    url = new URL(`${base.origin}${base.pathname.replace(/\/+$/, "")}${path}`);
  } else {
    throw new QaError("invalid_request", `a request path starts with "/", got "${path}"`);
  }

  for (const [key, value] of Object.entries(query)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      url.searchParams.append(key, String(item));
    }
  }
  return url;
}

function toFailure(error: unknown, step: number): Failure {
  if (error instanceof Failure) return error;
  if (error instanceof QaError) {
    return new Failure(error.code, error.message, step, undefined, error.details);
  }
  return new Failure("harness_error", error instanceof Error ? error.message : String(error), step);
}

function failedResult(
  spec: QaCase,
  attempt: number,
  duration: number,
  failure: Failure,
  events: StepEvent[],
): CaseResult {
  return {
    case_id: spec.id,
    status: failure.code === "harness_error" ? "error" : "fail",
    attempt,
    duration_ms: duration,
    fail_code: failure.code,
    fail_reason: failure.message,
    ...(failure.step !== undefined ? { fail_step: failure.step } : {}),
    ...(failure.expected !== undefined ? { expected: failure.expected } : {}),
    ...(failure.actual !== undefined ? { actual: failure.actual } : {}),
    events,
    next: nextFor(failure.code, spec.id),
  };
}

function nextFor(code: QaErrorCode, id: string): string[] {
  switch (code) {
    case "assertion_failed":
      return [
        `qa result --case ${id}`,
        "read the response in the evidence, then fix the API or the case",
      ];
    case "unknown_outcome":
      return [`qa result --case ${id}`, "do not retry: check whether the write happened first"];
    case "auth_missing":
      return [
        "check the QA_* variable the profile's auth names holds a valid token, then run again",
      ];
    case "harness_error":
      return ["check that the server is running at the base URL"];
    default:
      return [`qa result --case ${id}`];
  }
}

function writeHttpEvidence(input: {
  spec: QaCase;
  result: CaseResult;
  exchanges: Exchange[];
  input: RunInput;
  secrets: Set<string>;
}): string | undefined {
  const root = input.input.evidenceRoot;
  if (root === undefined) return undefined;

  const runId = input.input.runId ?? "manual";
  const caseDir = input.spec.id.replace(/[^a-zA-Z0-9._-]+/g, "__");
  const dir = join(root, runId, caseDir, `attempt-${input.result.attempt}`);
  const redact = input.input.redact ?? [];

  try {
    mkdirSync(dir, { recursive: true });

    // Header names that look secret are redacted by key; values the run knows
    // are secret are scrubbed wherever they appear.
    const safe = (value: unknown): unknown => redactValues(value, redact, input.secrets);

    writeFileSync(
      join(dir, "result.json"),
      `${JSON.stringify(
        redactValues(
          scrubResult(input.result, input.secrets),
          redact,
          [],
          caseNames(input.result.case_id),
        ),
        null,
        2,
      )}\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "events.jsonl"),
      `${(input.result.events ?? []).map((event) => JSON.stringify(safe(scrubEvent(event, input.secrets)))).join("\n")}\n`,
      "utf8",
    );
    writeFileSync(
      join(dir, "http.jsonl"),
      `${input.exchanges.map((exchange) => JSON.stringify(safe(exchange))).join("\n")}\n`,
      "utf8",
    );
    return dir;
  } catch {
    return undefined;
  }
}
