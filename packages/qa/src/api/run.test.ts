import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import type { RunEnvironment } from "../environments.js";
import { type CaseResult, runCases } from "../runner.js";
import { parseCase, type QaCase } from "../spec.js";
import { type FixtureApp, startFixtureApp, TEST_TOKEN } from "./app.testkit.js";

let app: FixtureApp;
const dirs: string[] = [];

beforeAll(async () => {
  app = await startFixtureApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  app.items.clear();
  app.requests.length = 0;
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function httpCase(overrides: Record<string, unknown>): QaCase {
  return parseCase({
    schema: 1,
    id: "api/test",
    title: "test",
    suite: "api",
    effect: "read",
    mode: "http",
    steps: [{ request: { method: "GET", path: "/me" } }],
    ...overrides,
  });
}

const environment = (overrides: Partial<RunEnvironment> = {}): RunEnvironment => ({
  name: "dev",
  profile: "admin",
  baseUrl: app.baseUrl,
  origin: app.baseUrl,
  writes: true,
  auth: { type: "bearer", env: "QA_ADMIN_TOKEN" },
  ...overrides,
});

async function run(
  spec: QaCase,
  options: Parameters<typeof runCases>[0] extends infer R ? Partial<R> : never = {},
) {
  const outcome = await runCases({
    baseUrl: app.baseUrl,
    cases: [spec],
    allowUnverified: true,
    timeoutMs: 1_000,
    env: { QA_ADMIN_TOKEN: TEST_TOKEN },
    ...options,
  });
  return outcome.results[0] as CaseResult;
}

describe("http cases", () => {
  it("runs without a browser: no substrate is ever created", async () => {
    const result = await run(httpCase({ expect: [{ status: 401 }] }), {
      createSubstrate: () => {
        throw new Error("a browser was launched");
      },
    });
    expect(result.status).toBe("pass");
  });

  it("runs a create, read, update, delete lifecycle with saved values and teardown", async () => {
    const spec = httpCase({
      effect: "write",
      steps: [
        {
          request: { method: "POST", path: "/items", body: { name: "pen-${uniq}" } },
          save: { id: "id", name: "name" },
          expect: [{ status: 201 }, { json: { path: "name", matches: "^pen-" } }],
        },
        {
          request: { method: "GET", path: "/items/${save.id}" },
          expect: [{ status: 200 }, { json: { path: "name", equals: "${save.name}" } }],
        },
        {
          request: { method: "PUT", path: "/items/${save.id}", body: { name: "ink" } },
          expect: [{ status: 200 }],
        },
      ],
      expect: [{ json: { path: "name", equals: "ink" } }],
      teardown: [{ request: { method: "DELETE", path: "/items/${save.id}" } }],
    });

    const result = await run(spec, { environment: environment() });

    expect(result.fail_reason).toBeUndefined();
    expect(result.status).toBe("pass");
    expect(app.items.size).toBe(0);
    expect(result.events?.map((event) => event.phase)).toEqual([
      "step",
      "step",
      "step",
      "check",
      "teardown",
    ]);
  });

  it("runs the teardown after a failure, so nothing is left behind", async () => {
    const spec = httpCase({
      effect: "write",
      steps: [
        {
          request: { method: "POST", path: "/items", body: { name: "pen" } },
          save: { id: "id" },
          expect: [{ status: 201 }],
        },
        {
          request: { method: "GET", path: "/items/${save.id}" },
          expect: [{ json: { path: "name", equals: "wrong" } }],
        },
      ],
      teardown: [{ request: { method: "DELETE", path: "/items/${save.id}" } }],
    });

    const result = await run(spec, { environment: environment() });

    expect(result).toMatchObject({ status: "fail", fail_code: "assertion_failed", fail_step: 1 });
    expect(app.items.size).toBe(0);
  });

  it("fails a case that passed but could not clean up", async () => {
    const leaky = await startFixtureApp({ deleteLeaks: true });
    try {
      const spec = httpCase({
        effect: "write",
        steps: [
          {
            request: { method: "POST", path: "/items", body: { name: "pen" } },
            save: { id: "id" },
          },
        ],
        teardown: [{ request: { method: "DELETE", path: "/items/nope" } }],
      });
      const result = await run(spec, {
        baseUrl: leaky.baseUrl,
        environment: environment({ baseUrl: leaky.baseUrl, origin: leaky.baseUrl }),
      });
      expect(result).toMatchObject({ status: "fail", fail_code: "op_failed" });
      expect(result.fail_reason).toContain("teardown failed");
    } finally {
      await leaky.close();
    }
  });

  it("requires 2xx from a request that names no status check", async () => {
    const result = await run(
      httpCase({ steps: [{ request: { method: "GET", path: "/items/nope" } }] }),
      {
        environment: environment(),
      },
    );
    expect(result).toMatchObject({ status: "fail", fail_code: "assertion_failed" });
    expect(result.fail_reason).toContain("must return 2xx");
  });

  it("lets a case expect a failure status explicitly, in the step or the case", async () => {
    const inStep = httpCase({
      steps: [{ request: { method: "GET", path: "/items/nope" }, expect: [{ status: 404 }] }],
    });
    const inCase = httpCase({
      steps: [{ request: { method: "GET", path: "/items/nope" } }],
      expect: [{ status: 404 }],
    });
    expect((await run(inStep, { environment: environment() })).status).toBe("pass");
    expect((await run(inCase, { environment: environment() })).status).toBe("pass");
  });

  it("does not let a failed sign-in in setup pass silently", async () => {
    const spec = httpCase({
      effect: "write",
      setup: [
        {
          request: {
            method: "POST",
            path: "/auth/token",
            form: { username: "admin", password: "wrong-pass" },
          },
          save: { token: "token" },
        },
      ],
      steps: [
        {
          request: {
            method: "GET",
            path: "/me",
            headers: { authorization: "Bearer ${save.token}" },
            auth: "none",
          },
        },
      ],
    });
    const result = await run(spec, { environment: environment() });
    // The wrong password is answered with a 401: a credential problem, and still a failure.
    expect(result).toMatchObject({ status: "fail", fail_code: "auth_missing", fail_step: 0 });
    expect(result.events?.[0]).toMatchObject({ phase: "setup", ok: false });
  });

  it("signs in with a form, saves the token, and uses it", async () => {
    const spec = httpCase({
      effect: "write",
      setup: [
        {
          request: {
            method: "POST",
            path: "/auth/token",
            form: { username: "admin", password: "${env.QA_PASSWORD}" },
          },
          save: { token: "token" },
        },
      ],
      steps: [
        {
          request: {
            method: "GET",
            path: "/me",
            auth: "none",
            headers: { authorization: "Bearer ${save.token}" },
          },
          expect: [{ status: 200 }, { json: { path: "name", equals: "Admin" } }],
        },
      ],
    });
    const result = await run(spec, {
      environment: environment({ auth: undefined }),
      env: { QA_PASSWORD: "correct-horse" },
    });
    expect(result.status).toBe("pass");
  });

  it("sends the profile's credentials, or none with auth: none", async () => {
    const withAuth = httpCase({
      steps: [{ request: { method: "GET", path: "/me" }, expect: [{ status: 200 }] }],
    });
    const withoutAuth = httpCase({
      steps: [{ request: { method: "GET", path: "/me", auth: "none" }, expect: [{ status: 401 }] }],
    });
    expect((await run(withAuth, { environment: environment() })).status).toBe("pass");
    expect((await run(withoutAuth, { environment: environment() })).status).toBe("pass");
    expect(app.requests.at(-1)?.headers.authorization).toBeUndefined();
  });

  it("reports a missing credential variable as auth_missing, naming the variable", async () => {
    const result = await run(httpCase({}), { environment: environment(), env: {} });
    expect(result).toMatchObject({ status: "fail", fail_code: "auth_missing" });
    expect(result.fail_reason).toContain("QA_ADMIN_TOKEN");
  });

  describe("a 401 the case did not ask for is a credential problem", () => {
    const stale = { QA_ADMIN_TOKEN: "expired-token" };

    it("on a request with a status check", async () => {
      const spec = httpCase({
        steps: [{ request: { method: "GET", path: "/me" }, expect: [{ status: 200 }] }],
      });
      const result = await run(spec, { environment: environment(), env: stale });
      expect(result).toMatchObject({ status: "fail", fail_code: "auth_missing" });
      expect(result.fail_reason).toContain('profile "admin"');
      expect(result.actual).toMatchObject({ status: 401 });
    });

    it("on a request that names no status, which must return 2xx", async () => {
      const result = await run(httpCase({}), { environment: environment(), env: stale });
      expect(result).toMatchObject({ status: "fail", fail_code: "auth_missing" });
    });

    it("an invalid-input case does not pass on it, but passes on a real rejection", async () => {
      const spec = httpCase({
        effect: "write",
        steps: [
          {
            request: { method: "POST", path: "/items", body: {} },
            expect: [{ status: [400, 422] }],
          },
        ],
      });
      expect(await run(spec, { environment: environment(), env: stale })).toMatchObject({
        status: "fail",
        fail_code: "auth_missing",
      });
      expect(
        (await run(spec, { environment: environment(), env: { QA_ADMIN_TOKEN: TEST_TOKEN } }))
          .status,
      ).toBe("pass");
    });

    it("on a case-level status check, as the generated cases use", async () => {
      const spec = httpCase({
        effect: "write",
        steps: [{ request: { method: "POST", path: "/items", body: {} } }],
        expect: [{ status: [400, 422] }],
      });
      expect(await run(spec, { environment: environment(), env: stale })).toMatchObject({
        status: "fail",
        fail_code: "auth_missing",
      });
      expect(
        (await run(spec, { environment: environment(), env: { QA_ADMIN_TOKEN: TEST_TOKEN } }))
          .status,
      ).toBe("pass");
    });

    it("still passes when the case expects the 401", async () => {
      const spec = httpCase({
        steps: [{ request: { method: "GET", path: "/me" }, expect: [{ status: [401, 403] }] }],
      });
      expect((await run(spec, { environment: environment(), env: stale })).status).toBe("pass");
    });

    it("ends a sampled step at once instead of counting 401s as failed samples", async () => {
      const spec = httpCase({
        steps: [
          {
            request: { method: "GET", path: "/me" },
            expect: [{ status: 200 }],
            samples: 3,
            min_pass_rate: 0.5,
          },
        ],
      });
      const result = await run(spec, { environment: environment(), env: stale });
      expect(result.fail_code).toBe("auth_missing");
      expect(app.requests.filter((request) => request.url === "/me")).toHaveLength(1);
    });
  });

  it("sends query values, headers, an idempotency key and a JSON content type", async () => {
    const spec = httpCase({
      effect: "write",
      steps: [
        {
          request: {
            method: "POST",
            path: "/items",
            query: { dry: true, tag: ["a", "b"] },
            body: { name: "pen" },
          },
          idempotency_key: "key-${uniq}",
          expect: [{ status: 201 }],
        },
      ],
    });
    await run(spec, { environment: environment() });
    const sent = app.requests.at(-1);
    expect(sent?.url).toBe("/items?dry=true&tag=a&tag=b");
    expect(sent?.headers["content-type"]).toBe("application/json");
    expect(String(sent?.headers["idempotency-key"])).toMatch(/^key-[a-z0-9]{10}$/);
  });

  it("uses a different ${uniq} each attempt", async () => {
    const spec = httpCase({
      effect: "write",
      steps: [{ request: { method: "POST", path: "/items", body: { name: "n-${uniq}" } } }],
    });
    await run(spec, { environment: environment() });
    await run(spec, { environment: environment() });
    const names = [...app.items.values()].map((item) => item.name);
    expect(new Set(names).size).toBe(2);
  });

  describe("safety", () => {
    it("refuses a write in a read-only environment before sending anything", async () => {
      const spec = httpCase({
        effect: "write",
        steps: [{ request: { method: "POST", path: "/items", body: { name: "x" } } }],
      });
      const result = await run(spec, { environment: environment({ writes: false }) });
      expect(result).toMatchObject({ status: "skip", fail_code: "precondition_failed" });
      expect(app.requests).toHaveLength(0);
    });

    it("refuses an absolute URL on another origin and never sends the credential", async () => {
      const spec = httpCase({
        steps: [{ request: { method: "GET", path: "http://other.example/steal" } }],
      });
      const result = await run(spec, { environment: environment() });
      expect(result).toMatchObject({ status: "fail", fail_code: "precondition_failed" });
      expect(result.fail_reason).toContain("leaves the environment origin");
    });

    it("keeps a //host path on the base origin", async () => {
      const spec = httpCase({
        steps: [
          {
            request: { method: "GET", path: "//other.example/me" },
            expect: [{ status: [200, 404] }],
          },
        ],
      });
      const result = await run(spec, { environment: environment() });
      expect(result.status).toBe("pass");
      expect(app.requests.at(-1)?.url).toBe("//other.example/me");
    });

    it("rejects a path that is not rooted", async () => {
      const result = await run(httpCase({ steps: [{ request: { method: "GET", path: "me" } }] }), {
        environment: environment(),
      });
      expect(result).toMatchObject({ status: "fail", fail_code: "invalid_request" });
    });

    it("refuses an env placeholder in the URL", async () => {
      const spec = httpCase({
        steps: [
          { request: { method: "GET", path: "/echo", query: { key: "${env.QA_ADMIN_TOKEN}" } } },
        ],
      });
      const result = await run(spec, { environment: environment() });
      expect(result).toMatchObject({ status: "fail", fail_code: "invalid_request" });
      expect(app.requests).toHaveLength(0);
    });

    it("requires confirm for a mutating request in an irreversible case", async () => {
      const spec = httpCase({
        effect: "irreversible",
        steps: [{ request: { method: "DELETE", path: "/items/x" }, expect: [{ status: 404 }] }],
      });
      const refused = await run(spec, { environment: environment() });
      expect(refused).toMatchObject({ status: "fail", fail_code: "precondition_failed" });

      const confirmed = httpCase({
        effect: "irreversible",
        steps: [
          {
            request: { method: "DELETE", path: "/items/x" },
            confirm: true,
            expect: [{ status: 404 }],
          },
        ],
      });
      expect((await run(confirmed, { environment: environment() })).status).toBe("pass");
    });

    it("calls a timed-out write unknown_outcome and does not retry it", async () => {
      const spec = httpCase({
        effect: "write",
        steps: [{ request: { method: "POST", path: "/hang", auth: "none" } }],
      });
      const result = await run(spec, { environment: environment(), timeoutMs: 150 });
      expect(result).toMatchObject({ status: "fail", fail_code: "unknown_outcome" });
      expect(app.requests.filter((request) => request.url === "/hang")).toHaveLength(1);
    });

    it("reports a server that is not running as an error with a next step", async () => {
      const closed = await startFixtureApp();
      const url = closed.baseUrl;
      await closed.close();
      const result = await run(httpCase({}), {
        baseUrl: url,
        environment: environment({ baseUrl: url, origin: url }),
      });
      expect(result).toMatchObject({ status: "error", fail_code: "harness_error" });
      expect(result.next?.join(" ")).toContain("server is running");
    });
  });

  describe("secrets", () => {
    it("scrubs the credential from results and evidence", async () => {
      const root = mkdtempSync(join(tmpdir(), "portolan-http-evidence-"));
      dirs.push(root);
      const spec = httpCase({
        steps: [
          {
            request: { method: "GET", path: "/echo", auth: undefined },
            expect: [{ json: { path: "query.nope", exists: true } }],
          },
        ],
      });

      const result = await run(spec, {
        environment: environment(),
        evidenceRoot: root,
        runId: "r1",
        redact: ["password", "token", "secret", "authorization", "cookie"],
      });

      expect(result.status).toBe("fail");
      expect(result.evidence_dir).toBeDefined();
      const dir = result.evidence_dir as string;
      expect(readdirSync(dir).sort()).toEqual(["events.jsonl", "http.jsonl", "result.json"]);

      const everything = ["result.json", "events.jsonl", "http.jsonl"]
        .map((name) => readFileSync(join(dir, name), "utf8"))
        .join("\n");
      expect(everything).not.toContain(TEST_TOKEN);
      expect(JSON.stringify(result)).not.toContain(TEST_TOKEN);
      expect(everything).toContain("[redacted]");
    });

    it("treats a saved token as a secret", async () => {
      const root = mkdtempSync(join(tmpdir(), "portolan-http-evidence-"));
      dirs.push(root);
      const spec = httpCase({
        effect: "write",
        setup: [
          {
            request: {
              method: "POST",
              path: "/auth/token",
              form: { username: "admin", password: "correct-horse" },
            },
            save: { token: "token" },
          },
        ],
        steps: [
          {
            request: {
              method: "GET",
              path: "/echo",
              auth: "none",
              headers: { "x-used": "${save.token}" },
            },
            expect: [{ json: { path: "nope", exists: true } }],
          },
        ],
      });
      const result = await run(spec, {
        environment: environment({ auth: undefined }),
        evidenceRoot: root,
        runId: "r2",
        redact: ["password", "token", "secret", "authorization", "cookie"],
      });
      expect(result.status).toBe("fail");
      const text = readFileSync(join(result.evidence_dir as string, "http.jsonl"), "utf8");
      expect(text).not.toContain(TEST_TOKEN);
    });

    it("writes no evidence for a pass unless asked for all", async () => {
      const root = mkdtempSync(join(tmpdir(), "portolan-http-evidence-"));
      dirs.push(root);
      const spec = httpCase({ expect: [{ status: 200 }] });

      const quiet = await run(spec, { environment: environment(), evidenceRoot: root, runId: "q" });
      expect(quiet.evidence_dir).toBeUndefined();
      expect(existsSync(join(root, "q"))).toBe(false);

      const loud = await run(spec, {
        environment: environment(),
        evidenceRoot: root,
        runId: "a",
        evidence: "all",
      });
      expect(loud.evidence_dir).toBeDefined();
    });
  });

  it("refuses a browser case for a profile that has only API credentials", async () => {
    const ui = parseCase({
      schema: 1,
      id: "ui/home",
      title: "home",
      suite: "ui",
      effect: "read",
      steps: [{ goto: "/" }],
    });
    const result = await run(ui, { environment: environment() });
    expect(result).toMatchObject({ status: "fail", fail_code: "auth_missing" });
  });
});

describe("failures that must not abort a run or skip cleanup", () => {
  it("a bad placeholder in a case-level check fails that case, and teardown still runs", async () => {
    const spec = httpCase({
      effect: "write",
      steps: [
        {
          request: { method: "POST", path: "/items", body: { name: "n-${uniq}" } },
          save: { id: "id" },
        },
      ],
      expect: [{ json: { path: "name", equals: "${save.typo}" } }],
      teardown: [{ request: { method: "DELETE", path: "/items/${save.id}" } }],
    });
    const result = await run(spec, { environment: environment() });
    expect(result.status).toBe("fail");
    expect(result.fail_reason).toMatch(/no value named "typo"/);
    expect(app.items.size).toBe(0);
  });

  it("a check that cannot be evaluated does not lose the id the step created", async () => {
    const spec = httpCase({
      effect: "write",
      steps: [
        {
          request: { method: "POST", path: "/items", body: { name: "n-${uniq}" } },
          save: { id: "id" },
          expect: [{ json: { path: "name", equals: "${save.typo}" } }],
        },
      ],
      teardown: [{ request: { method: "DELETE", path: "/items/${save.id}" } }],
    });
    const result = await run(spec, { environment: environment() });
    expect(result.status).toBe("fail");
    expect(app.items.size).toBe(0);
  });

  it("a teardown that names a value no step saves fails, instead of passing and leaking", async () => {
    const spec = httpCase({
      effect: "write",
      steps: [
        {
          request: { method: "POST", path: "/items", body: { name: "n-${uniq}" } },
          save: { id: "id" },
        },
      ],
      teardown: [{ request: { method: "DELETE", path: "/items/${save.idd}" } }],
    });
    const result = await run(spec, { environment: environment() });
    expect(result.status).toBe("fail");
    expect(result.fail_reason).toMatch(/idd/);
  });

  it("an unknown_outcome write is not sent again by --repeat", async () => {
    const spec = httpCase({
      effect: "write",
      steps: [{ request: { method: "POST", path: "/hang", auth: "none" } }],
    });
    const result = await run(spec, { environment: environment(), timeoutMs: 150, repeat: 3 });
    expect(result.fail_code).toBe("unknown_outcome");
    expect(app.requests.filter((request) => request.url === "/hang")).toHaveLength(1);
  });

  it("a profile named like an Object.prototype member is missing credentials, not no credentials", async () => {
    const spec = httpCase({
      steps: [{ request: { method: "GET", path: "/me", auth: "constructor" } }],
    });
    const result = await run(spec, {
      environment: environment({
        profileAuth: { admin: { type: "bearer", env: "QA_ADMIN_TOKEN" } },
      }),
    });
    expect(result.fail_code).toBe("auth_missing");
  });
});
