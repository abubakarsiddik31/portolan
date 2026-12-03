import type { CheckOutcome } from "../checks.js";
import type { HttpCheck } from "../spec.js";
import type { HttpResult } from "./client.js";
import { getPath, hasJsonType, jsonType, parseJsonValue } from "./json.js";
import { evaluateStreamCheck } from "./stream.js";
import { validateAgainst } from "./validate.js";

const SNIPPET = 300;

/** What a failure shows of a response: the status and the start of the body. */
export function describeResponse(response: HttpResult): { status: number; body: string } {
  const body = response.bodyText;
  return {
    status: response.status,
    body: body.length > SNIPPET ? `${body.slice(0, SNIPPET)}…` : body,
  };
}

/** Evaluate one check against a response. Nothing here touches the network. */
export function evaluateHttpCheck(check: HttpCheck, response: HttpResult): CheckOutcome {
  if ("status" in check) return statusCheck(check.status, response);
  if ("latency_ms" in check) return latencyCheck(check.latency_ms, response);
  if ("header" in check) return headerCheck(check.header, response);
  if ("schema" in check) return schemaCheck(check.schema, response);
  if ("stream" in check) return evaluateStreamCheck(check.stream, response);
  return jsonCheck(check.json, response);
}

function statusCheck(
  want: number | number[] | string,
  response: HttpResult,
): Extract<CheckOutcome, { ok: boolean }> {
  const got = response.status;
  const ok =
    typeof want === "number"
      ? got === want
      : Array.isArray(want)
        ? want.includes(got)
        : Math.floor(got / 100) === Number(want[0]);

  return ok
    ? { ok: true }
    : {
        ok: false,
        message: `status was ${got}, expected ${Array.isArray(want) ? want.join(" or ") : want}`,
        expected: want,
        actual: describeResponse(response),
      };
}

function latencyCheck(max: number, response: HttpResult): CheckOutcome {
  return response.ms <= max
    ? { ok: true }
    : {
        ok: false,
        message: `response took ${Math.round(response.ms)}ms, over the ${max}ms limit`,
        expected: { latency_ms: max },
        actual: { ms: Math.round(response.ms) },
      };
}

function headerCheck(
  check: {
    name: string;
    equals?: string | undefined;
    exists?: boolean | undefined;
    matches?: string | undefined;
  },
  response: HttpResult,
): CheckOutcome {
  const value = response.headers[check.name.toLowerCase()];

  if (check.exists !== undefined && (value !== undefined) !== check.exists) {
    return {
      ok: false,
      message: `header ${check.name} ${check.exists ? "is missing" : "is present"}`,
      expected: { header: check.name, exists: check.exists },
      actual: value ?? null,
    };
  }

  if (check.equals !== undefined && value !== check.equals) {
    return {
      ok: false,
      message: `header ${check.name} was ${value === undefined ? "absent" : `"${value}"`}, expected "${check.equals}"`,
      expected: check.equals,
      actual: value ?? null,
    };
  }

  if (
    check.matches !== undefined &&
    (value === undefined || !new RegExp(check.matches).test(value))
  ) {
    return {
      ok: false,
      message: `header ${check.name} ${value === undefined ? "is missing" : `"${value}" did not match ${check.matches}`}`,
      expected: check.matches,
      actual: value ?? null,
    };
  }

  return { ok: true };
}

function schemaCheck(schema: Record<string, unknown>, response: HttpResult): CheckOutcome {
  if (response.json === undefined) {
    return {
      ok: false,
      message: "the response body is not JSON, so it cannot conform to a schema",
      actual: describeResponse(response),
    };
  }

  const result = validateAgainst(schema, response.json);
  if (result.ok) return { ok: true };

  return {
    ok: false,
    message: `body does not conform to the schema: ${result.issues
      .map((issue) => `${issue.path} ${issue.message}`)
      .join("; ")}`,
    expected: "a body that conforms to the schema",
    actual: result.issues,
  };
}

