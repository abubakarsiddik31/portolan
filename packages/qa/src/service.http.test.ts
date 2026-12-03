import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { type FixtureApp, startFixtureApp, TEST_TOKEN } from "./api/app.testkit.js";
import { mergeQaConfig } from "./config.js";
import { parseEnvironments } from "./environments.js";
import { QaService } from "./service.js";
import { parseCase, type QaCase } from "./spec.js";

let app: FixtureApp;
let service: QaService | undefined;
const saved = process.env.QA_ADMIN_TOKEN;

beforeAll(async () => {
  app = await startFixtureApp();
});
afterAll(async () => {
  await app.close();
});
beforeEach(() => {
  process.env.QA_ADMIN_TOKEN = TEST_TOKEN;
  app.items.clear();
  app.requests.length = 0;
});
afterEach(() => {
  service?.close();
  service = undefined;
  if (saved === undefined) delete process.env.QA_ADMIN_TOKEN;
  else process.env.QA_ADMIN_TOKEN = saved;
});

function makeService(writes: boolean): QaService {
  const root = mkdtempSync(join(tmpdir(), "portolan-qa-http-"));
  const config = {
    ...mergeQaConfig(root, { baseUrl: app.baseUrl, database: ":memory:", timeoutMs: 1_000 }),
    environments: parseEnvironments({
      dev: {
        baseUrl: app.baseUrl,
        writes,
        auth: { admin: { type: "bearer", env: "QA_ADMIN_TOKEN" } },
      },
    }),
  };
  service = new QaService(config, {
    // A browser must never be needed for an http case.
    createSubstrate: () => {
      throw new Error("a browser was launched");
    },
  });
  return service;
}

const lifecycle = (): QaCase =>
  parseCase({
    schema: 1,
    id: "items/lifecycle",
    title: "create, read and delete an item",
    suite: "api",
    effect: "write",
    mode: "http",
    steps: [
      {
        request: { method: "POST", path: "/items", body: { name: "pen-${uniq}" } },
        save: { id: "id" },
        expect: [{ status: 201 }],
      },
      { request: { method: "GET", path: "/items/${save.id}" }, expect: [{ status: 200 }] },
    ],
    teardown: [{ request: { method: "DELETE", path: "/items/${save.id}" } }],
  });

describe("QaService with http cases", () => {
  it("verifies a write case by replaying it three times without a browser", async () => {
    const qa = makeService(true);
    qa.caseWrite(lifecycle());

    const [report] = await qa.verify({ ids: ["items/lifecycle"] }, { env: "dev" });

    expect(report).toMatchObject({ verified: true, runs: 3 });
    // Each replay used a fresh ${uniq} and cleaned up after itself.
    expect(app.items.size).toBe(0);

    const written = JSON.parse(
      readFileSync(join(qa.config.cases, "items/lifecycle.json"), "utf8"),
    ) as { status: string; verifyRuns: number };
    expect(written).toMatchObject({ status: "verified", verifyRuns: 3 });

    const run = await qa.run({ ids: ["items/lifecycle"] }, { env: "dev" });
    expect(run.summary).toMatchObject({ pass: 1, fail: 0 });
  });

  it("marks a case broken when the API stops behaving, and records the failure", async () => {
    const qa = makeService(true);
    qa.caseWrite(
      parseCase({
        schema: 1,
        id: "items/missing",
        title: "an item that does not exist is found",
        suite: "api",
        effect: "read",
        mode: "http",
        steps: [{ request: { method: "GET", path: "/items/nope" }, expect: [{ status: 200 }] }],
      }),
    );

    const [report] = await qa.verify({ ids: ["items/missing"] }, { env: "dev" });

    expect(report?.verified).toBe(false);
    expect(report?.reason).toContain("assertion_failed");
    expect(qa.list().find((row) => row.id === "items/missing")?.status).toBe("broken");
  });

  it("skips a write case in a read-only environment and does not mark it broken", async () => {
    const qa = makeService(false);
    qa.caseWrite(lifecycle());

    const [report] = await qa.verify({ ids: ["items/lifecycle"] }, { env: "dev" });

    expect(report?.verified).toBe(false);
    expect(report?.results.every((result) => result.status === "skip")).toBe(true);
    expect(qa.list().find((row) => row.id === "items/lifecycle")?.status).not.toBe("broken");
    expect(app.requests.filter((request) => request.method === "POST")).toHaveLength(0);
  });

  it("lists which profiles have API credentials, never their values", () => {
    const qa = makeService(true);
    const environments = qa.environments();
    expect(environments[0]?.profiles).toEqual([
      { name: "admin", session: false, credentials: true },
    ]);
    expect(JSON.stringify(environments)).not.toContain(TEST_TOKEN);
  });

  it("does not add a session-expired hint to an API failure", async () => {
    const qa = makeService(true);
    qa.caseWrite(
      parseCase({
        schema: 1,
        id: "items/bad",
        title: "bad",
        suite: "api",
        effect: "read",
        mode: "http",
        steps: [{ request: { method: "GET", path: "/items/nope" } }],
      }),
    );
    const run = await qa.run({ ids: ["items/bad"] }, { env: "dev", allowUnverified: true });
    const text = JSON.stringify(run.results[0]?.next);
    expect(text).not.toContain("auth login");
  });
});
