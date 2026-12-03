import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { type CaseResult, runCases } from "../runner.js";
import { parseCase, type QaCase } from "../spec.js";
import { FIXTURE_OPENAPI, type FixtureApp, startFixtureApp, TEST_TOKEN } from "./app.testkit.js";
import { DEFAULT_LATENCY_MS, deriveCases } from "./derive.js";
import { parseOpenApi } from "./openapi.js";

const spec = parseOpenApi(FIXTURE_OPENAPI, "openapi.yaml");
const options = { file: "openapi.yaml", latencyMs: DEFAULT_LATENCY_MS, maxInvalid: 8 };

describe("deriveCases", () => {
  const derived = deriveCases(spec, options);
  const ids = derived.cases.map((item) => item.id);

  it("emits valid draft http cases, one stable id each", () => {
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of derived.cases) {
      expect(() => parseCase(item)).not.toThrow();
      expect(item).toMatchObject({ mode: "http", status: "draft", suite: "api" });
      expect(item.openapi?.file).toBe("openapi.yaml");
      expect(item.tags).toEqual(
        expect.arrayContaining(["api", `op:${item.openapi?.operation_id}`]),
      );
    }
  });

  it("is deterministic: deriving twice gives identical files", () => {
    expect(JSON.stringify(deriveCases(spec, options))).toBe(JSON.stringify(derived));
  });

  it("covers the operations that need no existing resource", () => {
    expect(ids).toEqual(
      expect.arrayContaining([
        "api/getme/happy",
        "api/listitems/happy",
        "api/createitem/happy",
        "api/createitem/invalid/missing-name",
        "api/createitem/invalid/wrong-type-name",
        "api/createitem/invalid/too-long-name",
        "api/getme/auth/none",
        "api/getme/auth/invalid",
      ]),
    );
  });

  it("does not build a happy path with a made-up password", () => {
    expect(ids).not.toContain("api/createtoken/happy");
    expect(derived.uncovered).toContainEqual(
      expect.objectContaining({
        operation: "createToken",
        check: "happy",
        reason: expect.stringContaining("password"),
      }),
    );
  });

  it("does not guess an id: operations on /items/{id} are listed as uncovered with a reason", () => {
    // Only the checks that need no real resource: a rejected request has nothing to find.
    expect(ids.filter((id) => id.startsWith("api/getitem/"))).toEqual([
      "api/getitem/auth/none",
      "api/getitem/auth/invalid",
    ]);
    const missed = derived.uncovered.filter((item) => item.operation === "getItem");
    expect(missed.length).toBeGreaterThan(0);
    expect(missed[0]?.reason).toMatch(/path parameter \{id\} needs an existing resource/);
  });

  it("checks the documented status, content type, schema and latency on the happy path", () => {
    const happy = derived.cases.find((item) => item.id === "api/createitem/happy") as QaCase;
    expect(happy.effect).toBe("write");
    expect(happy.tags).toContain("no-cleanup");
    expect(happy.expect).toEqual(
      expect.arrayContaining([
        { status: 201 },
        { header: { name: "content-type", matches: "^(application\\/json)" } },
        { latency_ms: DEFAULT_LATENCY_MS },
        { schema: expect.objectContaining({ required: ["id", "name"] }) },
      ]),
    );
  });

  it("latency 0 leaves the check out", () => {
    const off = deriveCases(spec, { ...options, latencyMs: 0 });
    expect(JSON.stringify(off.cases)).not.toContain("latency_ms");
  });

  it("an unsecured operation gets no auth cases; a secured one expects 401 or 403", () => {
    expect(ids.some((id) => id.startsWith("api/createtoken/auth"))).toBe(false);
    const none = derived.cases.find((item) => item.id === "api/getme/auth/none") as QaCase;
    expect(none.steps[0]).toMatchObject({ request: { auth: "none" } });
    expect(none.expect).toEqual([{ status: [401, 403] }]);
    const invalid = derived.cases.find((item) => item.id === "api/getme/auth/invalid") as QaCase;
    expect(JSON.stringify(invalid.steps)).toContain("Bearer qa-invalid-${uniq}");
  });

  it("the x-portolan-qa seed makes a path-param operation testable", () => {
    const seeded = parseOpenApi(
      FIXTURE_OPENAPI.replace(
        "    get:\n      operationId: getItem\n",
        "    get:\n      operationId: getItem\n      x-portolan-qa:\n        request:\n          path: { id: i-known }\n",
      ),
      "openapi.yaml",
    );
    const out = deriveCases(seeded, options);
    const happy = out.cases.find((item) => item.id === "api/getitem/happy");
    expect(happy?.steps[0]).toMatchObject({ request: { path: "/items/i-known" } });
  });

  it("an operation marked skip is reported, not silently dropped", () => {
    const skipped = parseOpenApi(
      FIXTURE_OPENAPI.replace(
        "operationId: getMe\n",
        "operationId: getMe\n      x-portolan-qa:\n        skip: sends email\n",
      ),
      "openapi.yaml",
    );
    const out = deriveCases(skipped, options);
    expect(out.cases.some((item) => item.id.startsWith("api/getme/"))).toBe(false);
    expect(out.uncovered).toContainEqual(
      expect.objectContaining({ operation: "getMe", reason: "skipped in the spec: sends email" }),
    );
  });
});

