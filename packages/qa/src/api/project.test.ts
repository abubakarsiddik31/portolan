import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { mergeQaConfig, type QaConfig } from "../config.js";
import { parseEnvironments } from "../environments.js";
import { QaService } from "../service.js";
import { FIXTURE_OPENAPI, type FixtureApp, startFixtureApp, TEST_TOKEN } from "./app.testkit.js";
import { apiCoverage, apiGenerate, apiInit, apiPlan, readApiState } from "./project.js";

let app: FixtureApp;
let service: QaService | undefined;
let root: string;
const dirs: string[] = [];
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
});
afterEach(() => {
  service?.close();
  service = undefined;
  if (saved === undefined) delete process.env.QA_ADMIN_TOKEN;
  else process.env.QA_ADMIN_TOKEN = saved;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(): { config: QaConfig; service: QaService } {
  root = mkdtempSync(join(tmpdir(), "portolan-api-project-"));
  dirs.push(root);
  writeFileSync(join(root, "openapi.yaml"), FIXTURE_OPENAPI);

  const config: QaConfig = {
    ...mergeQaConfig(root, { baseUrl: app.baseUrl, database: ":memory:", timeoutMs: 2_000 }),
    environments: parseEnvironments({
      dev: {
        baseUrl: app.baseUrl,
        writes: true,
        auth: { admin: { type: "bearer", env: "QA_ADMIN_TOKEN" } },
      },
    }),
  };
  service = new QaService(config, {
    createSubstrate: () => {
      throw new Error("a browser was launched");
    },
  });
  return { config, service };
}

describe("qa api", () => {
  it("init records the spec, plan shows the suite and its gaps, nothing is written yet", async () => {
    const { config } = project();
    const init = await apiInit(config, { spec: "openapi.yaml" });
    expect(init).toMatchObject({ spec: "openapi.yaml", title: "Fixture API", operations: 7 });

    const plan = apiPlan(config);
    expect(plan.operations).toBe(7);
    expect(plan.by_check).toMatchObject({
      happy: expect.any(Number),
      invalid: expect.any(Number),
      auth: expect.any(Number),
    });
    expect(plan.writes).toBeGreaterThan(0);
    expect(plan.without_cleanup).toContain("api/createitem/happy");
    expect(plan.uncovered.map((item) => item.operation)).toEqual(
      expect.arrayContaining(["createItem", "createToken"]),
    );
    expect(service?.list()).toHaveLength(0);
  });

  it("an unknown spec file or no init is a clear error", async () => {
    const { config } = project();
    await expect(apiInit(config, { spec: "missing.yaml" })).rejects.toThrow(/does not exist/);
    expect(() => apiPlan(config)).toThrow(/no OpenAPI spec is set up/);
  });

  it("init from a URL saves a copy next to the cases", async () => {
    const { config } = project();
    const fetchImpl = (async () =>
      new Response(FIXTURE_OPENAPI, { status: 200 })) as unknown as typeof fetch;
    const init = await apiInit(config, { spec: "https://example.test/openapi.yaml", fetchImpl });
    expect(init.spec).toBe(".portolan/qa/openapi.yaml");
    expect(readFileSync(join(root, init.spec), "utf8")).toContain("Fixture API");

    const failing = (async () => new Response("no", { status: 404 })) as unknown as typeof fetch;
    await expect(
      apiInit(config, { spec: "https://example.test/x.yaml", fetchImpl: failing }),
    ).rejects.toThrow(/answered 404/);
  });

  it("generate writes draft cases, the generated suite verifies against the API, and coverage reports it", async () => {
    const { config, service } = project();
    await apiInit(config, { spec: "openapi.yaml" });

    const report = apiGenerate(config, service);
    expect(report.written.length).toBeGreaterThan(8);
    expect(report.kept).toEqual([]);
    expect(service.list({ suite: "api" }).every((row) => row.status === "draft")).toBe(true);

    // Replays three times, each with fresh ${uniq} values, so creates never collide.
    const verified = await service.verify({ suite: "api" }, { env: "dev", as: "admin" });
    expect(
      verified.filter((item) => !item.verified).map((item) => `${item.case_id}: ${item.reason}`),
    ).toEqual([]);

    const coverage = apiCoverage(config, service);
    expect(coverage.rows.find((row) => row.operation === "getMe")?.checks).toMatchObject({
      happy: { state: "covered", verified: 1 },
      auth: { state: "covered", cases: 2 },
      invalid: { state: "n/a" },
    });
    expect(coverage.rows.find((row) => row.operation === "getItem")?.checks.happy).toMatchObject({
      state: "covered",
    });
    expect(
      coverage.rows.find((row) => row.operation === "createToken")?.checks.happy,
    ).toMatchObject({
      state: "uncovered",
      reason: expect.stringContaining("password"),
    });
    expect(coverage.summary.covered).toBeGreaterThan(8);
  }, 60_000);

  it("generating again changes nothing; a hand-edited case is kept, never overwritten", async () => {
    const { config, service } = project();
    await apiInit(config, { spec: "openapi.yaml" });
    apiGenerate(config, service);

    const again = apiGenerate(config, service);
    expect(again.written).toEqual([]);
    expect(again.updated).toEqual([]);

    const path = join(config.cases, "api/getme/happy.json");
    const edited = JSON.parse(readFileSync(path, "utf8")) as { title: string };
    edited.title = "my own title";
    writeFileSync(path, JSON.stringify(edited));
    // and a spec change that would alter it
    writeFileSync(
      join(root, "openapi.yaml"),
      FIXTURE_OPENAPI.replace(
        "x-portolan-qa:\n  latency_ms: 2000",
        "x-portolan-qa:\n  latency_ms: 1000",
      ),
    );

    const next = apiGenerate(config, service);
    expect(next.kept).toContain("api/getme/happy");
    expect(JSON.parse(readFileSync(path, "utf8")).title).toBe("my own title");
    // the untouched ones follow the spec
    expect(next.updated).toContain("api/listitems/happy");
  });

  it("sync updates changed operations, lists new ones without adding, and reports removed ones as stale", async () => {
    const { config, service } = project();
    await apiInit(config, { spec: "openapi.yaml" });
    apiGenerate(config, service);

    const changed = FIXTURE_OPENAPI.replace("maxLength: 50", "maxLength: 40").replace(
      "  /me:\n    get:\n      operationId: getMe\n",
      "  /me2:\n    get:\n      operationId: getMeTwo\n",
    );
    writeFileSync(join(root, "openapi.yaml"), changed);

    const sync = apiGenerate(config, service, { onlyChanged: true });
    expect(sync.operations).toMatchObject({
      added: ["getMeTwo"],
      changed: ["createItem", "updateItem"],
      removed: ["getMe"],
    });
    expect(sync.written).toEqual([]);
    expect(sync.updated).toEqual(expect.arrayContaining(["api/createitem/invalid/too-long-name"]));
    expect(sync.stale).toContain("api/getme/happy");
    expect(service.list().some((row) => row.id.startsWith("api/getmetwo/"))).toBe(false);

    const full = apiGenerate(config, service, { prune: true });
    expect(full.written.some((id) => id.startsWith("api/getmetwo/"))).toBe(true);
    expect(full.pruned).toContain("api/getme/happy");
    expect(readApiState(config)?.operations.getMeTwo).toBeDefined();
  });

  it("dry-run writes nothing", async () => {
    const { config, service } = project();
    await apiInit(config, { spec: "openapi.yaml" });
    const report = apiGenerate(config, service, { dryRun: true });
    expect(report.written.length).toBeGreaterThan(0);
    expect(service.list()).toHaveLength(0);
    expect(readApiState(config)?.operations).toEqual({});
  });
});

describe("qa api init, hardened", () => {
  it("confine refuses a spec outside the project; a metadata address is refused", async () => {
    const { config } = project();
    await expect(
      apiInit(config, { spec: join(root, "..", "elsewhere.yaml"), confine: true }),
    ).rejects.toThrow(/inside the project/);
    await expect(
      apiInit(config, { spec: "http://169.254.169.254/latest/meta-data/" }),
    ).rejects.toThrow(/metadata/);
  });

  it("a failed URL import leaves the spec the cases came from alone, and keeps what was generated", async () => {
    const { config, service } = project();
    await apiInit(config, { spec: "openapi.yaml" });
    apiGenerate(config, service);
    const before = readApiState(config);

    const fetchImpl = (async () =>
      new Response("not: [valid", { status: 200 })) as unknown as typeof fetch;
    await expect(
      apiInit(config, { spec: "https://example.test/x.yaml", fetchImpl }),
    ).rejects.toThrow();
    expect(readApiState(config)).toEqual(before);

    // Switching the spec to a good URL copy keeps the memory of generated cases.
    const good = (async () =>
      new Response(FIXTURE_OPENAPI, { status: 200 })) as unknown as typeof fetch;
    await apiInit(config, { spec: "https://example.test/openapi.yaml", fetchImpl: good });
    const after = readApiState(config);
    expect(after?.spec).toBe(".portolan/qa/openapi.yaml");
    expect(Object.keys(after?.cases ?? {})).toEqual(Object.keys(before?.cases ?? {}));
    expect(apiGenerate(config, service).written).toEqual([]);
  });
  it("a scoped generate writes only the named operations and leaves the rest as new", async () => {
    const { config, service } = project();
    await apiInit(config, { spec: "openapi.yaml" });

    const scoped = apiGenerate(config, service, { operations: ["getMe"] });
    expect(scoped.written.length).toBeGreaterThan(0);
    expect(scoped.written.every((id) => id.startsWith("api/getme/"))).toBe(true);
    expect(scoped.stale).toEqual([]);

    // the other operations are still unknown to the project, so a full generate adds them
    expect(Object.keys(readApiState(config)?.operations ?? {})).toEqual(["getMe"]);
    const full = apiGenerate(config, service);
    expect(full.operations.added).not.toContain("getMe");
    expect(full.written.some((id) => id.startsWith("api/createitem/"))).toBe(true);

    expect(() => apiGenerate(config, service, { operations: ["nope"] })).toThrow(
      /no operation nope/,
    );
  });
});
