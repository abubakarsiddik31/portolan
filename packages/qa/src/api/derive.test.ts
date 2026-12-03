import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { type CaseResult, runCases } from "../runner.js";
import { parseCase, type QaCase } from "../spec.js";
import {
  FIXTURE_LLM_OPENAPI,
  FIXTURE_OPENAPI,
  type FixtureApp,
  startFixtureApp,
  TEST_TOKEN,
} from "./app.testkit.js";
import { DEFAULT_LATENCY_MS, deriveCases, rejectionStatus } from "./derive.js";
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

  it("an invalid-input case accepts a validation status, never a 401 or a 404", () => {
    const invalid = derived.cases.find((item) => item.id === "api/createitem/invalid/missing-name");
    expect(invalid?.expect).toEqual([{ status: expect.arrayContaining([400, 422]) }]);
    for (const item of derived.cases.filter((c) => c.id.includes("/invalid/"))) {
      expect(JSON.stringify(item.expect)).not.toMatch(/4xx|401|403|404/);
    }
  });

  it("rejectionStatus adds the 4xx the spec documents, minus the ones that skip validation", () => {
    const op = (...statuses: string[]) =>
      ({ responses: statuses.map((status) => ({ status })) }) as Parameters<
        typeof rejectionStatus
      >[0];
    expect(rejectionStatus(op("200"))).toEqual([400, 422]);
    expect(rejectionStatus(op("200", "409", "413", "422"))).toEqual([400, 409, 413, 422]);
    expect(rejectionStatus(op("401", "403", "404", "405", "429", "500"))).toEqual([400, 422]);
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

describe("LLM endpoints: streaming and structured output", () => {
  const llm = parseOpenApi(FIXTURE_LLM_OPENAPI, "llm.yaml");
  const derived = deriveCases(llm, options);
  const byId = (id: string) => derived.cases.find((item) => item.id === id) as QaCase;

  it("derives a stream case and a structured-output case from the hints, as reads", () => {
    const stream = byId("api/chatstream/stream");
    expect(stream.effect).toBe("read");
    expect(stream.steps[0]).toMatchObject({
      request: { method: "POST", stream: "sse", safe: true },
      timeout_ms: 60_000,
      expect: [
        { status: 200 },
        { stream: expect.objectContaining({ terminal: "[DONE]", min_events: 3 }) },
      ],
    });

    const structured = byId("api/chatstructured/structured");
    expect(structured.steps[0]).toMatchObject({
      samples: 8,
      min_pass_rate: 0.7,
      expect: [{ status: 200 }, { json: { path: "choices.0.message.content" } }],
    });
    expect(structured.expect).toEqual([]);
    expect(structured.tags).toContain("sampled");
  });

  it("does not add a plain happy path on top of the stream case, and says nothing is missing", () => {
    expect(derived.cases.some((item) => item.id === "api/chatstream/happy")).toBe(false);
    expect(derived.uncovered).toEqual([]);
  });

  it("an undeclared POST is a write, with a note on how to say it only reads", () => {
    const undeclared = parseOpenApi(
      FIXTURE_LLM_OPENAPI.replace("        safe: true\n        stream:", "        stream:"),
      "llm.yaml",
    );
    const stream = deriveCases(undeclared, options).cases.find(
      (item) => item.id === "api/chatstream/stream",
    ) as QaCase;
    expect(stream.effect).toBe("write");
    expect(stream.notes).toMatch(/x-portolan-qa.safe: true/);
  });

  it("an invalid stream hint is reported, not written into a broken case", () => {
    const broken = parseOpenApi(
      FIXTURE_LLM_OPENAPI.replace("min_events: 3", "min_events: lots"),
      "llm.yaml",
    );
    const out = deriveCases(broken, options);
    expect(out.cases.some((item) => item.id === "api/chatstream/stream")).toBe(false);
    expect(out.uncovered).toContainEqual(
      expect.objectContaining({ check: "stream", reason: expect.stringContaining("not valid") }),
    );
  });

  const runLlm = async (app: FixtureApp): Promise<CaseResult[]> =>
    (
      await runCases({
        baseUrl: app.baseUrl,
        cases: derived.cases,
        allowUnverified: true,
        timeoutMs: 3_000,
        env: { QA_ADMIN_TOKEN: TEST_TOKEN },
        environment: {
          name: "dev",
          profile: "admin",
          baseUrl: app.baseUrl,
          origin: app.baseUrl,
          writes: false,
          safeRequests: ["POST /chat/*"],
          auth: { type: "bearer", env: "QA_ADMIN_TOKEN" },
        },
      })
    ).results;

  it("the derived LLM suite passes against a correct API, on a read-only environment", async () => {
    const results = await runLlm(app);
    expect(
      results
        .filter((item) => item.status !== "pass")
        .map((item) => `${item.case_id}: ${item.fail_reason}`),
    ).toEqual([]);
  });

  it("and fails the stream case against a stream that never sends its terminal event", async () => {
    const broken = await startFixtureApp({ streamBug: "no-terminal" });
    try {
      const failed = (await runLlm(broken))
        .filter((item) => item.status === "fail")
        .map((item) => item.case_id);
      expect(failed).toEqual(["api/chatstream/stream"]);
    } finally {
      await broken.close();
    }
  });

  it("a model that is wrong 1 time in 4 still meets the hinted 70% bar", async () => {
    const flaky = await startFixtureApp({ flaky: true });
    try {
      const results = await runLlm(flaky);
      expect(results.find((item) => item.case_id === "api/chatstructured/structured")?.status).toBe(
        "pass",
      );
    } finally {
      await flaky.close();
    }
  });
});

describe("ids that cannot be written", () => {
  it("an operationId that makes a bad id, or two that collide, is reported as uncovered", async () => {
    const { deriveSuite } = await import("./suite.js");
    const text = FIXTURE_OPENAPI.replace("operationId: getMe", "operationId: Get-Me").replace(
      "operationId: listItems",
      "operationId: get-me",
    );
    const out = deriveSuite(parseOpenApi(text, "openapi.yaml"), options);
    const ids = out.cases.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(
      out.uncovered.some((item) => /also produced by another operation/.test(item.reason)),
    ).toBe(true);
  });
});