function jsonCheck(
  check: {
    path: string;
    equals?: unknown;
    exists?: boolean | undefined;
    matches?: string | undefined;
    type?: string | undefined;
    schema?: Record<string, unknown> | undefined;
    any?: { path: string; equals?: unknown } | undefined;
    none?: { path: string; equals?: unknown } | undefined;
  },
  response: HttpResult,
): CheckOutcome {
  if (response.json === undefined) {
    return {
      ok: false,
      message: `the response body is not JSON, so ${check.path} cannot be read`,
      actual: describeResponse(response),
    };
  }

  const found = getPath(response.json, check.path);

  if (check.exists !== undefined && found.found !== check.exists) {
    return {
      ok: false,
      message: `${check.path} ${check.exists ? "is missing" : "is present"}`,
      expected: { path: check.path, exists: check.exists },
      actual: found.found ? found.value : null,
    };
  }

  // Everything below needs the value to be there.
  const needsValue =
    Object.hasOwn(check, "equals") ||
    check.matches !== undefined ||
    check.type !== undefined ||
    check.schema !== undefined ||
    check.any !== undefined ||
    check.none !== undefined;
  if (!found.found) {
    return needsValue
      ? { ok: false, message: `${check.path} is missing`, expected: check }
      : { ok: true };
  }

  if (Object.hasOwn(check, "equals") && !deepEqual(found.value, check.equals)) {
    return {
      ok: false,
      message: `${check.path} was ${show(found.value)}, expected ${show(check.equals)}`,
      expected: check.equals,
      actual: found.value,
    };
  }

  if (check.type !== undefined && !hasJsonType(found.value, check.type)) {
    return {
      ok: false,
      message: `${check.path} is ${jsonType(found.value)}, expected ${check.type}`,
      expected: check.type,
      actual: jsonType(found.value),
    };
  }

  if (check.matches !== undefined) {
    const value = found.value;
    if (typeof value !== "string" || !new RegExp(check.matches).test(value)) {
      return {
        ok: false,
        message: `${check.path} ${show(value)} did not match ${check.matches}`,
        expected: check.matches,
        actual: value,
      };
    }
  }

  for (const [mode, match] of [
    ["any", check.any],
    ["none", check.none],
  ] as const) {
    if (match === undefined) continue;
    if (!Array.isArray(found.value)) {
      return {
        ok: false,
        message: `${check.path} is ${jsonType(found.value)}, expected an array to look through`,
        expected: "array",
        actual: jsonType(found.value),
      };
    }
    const hits = found.value.filter((element) => {
      const inner = getPath(element, match.path);
      return inner.found && deepEqual(inner.value, match.equals);
    }).length;

    if (mode === "any" && hits === 0) {
      return {
        ok: false,
        message: `no element of ${check.path} has ${match.path} equal to ${show(match.equals)} (${found.value.length} elements)`,
        expected: { path: match.path, equals: match.equals },
        actual: { elements: found.value.length },
      };
    }
    if (mode === "none" && hits > 0) {
      return {
        ok: false,
        message: `${hits} element(s) of ${check.path} still have ${match.path} equal to ${show(match.equals)}`,
        expected: `no element with ${match.path} = ${show(match.equals)}`,
        actual: { matches: hits },
      };
    }
  }

  if (check.schema !== undefined) {
    const parsed = parseJsonValue(found.value);
    if (!parsed.ok) {
      return {
        ok: false,
        message: `${check.path} is text that is not valid JSON: ${parsed.reason}`,
        expected: "a JSON value that conforms to the schema",
        actual: typeof found.value === "string" ? found.value.slice(0, SNIPPET) : found.value,
      };
    }
    const result = validateAgainst(check.schema, parsed.value);
    if (!result.ok) {
      return {
        ok: false,
        message: `${check.path} does not conform to the schema: ${result.issues
          .map((issue) => `${issue.path} ${issue.message}`)
          .join("; ")}`,
        expected: "a value that conforms to the schema",
        actual: result.issues,
      };
    }
  }

  return { ok: true };
}

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;

  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((item, index) => deepEqual(item, b[index]))
    );
  }

  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return (
    keys.length === Object.keys(right).length &&
    keys.every((key) => Object.hasOwn(right, key) && deepEqual(left[key], right[key]))
  );
}

function show(value: unknown): string {
  const text = JSON.stringify(value);
  return text === undefined ? String(value) : text.length > 80 ? `${text.slice(0, 80)}…` : text;
}
