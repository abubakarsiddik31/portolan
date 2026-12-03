import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { RunEnvironment } from "../environments.js";
import { type CaseResult, runCases } from "../runner.js";
import { parseCase, type QaCase } from "../spec.js";
import { type FixtureApp, startFixtureApp, TEST_TOKEN } from "./app.testkit.js";

const schema = {
  type: "object",
  required: ["city", "temp"],
  properties: { city: { type: "string" }, temp: { type: "number" } },
};

const streamStep = {
  request: {
    method: "POST",
    path: "/chat/stream",
    body: { prompt: "weather in Paris" },
    stream: "sse",
    safe: true,
  },
};

const streamCheck = {
  stream: {
    min_events: 3,
    event_order: ["start", "delta+", "done"],
    terminal: "[DONE]",
    no_error_event: true,
    ttfb_ms: 1_500,
    gap_ms: 250,
    assemble: { path: "choices.0.delta.content", json_schema: schema },
  },
};

function httpCase(overrides: Record<string, unknown>): QaCase {
  return parseCase({
    schema: 1,
    id: "api/stream",
    title: "stream",
    suite: "api",
    effect: "read",
    mode: "http",
    steps: [streamStep],
    expect: [{ status: 200 }, streamCheck],
    ...overrides,
  });
}

async function runAgainst(app: FixtureApp, spec: QaCase, writes = false): Promise<CaseResult> {
  const environment: RunEnvironment = {
    name: "dev",
    profile: "admin",
    baseUrl: app.baseUrl,
    origin: app.baseUrl,
    writes,
    safeRequests: ["POST /chat/*"],
    auth: { type: "bearer", env: "QA_ADMIN_TOKEN" },
  };
  const outcome = await runCases({
    baseUrl: app.baseUrl,
    cases: [spec],
    allowUnverified: true,
    timeoutMs: 2_000,
    env: { QA_ADMIN_TOKEN: TEST_TOKEN },
    environment,
  });
  return outcome.results[0] as CaseResult;
}

let good: FixtureApp;
beforeAll(async () => {
  good = await startFixtureApp();
});
afterAll(async () => {
  await good.close();
});

