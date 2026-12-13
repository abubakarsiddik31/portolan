import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { runQa } from "./qa.js";

function tempRoot(): string {
  return mkdtempSync(join(tmpdir(), "portolan-qa-cli-"));
}

function configRoot(baseUrl = "http://app"): string {
  const root = tempRoot();
  mkdirSync(join(root, ".portolan"), { recursive: true });
  writeFileSync(
    join(root, ".portolan", "config.json"),
    JSON.stringify({ qa: { baseUrl, database: ":memory:" } }),
    "utf8",
  );
  return root;
}

function capture(): { lines: string[]; out: (line: string) => void } {
  const lines: string[] = [];
  return { lines, out: (line) => void lines.push(line) };
}

describe("runQa generate", () => {
  it("writes a draft case from a spec file", async () => {
    const root = configRoot();
    writeFileSync(
      join(root, "spec.json"),
      JSON.stringify({ title: "Login flow", steps: [{ goto: "/sign-in" }] }),
      "utf8",
    );

    const { lines, out } = capture();
    const code = await runQa(
      [
        "generate",
        "--spec",
        join(root, "spec.json"),
        "--json",
        "--config",
        join(root, ".portolan", "config.json"),
      ],
      { out },
    );

    expect(code).toBe(0);
    const report = JSON.parse(lines.join("\n")) as { case_id: string; path: string };
    expect(report.case_id).toBe("login-flow");
    expect(existsSync(join(root, ".portolan", "qa", "cases", "login-flow.json"))).toBe(true);
  });

  it("writes a draft case from a trace file", async () => {
    const root = configRoot();
    writeFileSync(
      join(root, "trace.json"),
      JSON.stringify({
        scope_id: "s1",
        sid: "s1",
        intent: "open the jobs page",
        effect: "read",
        started_at: "x",
        entries: [{ kind: "view", at: "t0", doc: 1, v: 1, url: "http://app/jobs", affordances: 1 }],
      }),
      "utf8",
    );

    const { lines, out } = capture();
    const code = await runQa(
      [
        "generate",
        "--from-trace",
        join(root, "trace.json"),
        "--json",
        "--config",
        join(root, ".portolan", "config.json"),
      ],
      { out },
    );

    expect(code).toBe(0);
    const report = JSON.parse(lines.join("\n")) as { case_id: string };
    expect(report.case_id).toBe("open-the-jobs-page");
  });

  it("refuses to generate without a source", async () => {
    const root = configRoot();
    const errors: string[] = [];
    const code = await runQa(["generate", "--config", join(root, ".portolan", "config.json")], {
      err: (line) => void errors.push(line),
      out: () => {},
    });
    expect(code).toBe(2);
    expect(errors[0]).toContain("usage: portolan qa generate");
  });

  it("rejects a malformed --map", async () => {
    const root = configRoot();
    const errors: string[] = [];
    const code = await runQa(
      [
        "generate",
        "--spec",
        "missing.json",
        "--map",
        "nope",
        "--config",
        join(root, ".portolan", "config.json"),
      ],
      { err: (line) => void errors.push(line), out: () => {} },
    );
    expect(code).toBe(2);
    expect(errors[0]).toContain("--map must look like");
  });
});

describe("runQa repair", () => {
  it("refuses to repair without a case id", async () => {
    const root = configRoot();
    const errors: string[] = [];
    const code = await runQa(["repair", "--config", join(root, ".portolan", "config.json")], {
      err: (line) => void errors.push(line),
      out: () => {},
    });
    expect(code).toBe(2);
    expect(errors[0]).toContain("usage: portolan qa repair");
  });

  it("reports a case with no failed runs without editing it", async () => {
    const root = configRoot();
    mkdirSync(join(root, ".portolan", "qa", "cases", "auth"), { recursive: true });
    writeFileSync(
      join(root, ".portolan", "qa", "cases", "auth", "login.json"),
      JSON.stringify({
        schema: 1,
        id: "auth/login",
        title: "Login",
        suite: "smoke",
        effect: "read",
        status: "draft",
        steps: [{ goto: "/sign-in" }],
      }),
      "utf8",
    );

    const { lines, out } = capture();
    const code = await runQa(
      ["repair", "auth/login", "--json", "--config", join(root, ".portolan", "config.json")],
      {
        out,
      },
    );

    expect(code).toBe(1);
    const report = JSON.parse(lines.join("\n")) as { repaired: boolean; reason: string };
    expect(report.repaired).toBe(false);
    expect(report.reason).toContain("no failed run recorded");
  });
});

describe("runQa config discovery", () => {
  it("prints a deprecation notice for a legacy root config", async () => {
    const root = tempRoot();
    writeFileSync(
      join(root, "portolan.config.json"),
      JSON.stringify({ qa: { baseUrl: "http://app", database: ":memory:" } }),
      "utf8",
    );

    const errors: string[] = [];
    const { out } = capture();
    await runQa(["list", "--config", join(root, "portolan.config.json")], {
      out,
      err: (line) => void errors.push(line),
    });

    expect(errors.join("\n")).toContain("deprecated");
    expect(errors.join("\n")).toContain(".portolan/config.json");
  });
});

