import { describe, expect, it } from "vitest";

import type { HttpCheck } from "../spec.js";
import { evaluateHttpCheck } from "./checks.js";
import type { HttpResult } from "./client.js";

function response(overrides: Partial<HttpResult> = {}): HttpResult {
  return {
    status: 200,
    headers: { "content-type": "application/json", "x-id": "abc" },
    bodyText: '{"id":1,"name":"pen","tags":["a","b"],"owner":null}',
    json: { id: 1, name: "pen", tags: ["a", "b"], owner: null },
    truncated: false,
    ttfbMs: 5,
    ms: 40,
    ...overrides,
  };
}

const ok = (check: HttpCheck, res = response()) => evaluateHttpCheck(check, res).ok;

describe("status", () => {
  it("accepts an exact status, a list, or a class", () => {
    expect(ok({ status: 200 })).toBe(true);
    expect(ok({ status: [200, 201] })).toBe(true);
    expect(ok({ status: "2xx" })).toBe(true);
    expect(ok({ status: 201 })).toBe(false);
    expect(ok({ status: "4xx" })).toBe(false);
  });

  it("shows the status and the start of the body when it fails", () => {
    const outcome = evaluateHttpCheck({ status: 404 }, response());
    expect(outcome).toMatchObject({ ok: false, expected: 404 });
    expect(JSON.stringify(outcome)).toContain('"status":200');
  });
});

describe("json", () => {
  it("checks equals, type, matches and exists", () => {
    expect(ok({ json: { path: "name", equals: "pen" } })).toBe(true);
    expect(ok({ json: { path: "tags", equals: ["a", "b"] } })).toBe(true);
    expect(ok({ json: { path: "id", type: "integer" } })).toBe(true);
    expect(ok({ json: { path: "name", matches: "^p" } })).toBe(true);
    expect(ok({ json: { path: "missing", exists: false } })).toBe(true);
    expect(ok({ json: { path: "owner", equals: null } })).toBe(true);
    expect(ok({ json: { path: "name", equals: "ink" } })).toBe(false);
    expect(ok({ json: { path: "id", type: "string" } })).toBe(false);
    expect(ok({ json: { path: "missing", exists: true } })).toBe(false);
  });

  it("fails, not passes, when the value is missing and a value is required", () => {
    expect(ok({ json: { path: "missing", equals: 1 } })).toBe(false);
    expect(ok({ json: { path: "missing", type: "string" } })).toBe(false);
  });

  it("fails when the body is not JSON", () => {
    expect(
      ok({ json: { path: "id", exists: true } }, response({ json: undefined, bodyText: "<html>" })),
    ).toBe(false);
  });
});

describe("header", () => {
  it("matches names case-insensitively", () => {
    expect(ok({ header: { name: "X-ID", equals: "abc" } })).toBe(true);
    expect(ok({ header: { name: "x-id", matches: "^a" } })).toBe(true);
    expect(ok({ header: { name: "x-nope", exists: false } })).toBe(true);
    expect(ok({ header: { name: "x-nope", exists: true } })).toBe(false);
    expect(ok({ header: { name: "x-id", equals: "zzz" } })).toBe(false);
  });
});

describe("latency", () => {
  it("fails above the limit", () => {
    expect(ok({ latency_ms: 100 })).toBe(true);
    expect(ok({ latency_ms: 10 })).toBe(false);
  });
});

describe("schema", () => {
  const schema = {
    type: "object",
    required: ["id", "name"],
    properties: { id: { type: "integer" }, name: { type: "string" } },
    additionalProperties: false,
  };

  it("passes a conforming body and names the first problems of a bad one", () => {
    expect(ok({ schema: { ...schema, additionalProperties: true } })).toBe(true);

    const outcome = evaluateHttpCheck({ schema }, response());
    expect(outcome.ok).toBe(false);
    expect(JSON.stringify(outcome)).toContain("additional properties");
  });

  it("accepts a draft-07 $schema keyword", () => {
    expect(
      ok({ schema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object" } }),
    ).toBe(true);
  });

  it("reports an invalid schema instead of throwing", () => {
    const outcome = evaluateHttpCheck({ schema: { type: "nonsense" } }, response());
    expect(outcome).toMatchObject({ ok: false });
  });
});
