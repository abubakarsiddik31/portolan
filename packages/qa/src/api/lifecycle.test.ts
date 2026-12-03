import { afterEach, describe, expect, it } from "vitest";

import type { RunEnvironment } from "../environments.js";
import { type CaseResult, runCases } from "../runner.js";
import type { QaCase } from "../spec.js";
import {
  FIXTURE_OPENAPI,
  type FixtureApp,
  OTHER_TOKEN,
  startFixtureApp,
  TEST_TOKEN,
} from "./app.testkit.js";
import { DEFAULT_LATENCY_MS } from "./derive.js";
import { inferChains } from "./lifecycle.js";
import { parseOpenApi } from "./openapi.js";
import { deriveSuite } from "./suite.js";

const spec = parseOpenApi(FIXTURE_OPENAPI, "openapi.yaml");
const base = { file: "openapi.yaml", latencyMs: DEFAULT_LATENCY_MS, maxInvalid: 8 };
const withProfiles = { ...base, profiles: ["admin", "other"] as [string, string] };

const apps: FixtureApp[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

describe("inferChains", () => {
  it("finds the items resource, its operations, and where the id is", () => {
    const { chains, blocked } = inferChains(spec);
    expect(blocked).toEqual([]);
    expect(chains).toHaveLength(1);
    expect(chains[0]).toMatchObject({
      resource: "items",
      idParam: "id",
      idPath: "id",
      listPath: "items",
    });
    expect(chains[0]?.create.id).toBe("createItem");
    expect(chains[0]?.get?.id).toBe("getItem");
    expect(chains[0]?.update?.id).toBe("updateItem");
    expect(chains[0]?.remove?.id).toBe("deleteItem");
    expect(chains[0]?.list?.id).toBe("listItems");
  });

  it("does not guess when the create response documents no id", () => {
    const noId = parseOpenApi(
      FIXTURE_OPENAPI.replace(
        '        "201":\n          description: created\n          content:\n            application/json:\n              schema:\n                $ref: "#/components/schemas/Item"',
        '        "201":\n          description: created',
      ),
      "openapi.yaml",
    );
    const { chains, blocked } = inferChains(noId);
    expect(chains).toEqual([]);
    expect(blocked[0]?.reason).toMatch(/no id property/);
  });

  it("an operation marked skip leaves the chain", () => {
    const skipped = parseOpenApi(
      FIXTURE_OPENAPI.replace(
        "operationId: deleteItem\n",
        "operationId: deleteItem\n      x-portolan-qa:\n        skip: never delete in dev\n",
      ),
      "openapi.yaml",
    );
    expect(inferChains(skipped).chains[0]?.remove).toBeUndefined();
  });
});

describe("deriveSuite: stateful cases", () => {
  const suite = deriveSuite(spec, withProfiles);
  const ids = suite.cases.map((item) => item.id);
  const byId = (id: string) => suite.cases.find((item) => item.id === id) as QaCase;

  it("adds lifecycle, list, idempotency, authorization and invalid-update cases", () => {
    expect(ids).toEqual(
      expect.arrayContaining([
        "api/items/lifecycle",
        "api/items/list",
        "api/items/idempotency/delete",
        "api/items/idempotency/put",
        "api/items/idempotency/key-replay",
        "api/items/authz",
        "api/items/invalid/updateitem/missing-name",
        "api/items/invalid/updateitem/too-long-name",
      ]),
    );
  });

  it("the lifecycle follows the id, checks the read matches the write, and cleans up", () => {
    const lifecycle = byId("api/items/lifecycle");
    expect(lifecycle.effect).toBe("write");
    expect(
      lifecycle.steps.map((step) =>
        "request" in step ? `${step.request.method} ${step.request.path}` : "",
      ),
    ).toEqual([
      "POST /items",
      "GET /items/${save.id}",
      "PUT /items/${save.id}",
      "GET /items/${save.id}",
      "DELETE /items/${save.id}",
      "GET /items/${save.id}",
    ]);
    expect(lifecycle.steps[0]).toMatchObject({ save: { id: "id" }, expect: [{ status: 201 }] });
    expect(lifecycle.steps[1]).toMatchObject({
      expect: expect.arrayContaining([{ json: { path: "name", equals: "qa-${uniq}" } }]),
    });
    expect(lifecycle.steps[5]).toMatchObject({ expect: [{ status: [404, 410] }] });
    expect(lifecycle.teardown?.[0]).toMatchObject({
      request: { method: "DELETE", path: "/items/${save.id}" },
      expect: [{ status: [200, 202, 204, 404, 410] }],
    });
    expect(lifecycle.tags).not.toContain("no-cleanup");
  });

  it("an update changes the value, so a read after it can tell", () => {
    const update = byId("api/items/lifecycle").steps[2];
    expect(JSON.stringify(update)).toContain("qa-${uniq.upd}");
  });

  it("an invalid update runs against a resource that exists, so a 4xx is the validation", () => {
    const invalid = byId("api/items/invalid/updateitem/missing-name");
    expect(invalid.setup[0]).toMatchObject({ request: { method: "POST", path: "/items" } });
    expect(invalid.steps[0]).toMatchObject({ expect: [{ status: [400, 422] }] });
    expect(invalid.tags).toEqual(expect.arrayContaining(["api:invalid", "op:updateItem"]));
    // and it does not claim to cover the create operation's invalid input
    expect(invalid.tags).not.toContain("op:createItem");
  });

  it("authorization names both profiles and says what to configure", () => {
    const authz = byId("api/items/authz");
    expect(authz.steps.map((step) => ("request" in step ? step.request.auth : undefined))).toEqual([
      "admin",
      "other",
      "other",
      "other",
      "admin",
    ]);
    expect(authz.notes).toMatch(/profiles "admin" and "other"/);
  });

  it("without two profiles the authorization checks are listed as uncovered, with how to add them", () => {
    const none = deriveSuite(spec, base);
    expect(none.cases.some((item) => item.id === "api/items/authz")).toBe(false);
    expect(none.uncovered).toContainEqual(
      expect.objectContaining({
        operation: "createItem",
        check: "authz",
        reason: expect.stringContaining("--profiles A,B"),
      }),
    );
  });

  it("clears the gaps the stateful cases close, and keeps the ones they do not", () => {
    const gaps = suite.uncovered.map((item) => `${item.operation}:${item.check}`);
    expect(gaps).not.toContain("getItem:happy");
    expect(gaps).not.toContain("updateItem:happy");
    expect(gaps).toContain("createToken:happy");
  });

  it("a resource with no delete is followed but flagged as leaving data behind", () => {
    const noDelete = parseOpenApi(
      FIXTURE_OPENAPI.replace(
        "operationId: deleteItem\n",
        "operationId: deleteItem\n      x-portolan-qa:\n        skip: no\n",
      ),
      "openapi.yaml",
    );
    const lifecycle = deriveSuite(noDelete, base).cases.find(
      (item) => item.id === "api/items/lifecycle",
    ) as QaCase;
    expect(lifecycle.teardown).toBeUndefined();
    expect(lifecycle.tags).toContain("no-cleanup");
    expect(lifecycle.notes).toMatch(/no delete/);
  });
});

function environment(app: FixtureApp): RunEnvironment {
  return {
    name: "dev",
    profile: "admin",
    baseUrl: app.baseUrl,
    origin: app.baseUrl,
    writes: true,
    auth: { type: "bearer", env: "QA_ADMIN_TOKEN" },
    profileAuth: {
      admin: { type: "bearer", env: "QA_ADMIN_TOKEN" },
      other: { type: "bearer", env: "QA_OTHER_TOKEN" },
    },
  };
}

async function runStateful(app: FixtureApp): Promise<CaseResult[]> {
  const suite = deriveSuite(spec, withProfiles);
  const outcome = await runCases({
    baseUrl: app.baseUrl,
    cases: suite.cases.filter((item) => item.id.startsWith("api/items/")),
    allowUnverified: true,
    timeoutMs: 2_000,
    env: { QA_ADMIN_TOKEN: TEST_TOKEN, QA_OTHER_TOKEN: OTHER_TOKEN },
    environment: environment(app),
  });
  return outcome.results;
}

const failedIds = (results: CaseResult[]) =>
  results.filter((item) => item.status === "fail").map((item) => item.case_id);

describe("the stateful suite against the fixture API", () => {
  it("passes against a correct API and leaves nothing behind", async () => {
    const app = await startFixtureApp();
    apps.push(app);
    const results = await runStateful(app);

    expect(
      results
        .filter((item) => item.status !== "pass")
        .map((item) => `${item.case_id}: ${item.fail_reason}`),
    ).toEqual([]);
    expect(results.length).toBeGreaterThan(10);
    expect(app.items.size).toBe(0);
  });

  it("catches a delete that does not delete", async () => {
    const app = await startFixtureApp({ deleteLeaks: true });
    apps.push(app);
    const failed = failedIds(await runStateful(app));
    expect(failed).toContain("api/items/lifecycle");
    expect(failed).toContain("api/items/list");
  });

  it("catches an API that lets another account reach someone's item, and still cleans up", async () => {
    const app = await startFixtureApp({ noOwnerCheck: true });
    apps.push(app);
    const results = await runStateful(app);
    expect(failedIds(results)).toEqual(["api/items/authz"]);
    expect(results.find((item) => item.case_id === "api/items/authz")?.fail_reason).toMatch(
      /status was 200, expected 403 or 404/,
    );
    // the failing case's teardown still removed what it created
    expect(app.items.size).toBe(0);
  });

  it("catches an API that ignores the Idempotency-Key, and cleans up both resources", async () => {
    const app = await startFixtureApp({ ignoreIdempotencyKey: true });
    apps.push(app);
    const results = await runStateful(app);
    expect(failedIds(results)).toEqual(["api/items/idempotency/key-replay"]);
    expect(app.items.size).toBe(0);
  });

  it("catches a list that keeps showing a deleted item", async () => {
    const app = await startFixtureApp({ staleList: true });
    apps.push(app);
    const failed = failedIds(await runStateful(app));
    expect(failed).toEqual(["api/items/list"]);
  });

  it("accepting invalid create input does not disturb the update or lifecycle cases", async () => {
    const app = await startFixtureApp({ acceptInvalid: true });
    apps.push(app);
    // acceptInvalid only affects create, which these stateful cases never send invalid
    expect(failedIds(await runStateful(app))).toEqual([]);
  });
});