describe("runQa doctor", () => {
  it("shows auto-detect and a clean integrity check as info", async () => {
    const root = tempRoot();
    mkdirSync(join(root, ".portolan", "qa", "cases"), { recursive: true });
    writeFileSync(
      join(root, ".portolan", "config.json"),
      JSON.stringify({ qa: { baseUrl: "http://app", database: ":memory:" } }),
      "utf8",
    );

    const { lines, out } = capture();
    const code = await runQa(["doctor", "--config", join(root, ".portolan", "config.json")], {
      out,
    });
    const text = lines.join("\n");

    expect(code).toBe(0);
    expect(text).toContain("info browser");
    expect(text).toContain("info integrity");
  });

  it("warns with a fix when the cases directory is missing", async () => {
    const root = tempRoot();
    mkdirSync(join(root, ".portolan"), { recursive: true });
    writeFileSync(
      join(root, ".portolan", "config.json"),
      JSON.stringify({ qa: { baseUrl: "http://app", database: ":memory:" } }),
      "utf8",
    );

    const { lines, out } = capture();
    const code = await runQa(["doctor", "--config", join(root, ".portolan", "config.json")], {
      out,
    });
    const text = lines.join("\n");

    // A warning is advice: exit 0 so `set -e` wrappers keep going (#217).
    expect(code).toBe(0);
    expect(text).toContain("WARN cases");
    expect(text).toContain("→ run portolan qa init");

    const strict = await runQa(
      ["doctor", "--strict", "--config", join(root, ".portolan", "config.json")],
      { out },
    );
    expect(strict).toBe(3);
  });

  it("warns when qa.baseUrl differs from the project's baseUrl (#218)", async () => {
    const root = tempRoot();
    mkdirSync(join(root, ".portolan", "qa", "cases"), { recursive: true });
    writeFileSync(
      join(root, ".portolan", "config.json"),
      JSON.stringify({
        baseUrl: "http://127.0.0.1:18081",
        qa: { baseUrl: "http://127.0.0.1:3000", database: ":memory:" },
      }),
      "utf8",
    );

    const { lines, out } = capture();
    await runQa(["doctor", "--config", join(root, ".portolan", "config.json")], { out });

    expect(lines.join("\n")).toContain(
      "WARN base_url: http://127.0.0.1:3000 (the project's baseUrl is http://127.0.0.1:18081)",
    );
  });
});

describe("runQa help (#219)", () => {
  it("prints the run flags and the --json shape for qa run --help", async () => {
    const { lines, out } = capture();
    expect(await runQa(["run", "--help"], { out })).toBe(0);
    const text = lines.join("\n");
    expect(text).toContain("--timeout MS");
    expect(text).toContain('"run_id": string');
    expect(text).toContain("include.globs");
  });
});

describe("runQa api", () => {
  const spec = `openapi: 3.0.3
info: { title: Tiny API, version: "1" }
paths:
  /health:
    get:
      operationId: health
      security: []
      responses:
        "200":
          description: ok
          content:
            application/json:
              schema: { type: object, required: [ok], properties: { ok: { type: boolean } } }
  /things:
    post:
      operationId: createThing
      requestBody:
        required: true
        content:
          application/json:
            schema: { type: object, required: [name], properties: { name: { type: string, minLength: 1 } } }
      responses:
        "201": { description: created }
`;

  async function api(root: string, ...argv: string[]): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    const code = await runQa(
      ["api", ...argv, "--dir", root, "--config", join(root, ".portolan", "config.json")],
      { out: (line) => void lines.push(line), err: (line) => void lines.push(line) },
    );
    return { code, text: lines.join("\n") };
  }

  it("init works in a fresh repo that has only an OpenAPI file, then plan, generate and coverage", async () => {
    const root = tempRoot();
    writeFileSync(join(root, "openapi.yaml"), spec, "utf8");

    const init = await api(root, "init", "--spec", "openapi.yaml");
    expect(init.code).toBe(0);
    expect(init.text).toContain("Tiny API (OpenAPI 3.0.3): 2 operations");
    expect(existsSync(join(root, ".portolan", "qa", "api.json"))).toBe(true);

    const plan = await api(root, "plan");
    expect(plan.code).toBe(0);
    expect(plan.text).toMatch(/2 operations -> \d+ cases/);
    expect(plan.text).toContain("send a write request");
    expect(existsSync(join(root, ".portolan", "qa", "cases", "api"))).toBe(false);

    const generate = await api(root, "generate", "--json");
    const report = JSON.parse(generate.text) as { written: string[] };
    expect(report.written).toEqual(
      expect.arrayContaining(["api/health/happy", "api/creatething/invalid/missing-name"]),
    );
    expect(existsSync(join(root, ".portolan", "qa", "cases", "api", "health", "happy.json"))).toBe(
      true,
    );
    expect(existsSync(join(root, ".portolan", "qa", "suites", "api.json"))).toBe(true);

    const coverage = await api(root, "coverage");
    expect(coverage.code).toBe(0);
    expect(coverage.text).toContain("GET /health");
    expect(coverage.text).toMatch(/draft 0\/1/);
  });

  it("without a spec, plan says how to set one up, and the usage is shown for a bare `api`", async () => {
    const root = configRoot();
    const plan = await api(root, "plan");
    expect(plan.code).toBe(2);
    expect(plan.text).toContain("no OpenAPI spec is set up");

    const lines: string[] = [];
    expect(await runQa(["api"], { out: (line) => void lines.push(line) })).toBe(2);
    expect(lines.join("\n")).toContain("portolan qa api <command>");
  });
});
