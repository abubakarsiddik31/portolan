import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { FIXTURE_OPENAPI, type FixtureApp, startFixtureApp } from "./api/app.testkit.js";
import { mergeQaConfig } from "./config.js";
import { createQaMcpServer } from "./mcp.js";
import { QaService } from "./service.js";

let app: FixtureApp;
const dirs: string[] = [];
const services: QaService[] = [];

beforeAll(async () => {
  app = await startFixtureApp({ ignoreAuth: true });
});
afterAll(async () => {
  await app.close();
});
afterEach(() => {
  for (const service of services.splice(0)) service.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Reply = {
  ok: boolean;
  result?: Record<string, any>;
  error?: { code: string; message: string };
};

async function connect(tools: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "portolan-mcp-change-"));
  dirs.push(root);
  writeFileSync(join(root, "openapi.yaml"), FIXTURE_OPENAPI);
  const config = mergeQaConfig(root, { baseUrl: app.baseUrl, database: ":memory:", tools });
  const service = new QaService(config, {
    createSubstrate: () => {
      throw new Error("a browser was launched");
    },
  });
  services.push(service);

  const server = createQaMcpServer(service);
  const client = new Client({ name: "test", version: "0.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);

  const sizes: number[] = [];
  const call = async (name: string, args: Record<string, unknown> = {}): Promise<Reply> => {
    const response = await client.callTool({ name, arguments: args });
    const body = (response.content as { text: string }[])[0]?.text ?? "{}";
    if (!body.startsWith("{")) throw new Error(`${name}: ${body}`);
    sizes.push(body.length);
    return JSON.parse(body) as Reply;
  };
  return { call, client, config, service, sizes };
}

const httpCase = (id: string, status: number) => ({
  schema: 1,
  id,
  title: id,
  suite: "api",
  effect: "read",
  mode: "http",
  steps: [{ request: { method: "GET", path: "/me" } }],
  expect: [{ status }],
});

describe("change QA over MCP", () => {
  it("lists the change tools", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "qa_change_start",
        "qa_change_update",
        "qa_change_status",
        "qa_change_verdict",
        "qa_change_record",
      ]),
    );
  });

  it("an agent can test a change with tools only, and cannot talk its way to a pass", async () => {
    const { call, config, sizes } = await connect();

    const started = await call("qa_change_start", {
      title: "Profile endpoint",
      criteria: ["GET /me returns the profile", "the profile is private to its owner"],
    });
    expect(started.ok).toBe(true);
    expect(started.result?.next).toBeDefined();

    // design: one condition per criterion, one of them critical
    const designed = await call("qa_change_update", {
      id: "profile-endpoint",
      ops: [
        {
          op: "condition.add",
          statement: "GET /me answers 200",
          technique: "equivalence",
          risk: "high",
          criterion: "k1",
        },
        {
          op: "condition.add",
          statement: "another account cannot read it",
          technique: "authz",
          risk: "critical",
          criterion: "k2",
        },
      ],
    });
    expect(designed.result?.created).toEqual(["c1", "c2"]);

    // nothing has run: the verdict is blocked and names what to do
    let verdict = await call("qa_change_verdict", { id: "profile-endpoint" });
    expect(verdict.result?.verdict.state).toBe("blocked");
    expect(verdict.result?.next.join(" ")).toContain("c1");

    // an agent cannot claim a result for a run that did not happen
    const forged = await call("qa_change_update", {
      id: "profile-endpoint",
      ops: [{ op: "check.case", run_id: "made-up", case_id: "api/me", conditions: ["c1"] }],
    });
    expect(forged).toMatchObject({ ok: false, error: { code: "invalid_request" } });

    // run real cases through the harness and link the results
    await call("qa_case_write", { case: httpCase("api/me-ok", 200) });
    await call("qa_case_write", { case: httpCase("api/me-private", 403) });
    const run = await call("qa_run", {
      cases: ["api/me-ok", "api/me-private"],
      allow_unverified: true,
    });
    expect(run.ok).toBe(true);
    const runId = run.result?.run_id as string;

    const linked = await call("qa_change_update", {
      id: "profile-endpoint",
      ops: [
        { op: "check.case", run_id: runId, case_id: "api/me-ok", conditions: ["c1"] },
        { op: "check.case", run_id: runId, case_id: "api/me-private", conditions: ["c2"] },
      ],
    });
    expect(linked.ok).toBe(true);

    // the private case failed (the app ignores auth): the verdict is fail and asks for a finding
    verdict = await call("qa_change_verdict", { id: "profile-endpoint" });
    expect(verdict.result?.verdict.state).toBe("fail");
    expect(verdict.result?.next.join(" ")).toMatch(/finding/);

    await call("qa_change_update", {
      id: "profile-endpoint",
      ops: [
        {
          op: "finding.add",
          severity: "critical",
          title: "profile readable without the owner's credential",
          steps: ["GET /me as another account"],
          expected: "403",
          actual: "200",
          condition: "c2",
          check: "x2",
        },
      ],
    });
    expect(
      (await call("qa_change_verdict", { id: "profile-endpoint", finish: true })).result,
    ).toMatchObject({
      issued: true,
      verdict: { state: "fail" },
    });

    const record = await call("qa_change_record", { id: "profile-endpoint" });
    const markdown = record.result?.markdown as string;
    expect(markdown).toContain("**Verdict: fail**");
    expect(markdown).toContain("profile readable without the owner's credential");
    expect(
      readFileSync(join(config.root, ".portolan", "qa", "records", "profile-endpoint.md"), "utf8"),
    ).toBe(markdown);

    // every reply is small enough to be cheap in an agent's context
    expect(Math.max(...sizes)).toBeLessThan(6_000);
  });

  it("scopes a change from the spec, designs it, builds only its cases, and links a run in one call", async () => {
    const { call, service } = await connect();

    // a record with no spec to scope from says what to do, and still works
    const bare = await call("qa_change_start", { title: "No spec yet", criteria: ["works"] });
    expect(bare.result?.next.join(" ")).toMatch(/no OpenAPI spec/);
    expect(await call("qa_change_design", { id: "no-spec-yet" })).toMatchObject({
      ok: false,
      error: { code: "precondition_failed" },
    });

    await call("qa_api_import", { spec: "openapi.yaml" });
    const started = await call("qa_change_start", {
      title: "Items API",
      criteria: ["items can be created and listed"],
    });
    expect(started.result?.record.scope.operations).toMatchObject({ source: "state" });
    expect(started.result?.record.scope.operations.added).toContain("listItems");

    // the plan is shown first: nothing is written until apply
    const proposal = await call("qa_change_design", { id: "items-api" });
    expect(proposal.result?.proposed.length).toBeGreaterThan(10);
    expect(proposal.result?.applied).toEqual([]);
    expect((await call("qa_change_status", { id: "items-api" })).result?.counts.conditions).toBe(0);

    const applied = await call("qa_change_design", { id: "items-api", apply: true });
    expect(applied.result?.applied.length).toBe(proposal.result?.proposed.length);
    // applying twice adds nothing new
    expect(
      (await call("qa_change_design", { id: "items-api", apply: true })).result?.proposed,
    ).toEqual([]);

    // attach the criterion to the conditions that test it
    const status = await call("qa_change_status", { id: "items-api" });
    const happyList = status.result?.conditions.find((c: any) =>
      c.statement.includes("GET /items "),
    );
    await call("qa_change_update", {
      id: "items-api",
      ops: [{ op: "condition.set", id: happyList.id, criterion: "k1" }],
    });

    // generate cases for this change only
    const generated = await call("qa_api_generate", { for_change: "items-api" });
    expect(generated.ok).toBe(true);
    expect((generated.result?.written as string[] | undefined)?.length).toBeGreaterThan(0);
    expect(service.list().length).toBeGreaterThan(0);
    expect((await call("qa_api_generate", { operations: ["nope"] })).error?.code).toBe("not_found");

    // run, then link every result by operation and check class in one call
    const run = await call("qa_run", { tag: "api:happy", allow_unverified: true });
    const linked = await call("qa_change_update", {
      id: "items-api",
      ops: [{ op: "check.run", run_id: run.result?.run_id }],
    });
    expect(linked.ok).toBe(true);
    expect(linked.result?.notes.join(" ")).toMatch(/linked \d+ case result/);
    const after = await call("qa_change_status", { id: "items-api" });
    expect(after.result?.counts.checks).toBeGreaterThan(0);
    expect(after.result?.conditions.find((c: any) => c.id === happyList.id).state).toBe("passing");
  });

  it("runs a declared test tool and imports a result, both read from JUnit and attached as evidence", async () => {
    const report = (xml: string, exit = 0) => [
      process.execPath,
      "-e",
      `require("fs").writeFileSync(process.argv[1], ${JSON.stringify(xml)}); process.exit(${exit})`,
      "{report}",
    ];
    const green = '<testsuite><testcase classname="t" name="create"/></testsuite>';
    const red =
      '<testsuite><testcase classname="t" name="create"><failure message="201 != 422"/></testcase></testsuite>';
    const { call, config } = await connect({
      pytest: { command: report(green), description: "backend tests" },
      broken: { command: report(red, 1) },
    });

    expect((await call("qa_tools")).result?.tools).toEqual([
      { name: "pytest", description: "backend tests", writes: false, report: "junit" },
      { name: "broken", writes: false, report: "junit" },
    ]);

    await call("qa_change_start", { title: "Notes", criteria: ["notes can be created"] });
    await call("qa_change_update", {
      id: "notes",
      ops: [
        {
          op: "condition.add",
          statement: "create works",
          technique: "equivalence",
          risk: "high",
          criterion: "k1",
        },
      ],
    });

    // a manual note cannot prove a high-risk condition; a tool run can
    await call("qa_change_update", {
      id: "notes",
      ops: [{ op: "check.manual", summary: "looked fine", status: "pass", conditions: ["c1"] }],
    });
    expect((await call("qa_change_verdict", { id: "notes" })).result?.verdict.state).toBe(
      "blocked",
    );

    // naming no condition is refused; an unknown tool says what exists
    expect(
      await call("qa_exec", { tool: "pytest", record: "notes", conditions: [] }),
    ).toMatchObject({ ok: false });
    expect(await call("qa_exec", { tool: "bash" })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });

    const ran = await call("qa_exec", { tool: "pytest", record: "notes", conditions: ["c1"] });
    expect(ran.result).toMatchObject({ status: "pass", standing: "pass" });
    expect(ran.result?.next).toBeDefined();

    // the red tool fails the condition, and the verdict says to record a finding
    const failed = await call("qa_exec", { tool: "broken", record: "notes", conditions: ["c1"] });
    expect(failed.result).toMatchObject({ status: "fail", standing: "fail" });
    expect(failed.result?.failures[0]).toMatchObject({ name: "t::create", message: "201 != 422" });
    expect((await call("qa_change_verdict", { id: "notes" })).result?.next.join(" ")).toMatch(
      /finding/,
    );

    // CI output can be imported instead of re-run
    writeFileSync(join(config.root, "ci.xml"), green);
    const imported = await call("qa_import", {
      junit: "ci.xml",
      record: "notes",
      conditions: ["c1"],
    });
    expect(imported.result).toMatchObject({ status: "pass", standing: "pass" });
    expect(
      await call("qa_import", { junit: "../x.xml", record: "notes", conditions: ["c1"] }),
    ).toMatchObject({ ok: false });

    const markdown = (await call("qa_change_record", { id: "notes" })).result?.markdown as string;
    expect(markdown).toContain("[tool]");
    expect(markdown).toContain("[import]");
  });

  it("status lists records, and an unknown one says how to start", async () => {
    const { call } = await connect();
    expect((await call("qa_change_status")).result).toEqual({ records: [] });
    expect(await call("qa_change_status", { id: "nope" })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
  });
});
