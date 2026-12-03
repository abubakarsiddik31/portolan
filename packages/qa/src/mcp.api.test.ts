import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";

import { FIXTURE_OPENAPI } from "./api/app.testkit.js";
import { mergeQaConfig } from "./config.js";
import { createQaMcpServer } from "./mcp.js";
import { QaService } from "./service.js";

const dirs: string[] = [];
const services: QaService[] = [];

afterEach(() => {
  for (const service of services.splice(0)) service.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function connect() {
  const root = mkdtempSync(join(tmpdir(), "portolan-mcp-api-"));
  dirs.push(root);
  writeFileSync(join(root, "openapi.yaml"), FIXTURE_OPENAPI);
  const config = mergeQaConfig(root, {
    baseUrl: "http://127.0.0.1:1",
    database: ":memory:",
  });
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

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await client.callTool({ name, arguments: args });
    const content = response.content as { type: string; text: string }[];
    return JSON.parse(content[0]?.text ?? "{}") as {
      ok: boolean;
      result?: Record<string, unknown>;
      error?: { code: string; message: string };
    };
  };
  return { call, client, service };
}

describe("API tools over MCP", () => {
  it("lists the four API tools", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    expect(names).toEqual(
      expect.arrayContaining([
        "qa_api_import",
        "qa_api_plan",
        "qa_api_generate",
        "qa_api_coverage",
      ]),
    );
  });

  it("import, plan, generate and coverage work end to end without a browser", async () => {
    const { call, service } = await connect();

    const imported = await call("qa_api_import", { spec: "openapi.yaml" });
    expect(imported.ok).toBe(true);
    expect(imported.result).toMatchObject({ operations: 7, title: "Fixture API" });

    const plan = await call("qa_api_plan");
    expect(plan.result).toMatchObject({ operations: 7 });
    expect(service.list()).toHaveLength(0);

    const preview = await call("qa_api_generate", { dry_run: true });
    expect(preview.ok).toBe(true);
    expect(service.list()).toHaveLength(0);

    const generated = await call("qa_api_generate", { max_invalid: 2 });
    expect(generated.ok).toBe(true);
    expect((generated.result?.written as string[] | undefined)?.length ?? 0).toBeGreaterThan(0);
    expect(service.list().length).toBeGreaterThan(0);
    expect(service.list().every((item) => item.status === "draft")).toBe(true);

    const coverage = await call("qa_api_coverage");
    expect(coverage.ok).toBe(true);
    expect(coverage.result).toHaveProperty("drift");
  });

  it("import can generate in one call", async () => {
    const { call, service } = await connect();
    const result = await call("qa_api_import", { spec: "openapi.yaml", generate: true });
    expect(result.ok).toBe(true);
    expect(result.result).toHaveProperty("generated");
    expect(service.list().length).toBeGreaterThan(0);
  });

  it("a missing spec and planning before import are errors, not crashes", async () => {
    const { call } = await connect();
    expect(await call("qa_api_plan")).toMatchObject({
      ok: false,
      error: { message: expect.stringMatching(/no OpenAPI spec/) },
    });
    expect(await call("qa_api_import", { spec: "nope.yaml" })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
  });
});