describe("streaming endpoints", () => {
  it("a correct SSE stream passes: order, terminal, timing and assembled structured output", async () => {
    // writes: false. A POST declared safe may run on a read-only environment.
    const result = await runAgainst(good, httpCase({}), false);
    expect(result.fail_reason).toBeUndefined();
    expect(result.status).toBe("pass");
  });

  it("a case cannot vouch for its own POST on a read-only environment: the operator lists it", async () => {
    const step = { request: { ...streamStep.request, path: "/admin/purge" } };
    const spec = httpCase({ steps: [step] });
    const result = await runAgainst(good, spec, false);
    expect(result.fail_code).toBe("precondition_failed");
    expect(result.fail_reason).toMatch(/safeRequests/);
  });

  it("the same POST without safe: true is a write, and a read-only environment refuses it", async () => {
    const step = { request: { ...streamStep.request, safe: undefined } };
    const spec = httpCase({ effect: "write", steps: [step] });
    const result = await runAgainst(good, spec, false);
    expect(result.status).toBe("skip");
    expect(result.fail_code).toBe("precondition_failed");
  });

  it("declaring a POST safe in a case that says write is allowed, but a read case needs safe to send a POST", () => {
    expect(() =>
      parseCase({
        schema: 1,
        id: "a/b",
        title: "t",
        suite: "api",
        effect: "read",
        mode: "http",
        steps: [{ request: { method: "POST", path: "/x" } }],
      }),
    ).toThrow(/safe: true/);
    expect(() =>
      parseCase({
        schema: 1,
        id: "a/b",
        title: "t",
        suite: "api",
        effect: "read",
        mode: "http",
        steps: [{ request: { method: "DELETE", path: "/x", safe: true } }],
      }),
    ).toThrow(/only a POST/);
  });

  it.each([
    ["no-terminal", /did not end with "\[DONE\]"|order/],
    ["error-event", /is an error|order/],
    ["wrong-order", /order/],
    ["bad-json", /not valid JSON|does not conform/],
  ] as const)("catches a stream bug: %s", async (bug, reason) => {
    const app = await startFixtureApp({ streamBug: bug });
    try {
      const result = await runAgainst(app, httpCase({}));
      expect(result.status).toBe("fail");
      expect(result.fail_reason).toMatch(reason);
    } finally {
      await app.close();
    }
  });

  it("catches a stream that stalls between events", async () => {
    const app = await startFixtureApp({ streamBug: "stall" });
    try {
      const result = await runAgainst(app, httpCase({}));
      expect(result.status).toBe("fail");
      expect(result.fail_reason).toMatch(/stalled for \d+ms/);
    } finally {
      await app.close();
    }
  });

  it("a connection cut mid-stream fails the case and is never retried as a write", async () => {
    const app = await startFixtureApp({ streamBug: "cut" });
    try {
      const result = await runAgainst(app, httpCase({}));
      expect(result.status).toBe("fail");
      expect(result.fail_code).toBe("op_failed");
      expect(app.requests.filter((request) => request.url === "/chat/stream")).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it("reads NDJSON", async () => {
    const spec = httpCase({
      steps: [{ request: { method: "GET", path: "/ndjson", stream: "ndjson" } }],
      expect: [
        {
          stream: {
            min_events: 4,
            terminal: '{"done":true}',
            no_error_event: true,
            assemble: undefined,
          },
        },
      ],
    });
    expect((await runAgainst(good, spec)).status).toBe("pass");
  });

  it("a stream check on a request that did not read a stream tells you what to set", async () => {
    const spec = httpCase({
      steps: [
        {
          request: { method: "POST", path: "/chat/structured", body: { prompt: "x" }, safe: true },
        },
      ],
      expect: [streamCheck],
    });
    const result = await runAgainst(good, spec);
    expect(result.status).toBe("fail");
    expect(result.fail_reason).toMatch(/set request.stream/);
  });

  it("evidence keeps the events with when each arrived", async () => {
    const dir = mkdtempSync(join(tmpdir(), "stream-ev-"));
    const app = await startFixtureApp({ streamBug: "no-terminal" });
    try {
      const outcome = await runCases({
        baseUrl: app.baseUrl,
        cases: [httpCase({})],
        allowUnverified: true,
        timeoutMs: 2_000,
        env: { QA_ADMIN_TOKEN: TEST_TOKEN },
        evidenceRoot: dir,
        runId: "r1",
        environment: {
          name: "dev",
          profile: "admin",
          baseUrl: app.baseUrl,
          origin: app.baseUrl,
          writes: false,
          safeRequests: ["POST /chat/*"],
          auth: { type: "bearer", env: "QA_ADMIN_TOKEN" },
        },
      });
      const evidence = outcome.results[0]?.evidence_dir as string;
      const exchange = JSON.parse(
        readFileSync(join(evidence, "http.jsonl"), "utf8").trim().split("\n")[0] as string,
      ) as {
        response: { events: { name: string; at: number }[] };
      };
      expect(exchange.response.events.map((event) => event.name)).toEqual([
        "start",
        "delta",
        "delta",
        "delta",
      ]);
      expect(exchange.response.events[0]?.at).toBeGreaterThan(0);
    } finally {
      await app.close();
    }
  });
});

describe("structured output and samples", () => {
  const structured = (extra: Record<string, unknown>, stepExtra: Record<string, unknown> = {}) =>
    httpCase({
      steps: [
        {
          request: {
            method: "POST",
            path: "/chat/structured",
            body: { prompt: "weather" },
            safe: true,
          },
          expect: [{ status: 200 }, { json: { path: "choices.0.message.content", schema } }],
          ...stepExtra,
        },
      ],
      expect: [],
      ...extra,
    });

  it("checks JSON returned as a string against a schema", async () => {
    expect((await runAgainst(good, structured({}))).status).toBe("pass");

    const wrong = structured(
      {},
      {
        expect: [
          {
            json: {
              path: "choices.0.message.content",
              schema: { type: "object", required: ["humidity"] },
            },
          },
        ],
      },
    );
    const result = await runAgainst(good, wrong);
    expect(result.fail_reason).toMatch(/does not conform to the schema.*humidity/);
  });

  it("sampling: an endpoint that is wrong 1 time in 4 passes a 70% bar and fails a 100% one", async () => {
    const app = await startFixtureApp({ flaky: true });
    try {
      const lenient = await runAgainst(app, structured({}, { samples: 8, min_pass_rate: 0.7 }));
      expect(lenient.status).toBe("pass");
      expect(app.requests.filter((request) => request.url === "/chat/structured")).toHaveLength(8);

      const strict = await runAgainst(app, structured({}, { samples: 8 }));
      expect(strict.status).toBe("fail");
      expect(strict.fail_reason).toMatch(/6\/8 samples passed \(75%\), below the required 100%/);
      expect(strict.fail_reason).toMatch(/sample \d: .*not valid JSON/);
    } finally {
      await app.close();
    }
  });

  it("sampling needs the checks on the step, not on the case, and never repeats a write", () => {
    expect(() =>
      parseCase({
        schema: 1,
        id: "a/b",
        title: "t",
        suite: "api",
        effect: "read",
        mode: "http",
        steps: [{ request: { method: "GET", path: "/x" }, samples: 3 }],
        expect: [{ status: 200 }],
      }),
    ).toThrow(/its own expect/);
    expect(() =>
      parseCase({
        schema: 1,
        id: "a/b",
        title: "t",
        suite: "api",
        effect: "write",
        mode: "http",
        steps: [{ request: { method: "POST", path: "/x" }, samples: 3 }],
      }),
    ).toThrow(/only for one that does not change state/);
    expect(() =>
      parseCase({
        schema: 1,
        id: "a/b",
        title: "t",
        suite: "api",
        effect: "read",
        mode: "http",
        steps: [{ request: { method: "GET", path: "/x" }, min_pass_rate: 0.5 }],
      }),
    ).toThrow(/needs samples/);
  });

  it("a refused connection ends sampling at once instead of failing every sample", async () => {
    const app = await startFixtureApp();
    const url = app.baseUrl;
    await app.close();
    const result = await runCases({
      baseUrl: url,
      cases: [structured({}, { samples: 5, min_pass_rate: 0.1 })],
      allowUnverified: true,
      timeoutMs: 500,
      env: { QA_ADMIN_TOKEN: TEST_TOKEN },
    });
    expect(result.results[0]?.fail_code).toBe("harness_error");
  });
});
