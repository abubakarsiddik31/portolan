import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { type FixtureApp, startFixtureApp } from "./api/app.testkit.js";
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

async function connect() {
  const root = mkdtempSync(join(tmpdir(), "portolan-mcp-change-"));
  dirs.push(root);
  const config = mergeQaConfig(root, { baseUrl: app.baseUrl, database: ":memory:" });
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
  return { call, client, config, sizes };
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

  it("status lists records, and an unknown one says how to start", async () => {
    const { call } = await connect();
    expect((await call("qa_change_status")).result).toEqual({ records: [] });
    expect(await call("qa_change_status", { id: "nope" })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
  });
});
