import { Ajv2020 } from "ajv/dist/2020.js";

import type { CheckOutcome } from "../checks.js";
import type { HttpCheck } from "../spec.js";
import type { HttpResult } from "./client.js";
import { getPath, hasJsonType, jsonType } from "./json.js";

const SNIPPET = 300;

/** What a failure shows of a response: the status and the start of the body. */
export function describeResponse(response: HttpResult): { status: number; body: string } {
  const body = response.bodyText;
  return {
    status: response.status,
    body: body.length > SNIPPET ? `${body.slice(0, SNIPPET)}…` : body,
  };
}

const ajv = new Ajv2020({ allErrors: true, strict: false, validateFormats: false });

type Validator = ReturnType<typeof ajv.compile>;
const compiled = new Map<string, Validator>();
const COMPILED_LIMIT = 200;

/** Compile once per distinct schema. Ajv caches by object identity, which would grow without bound here. */
function compileSchema(schema: Record<string, unknown>): Validator {
  const key = JSON.stringify(schema);
  const known = compiled.get(key);
  if (known !== undefined) return known;

  const validate = ajv.compile(schema);
  if (compiled.size >= COMPILED_LIMIT) {
    const oldest = compiled.keys().next().value;
    if (oldest !== undefined) compiled.delete(oldest);
  }
  compiled.set(key, validate);
  return validate;
}

/** Evaluate one check against a response. Nothing here touches the network. */
export function evaluateHttpCheck(check: HttpCheck, response: HttpResult): CheckOutcome {
  if ("status" in check) return statusCheck(check.status, response);
  if ("latency_ms" in check) return latencyCheck(check.latency_ms, response);
  if ("header" in check) return headerCheck(check.header, response);
  if ("schema" in check) return schemaCheck(check.schema, response);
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

  // A draft-07 `$schema` would make Ajv 2020 refuse the schema; the keywords
  // used here mean the same in both.
  const { $schema: _ignored, ...rest } = schema;

  let validate: Validator;
  try {
    validate = compileSchema(rest);
  } catch (error) {
    return { ok: false, message: `the schema is not valid: ${(error as Error).message}` };
  }

  if (validate(response.json)) return { ok: true };

  const issues = (validate.errors ?? []).slice(0, 5).map((issue) => ({
    path: issue.instancePath === "" ? "$" : issue.instancePath,
    message: issue.message ?? "invalid",
  }));
  return {
    ok: false,
    message: `body does not conform to the schema: ${issues
      .map((issue) => `${issue.path} ${issue.message}`)
      .join("; ")}`,
    expected: "a body that conforms to the schema",
    actual: issues,
  };
}

function jsonCheck(
  check: {
    path: string;
    equals?: unknown;
    exists?: boolean | undefined;
    matches?: string | undefined;
    type?: string | undefined;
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
    Object.hasOwn(check, "equals") || check.matches !== undefined || check.type !== undefined;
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
