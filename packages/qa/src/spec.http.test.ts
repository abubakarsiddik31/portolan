import { describe, expect, it } from "vitest";

import { caseContentSha, parseCase, QaCaseSchema } from "./spec.js";

const base = {
  schema: 1,
  id: "api/x",
  title: "x",
  suite: "api",
  effect: "read",
  mode: "http",
  steps: [{ request: { method: "GET", path: "/me" } }],
};

function issues(input: unknown): string[] {
  const result = QaCaseSchema.safeParse(input);
  return result.success
    ? []
    : result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

describe("http case schema", () => {
  it("accepts a read case and a write case without a map", () => {
    expect(issues(base)).toEqual([]);
    expect(
      issues({
        ...base,
        effect: "write",
        steps: [{ request: { method: "POST", path: "/items", body: { a: 1 } } }],
      }),
    ).toEqual([]);
  });

  it("rejects a mutating request in a read case, at author time", () => {
    expect(
      issues({ ...base, steps: [{ request: { method: "DELETE", path: "/items/1" } }] }),
    ).toEqual([expect.stringContaining("steps.0.request.method: DELETE changes server state")]);
  });

  it("keeps ui and http steps apart", () => {
    expect(issues({ ...base, steps: [{ goto: "/" }] })[0]).toContain("only request steps");
    expect(
      issues({ ...base, mode: undefined, steps: [{ request: { method: "GET", path: "/" } }] })[0],
    ).toContain('needs mode "http"');
  });

  it("keeps ui and http checks apart", () => {
    expect(issues({ ...base, expect: [{ url: "/x" }] })[0]).toContain("checks the response");
    expect(
      issues({
        ...base,
        mode: undefined,
        steps: [{ goto: "/" }],
        expect: [{ status: 200 }],
      })[0],
    ).toContain('needs mode "http"');
  });

  it("allows teardown only in http cases", () => {
    expect(
      issues({
        ...base,
        mode: undefined,
        steps: [{ goto: "/" }],
        teardown: [{ goto: "/" }],
      }).join(),
    ).toContain("teardown is only for http cases");
  });

  it("rejects a request with both a body and a form", () => {
    expect(
      issues({
        ...base,
        effect: "write",
        steps: [{ request: { method: "POST", path: "/", body: {}, form: { a: "b" } } }],
      }).join(),
    ).toContain("body or a form");
  });

  it("rejects an empty json or header check", () => {
    expect(issues({ ...base, expect: [{ json: { path: "a" } }] }).length).toBeGreaterThan(0);
    expect(issues({ ...base, expect: [{ header: { name: "x" } }] }).length).toBeGreaterThan(0);
  });

  it("accepts a json check whose equals is null or false", () => {
    expect(issues({ ...base, expect: [{ json: { path: "a", equals: null } }] })).toEqual([]);
    expect(issues({ ...base, expect: [{ json: { path: "a", equals: false } }] })).toEqual([]);
  });

  it("requires saved names to be identifiers", () => {
    expect(
      issues({
        ...base,
        steps: [{ request: { method: "GET", path: "/" }, save: { "bad name": "id" } }],
      }).length,
    ).toBeGreaterThan(0);
  });
});

describe("existing cases are unchanged", () => {
  it("adds no new keys to a browser case, so its content hash is stable", () => {
    const ui = parseCase({
      schema: 1,
      id: "ui/home",
      title: "home",
      suite: "ui",
      effect: "read",
      steps: [{ goto: "/" }],
      expect: [{ url: "/" }],
    });
    expect(Object.keys(ui)).not.toEqual(expect.arrayContaining(["mode"]));
    expect(Object.keys(ui)).not.toEqual(expect.arrayContaining(["teardown"]));
    expect(Object.keys(ui)).not.toEqual(expect.arrayContaining(["openapi"]));
    expect(caseContentSha(ui)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("a check's regular expression", () => {
  it("is rejected when the case is parsed, not when it runs", () => {
    expect(() =>
      parseCase({
        schema: 1,
        id: "a/b",
        title: "t",
        suite: "api",
        effect: "read",
        mode: "http",
        steps: [{ request: { method: "GET", path: "/x" } }],
        expect: [{ json: { path: "a", matches: "(unclosed" } }],
      }),
    ).toThrow(/regular expression/);
  });
});