// The generated suite is a real test: it passes against a correct API and
// fails, with the right case, against one with a seeded bug.
let app: FixtureApp;
let bug: FixtureApp;
const bugs = { acceptInvalid: true } as const;

beforeAll(async () => {
  app = await startFixtureApp();
});
afterAll(async () => {
  await app.close();
  await bug?.close();
});
beforeEach(() => {
  app.items.clear();
});

async function runSuite(baseUrl: string): Promise<CaseResult[]> {
  const cases = deriveCases(spec, options).cases;
  const outcome = await runCases({
    baseUrl,
    cases,
    allowUnverified: true,
    timeoutMs: 2_000,
    env: { QA_ADMIN_TOKEN: TEST_TOKEN },
    environment: {
      name: "dev",
      profile: "admin",
      baseUrl,
      origin: baseUrl,
      writes: true,
      auth: { type: "bearer", env: "QA_ADMIN_TOKEN" },
    },
  });
  return outcome.results;
}

describe("the generated suite against the fixture API", () => {
  it("passes against a correct API, and never needs a browser", async () => {
    const results = await runSuite(app.baseUrl);
    const failed = results.filter((item) => item.status !== "pass");
    expect(failed.map((item) => `${item.case_id}: ${item.fail_reason}`)).toEqual([]);
    expect(results.length).toBeGreaterThan(8);
  });

  it("catches an API that accepts invalid input", async () => {
    bug = await startFixtureApp(bugs);
    const results = await runSuite(bug.baseUrl);
    const failed = results.filter((item) => item.status === "fail").map((item) => item.case_id);
    expect(failed).toContain("api/createitem/invalid/too-short-name");
  });
});

describe("a bug the suite must catch", () => {
  it("an API that ignores authentication fails the auth cases", async () => {
    const open = await startFixtureApp({ ignoreAuth: true });
    try {
      const results = await runSuite(open.baseUrl);
      const failed = results.filter((item) => item.status === "fail").map((item) => item.case_id);
      expect(failed).toEqual(
        expect.arrayContaining(["api/getme/auth/none", "api/getme/auth/invalid"]),
      );
    } finally {
      await open.close();
    }
  });

  it("an API that answers 500 to a malformed body fails the matching invalid case", async () => {
    const crashing = await startFixtureApp({ crashOnBadType: true });
    try {
      const results = await runSuite(crashing.baseUrl);
      const failed = results.filter((item) => item.status === "fail").map((item) => item.case_id);
      expect(failed).toContain("api/createitem/invalid/wrong-type-name");
    } finally {
      await crashing.close();
    }
  });
});
