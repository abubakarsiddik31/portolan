import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { VerifyReport } from "@abubakarsiddiik/compiler";
import { QaStore, readCaseFile } from "@abubakarsiddiik/qa";
import type { StdioServerHandle } from "@abubakarsiddiik/server";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";

import { isBooleanFlag, parseArgs } from "./args.js";
import { main } from "./cli.js";
import { runExportSkills } from "./commands/export-skills.js";
import { runInit } from "./commands/init.js";
import { type McpInput, watchPortFrom } from "./commands/mcp.js";
import { runMigrate } from "./commands/migrate.js";
import { runServe } from "./commands/serve.js";
import { runVerify } from "./commands/verify.js";
import { DEFAULT_CONFIG, loadConfig } from "./config.js";

const STORE_MAP = join(import.meta.dirname, "../../../maps/store/v1.json");
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "portolan-cli-"));
  dirs.push(dir);
  return dir;
}

function capture(): { lines: string[]; out: (line: string) => void; err: (line: string) => void } {
  const lines: string[] = [];
  return {
    lines,
    out: (line) => void lines.push(line),
    err: (line) => void lines.push(`error: ${line}`),
  };
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseArgs", () => {
  it("parses positionals, flags, and repeated values", () => {
    const args = parseArgs([
      "a",
      "--site",
      "store",
      "--force",
      "--op",
      "x",
      "--op",
      "y",
      "--port=42",
    ]);

    expect(args.positional).toEqual(["a"]);
    expect(args.flags).toMatchObject({ site: "store", force: true, port: "42" });
    expect(args.lists.op).toEqual(["x", "y"]);
  });

  it("never lets --strict, --allow-cost or --no-dedupe take a value", () => {
    const args = parseArgs([
      "--strict",
      "a.json",
      "--allow-cost",
      "b.json",
      "--no-dedupe",
      "c.json",
    ]);
    expect(args.positional).toEqual(["a.json", "b.json", "c.json"]);
  });

  it("knows every flag the CLI reads as a boolean, so none swallows a positional", () => {
    const dir = join(import.meta.dirname, ".");
    const sources = [
      join(dir, "cli.ts"),
      ...readdirSync(join(dir, "commands"))
        .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
        .map((name) => join(dir, "commands", name)),
    ];
    const names = new Set(
      sources.flatMap((file) =>
        [...readFileSync(file, "utf8").matchAll(/booleanFlag\(args, "([a-z-]+)"\)/g)].map(
          (match) => match[1] as string,
        ),
      ),
    );

    expect(names.size).toBeGreaterThan(20);
    expect([...names].filter((name) => !isBooleanFlag(name))).toEqual([]);
  });

  it("keeps the token after a boolean flag as a positional", () => {
    const args = parseArgs(["--verify", "--publish", "trace-1.json", "trace-2.json"]);

    expect(args.flags).toMatchObject({ verify: true, publish: true });
    expect(args.positional).toEqual(["trace-1.json", "trace-2.json"]);
  });
});

describe("map capability", () => {
  it("adds an excluded capability and writes the ledger", async () => {
    const dir = tempDir();
    const result = capture();

    const code = await main(
      [
        "map",
        "capability",
        "add",
        "--site",
        "demo",
        "--maps",
        dir,
        "--page",
        "resumes",
        "--kind",
        "button",
        "--name",
        "Delete resume",
        "--status",
        "excluded",
        "--reason",
        "destructive",
      ],
      { out: result.out, err: result.err },
    );

    expect(code).toBe(0);
    expect(result.lines.join("\n")).toContain(
      "0 mapped, 0 missing, 1 excluded, 0 stale (nothing actionable)",
    );

    const ledger = JSON.parse(readFileSync(join(dir, "demo", "capabilities.json"), "utf8")) as {
      capabilities: Array<Record<string, unknown>>;
    };
    expect(ledger.capabilities[0]).toMatchObject({
      status: "excluded",
      source: "manual",
      reason: "destructive",
    });
  });

  it("says --explore was removed instead of ignoring it", async () => {
    const result = capture();
    const code = await main(
      [
        "map",
        "build",
        "--site",
        "demo",
        "--maps",
        tempDir(),
        "--url",
        "http://x.test/",
        "--explore",
      ],
      {
        out: result.out,
        err: result.err,
        map: async () => {
          throw new Error("must not run");
        },
      },
    );
    expect(code).toBe(1);
    expect(result.lines.join("\n")).toContain("--explore was removed");
  });

  it("stores a --page path as the state it belongs to, and refuses an unknown one", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "demo"), { recursive: true });
    writeFileSync(
      join(dir, "demo", "draft.json"),
      JSON.stringify({
        states: [
          { id: "titles", url: "/titles" },
          { id: "title", url: "/titles/:id" },
          { id: "title_new", url: "/titles/new" },
        ],
      }),
    );
    const add = (page: string) => {
      const result = capture();
      return main(
        [
          "map",
          "capability",
          "add",
          "--site",
          "demo",
          "--maps",
          dir,
          "--page",
          page,
          "--name",
          "Draft",
        ],
        { out: result.out, err: result.err },
      ).then((code) => ({ code, text: result.lines.join("\n") }));
    };

    expect((await add("/titles")).code).toBe(0);
    const ledger = JSON.parse(readFileSync(join(dir, "demo", "capabilities.json"), "utf8")) as {
      capabilities: Array<{ page: string }>;
    };
    expect(ledger.capabilities[0]?.page).toBe("titles");

    const unknown = await add("/nowhere");
    expect(unknown.code).toBe(1);
    expect(unknown.text).toContain("titles, title, title_new");

    // A state id the crawl never produced is what a hand-added capability is for.
    expect((await add("admin_reports")).code).toBe(0);
    // The literal route wins over the template listed before it.
    expect((await add("/titles/new")).code).toBe(0);
    const pages = (
      JSON.parse(readFileSync(join(dir, "demo", "capabilities.json"), "utf8")) as {
        capabilities: Array<{ page: string }>;
      }
    ).capabilities.map((item) => item.page);
    expect(pages).toContain("title_new");
  });

  it("refuses a hand-added link and points at the crawl", async () => {
    const result = capture();
    const code = await main(
      [
        "map",
        "capability",
        "add",
        "--site",
        "demo",
        "--maps",
        tempDir(),
        "--page",
        "titles",
        "--kind",
        "link",
        "--name",
        "Reviews",
      ],
      { out: result.out, err: result.err },
    );

    expect(code).toBe(1);
    expect(result.lines.join("\n")).toContain("--routes");
  });
});

describe("policy allow-write", () => {
  it("adds controls to the policy's writes once", async () => {
    const dir = tempDir();
    const config = join(dir, "config.json");
    writeFileSync(config, JSON.stringify({ site: "app", policies: join(dir, "policies") }));
    const run = async (...controls: string[]) => {
      const result = capture();
      const code = await main(["policy", "allow-write", "--config", config, ...controls], {
        out: result.out,
        err: result.err,
      });
      return { code, text: result.lines.join("\n") };
    };

    const refused = await run("New Title");
    expect(refused.code).toBe(1);
    expect(refused.text).toContain("portolan init --site app --url");

    mkdirSync(join(dir, "policies"), { recursive: true });
    writeFileSync(
      join(dir, "policies", "app.json"),
      JSON.stringify({ site: "app", allow: ["app.test"] }),
    );
    expect((await run("New Title", "new title")).text).toContain('writes allowed for "New Title"');
    expect((await run("new title")).text).toContain("already allowed to write");
    const policy = JSON.parse(readFileSync(join(dir, "policies", "app.json"), "utf8"));
    expect(policy.writes).toEqual(["New Title"]);
    expect(policy.allow).toEqual(["app.test"]);
  });
});

describe("config", () => {
  it("returns the defaults when the file is missing", () => {
    expect(loadConfig(join(tempDir(), "nope.json"))).toMatchObject({ site: "site", port: 4200 });
  });

  it("merges a partial config over the defaults", () => {
    const dir = tempDir();
    const path = join(dir, "portolan.config.json");
    writeFileSync(path, JSON.stringify({ site: "store", port: 5000 }));

    expect(loadConfig(path)).toMatchObject({ site: "store", port: 5000, maps: join(dir, "maps") });
  });

  it("rejects an invalid type", () => {
    const dir = tempDir();
    const path = join(dir, "portolan.config.json");
    writeFileSync(path, JSON.stringify({ port: "5000" }));

    expect(() => loadConfig(path)).toThrow(/port/);
  });
});

describe("init", () => {
  it("seeds the policy allow list from --url", () => {
    const dir = tempDir();
    runInit({ dir, site: "store", url: "http://localhost:5173/admin" });

    const policy = JSON.parse(
      readFileSync(join(dir, ".portolan", "policies", "store.json"), "utf8"),
    );
    expect(policy).toEqual({ site: "store", allow: ["localhost:5173"] });
  });

  it("writes the config, policy, and directories", () => {
    const dir = tempDir();
    const result = runInit({ dir, site: "store" });

    const portolan = join(dir, ".portolan");

    expect(result.files).toHaveLength(5);
    expect(existsSync(join(portolan, "config.json"))).toBe(true);
    expect(existsSync(join(portolan, "policies", "store.json"))).toBe(true);
    expect(existsSync(join(portolan, "maps", "store"))).toBe(true);
    expect(existsSync(join(portolan, "skills", "portolan-map", "SKILL.md"))).toBe(true);
    expect(existsSync(join(portolan, "skills", "portolan", "SKILL.md"))).toBe(true);
    expect(readFileSync(join(portolan, "skills", "portolan-map", "SKILL.md"), "utf8")).toContain(
      "--require-complete",
    );
    expect(readFileSync(join(portolan, ".gitignore"), "utf8")).toBe("state/\n");
    expect(JSON.parse(readFileSync(join(portolan, "policies", "store.json"), "utf8"))).toEqual({
      site: "store",
      allow: [],
    });
  });

  it("keeps existing files without force", () => {
    const dir = tempDir();
    runInit({ dir, site: "store" });
    const second = runInit({ dir, site: "store" });

    expect(second.files).toHaveLength(0);
    expect(second.skipped).toHaveLength(5);
  });

  it("merges map settings into a config that already has a qa block", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".portolan"), { recursive: true });
    writeFileSync(
      join(dir, ".portolan", "config.json"),
      JSON.stringify({ qa: { baseUrl: "http://app", database: ":memory:" } }),
    );

    runInit({ dir, site: "store" });

    const config = JSON.parse(
      readFileSync(join(dir, ".portolan", "config.json"), "utf8"),
    ) as Record<string, unknown> & { qa: { baseUrl: string } };
    expect(config.site).toBe("store");
    expect(config.maps).toBe(".portolan/maps");
    expect(config.qa.baseUrl).toBe("http://app");
  });

  it("adopts a legacy root config instead of dropping its settings", () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "portolan.config.json"),
      JSON.stringify({ site: "legacy", port: 5000, qa: { baseUrl: "http://legacy" } }),
    );

    runInit({ dir });

    const config = JSON.parse(readFileSync(join(dir, ".portolan", "config.json"), "utf8")) as {
      site: string;
      port: number;
      qa: { baseUrl: string };
    };
    expect(config.site).toBe("legacy");
    expect(config.port).toBe(5000);
    expect(config.qa.baseUrl).toBe("http://legacy");
  });

  it("appends state/ to an existing .portolan/.gitignore", () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".portolan"), { recursive: true });
    writeFileSync(join(dir, ".portolan", ".gitignore"), "node_modules\n");

    runInit({ dir });

    expect(readFileSync(join(dir, ".portolan", ".gitignore"), "utf8")).toBe(
      "node_modules\nstate/\n",
    );
  });
});

describe("migrate", () => {
  it("moves a legacy root layout into .portolan and rewrites the config", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "portolan.config.json"),
      JSON.stringify({
        maps: "maps",
        policies: "policies",
        database: "portolan.db",
        qa: { database: ".portolan/qa.db", cases: "qa/cases", runs: ".portolan/qa/runs" },
      }),
    );
    mkdirSync(join(dir, "qa", "cases"), { recursive: true });
    writeFileSync(join(dir, "qa", "cases", "a.json"), "{}");
    mkdirSync(join(dir, "maps", "store"), { recursive: true });
    mkdirSync(join(dir, "policies"), { recursive: true });
    writeFileSync(join(dir, "policies", "store.json"), "{}");
    mkdirSync(join(dir, "skills", "portolan-map"), { recursive: true });
    writeFileSync(join(dir, "skills", "portolan-map", "SKILL.md"), "x");
    writeFileSync(join(dir, "portolan.db"), "db");
    mkdirSync(join(dir, ".portolan"), { recursive: true });
    writeFileSync(join(dir, ".portolan", "qa.db"), "qa-db");
    writeFileSync(join(dir, ".gitignore"), "node_modules\n.portolan/\n");
    writeFileSync(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          other: { command: "other" },
          "portolan-qa": {
            command: "npx",
            args: ["-y", "-p", "@abubakarsiddiik/qa", "portolan-qa"],
          },
        },
      }),
    );

    const sink = capture();
    expect(await main(["migrate", dir], sink)).toBe(0);
    expect(sink.lines.join("\n")).toContain("updated");

    expect(existsSync(join(dir, ".portolan", "config.json"))).toBe(true);
    expect(existsSync(join(dir, ".portolan", "qa", "cases", "a.json"))).toBe(true);
    expect(existsSync(join(dir, ".portolan", "maps", "store"))).toBe(true);
    expect(existsSync(join(dir, ".portolan", "policies", "store.json"))).toBe(true);
    expect(existsSync(join(dir, ".portolan", "skills", "portolan-map", "SKILL.md"))).toBe(true);
    expect(existsSync(join(dir, ".portolan", "state", "portolan.db"))).toBe(true);
    expect(existsSync(join(dir, ".portolan", "state", "qa.db"))).toBe(true);
    expect(existsSync(join(dir, "portolan.config.json"))).toBe(false);
    expect(existsSync(join(dir, "portolan.db"))).toBe(false);

    expect(readFileSync(join(dir, ".gitignore"), "utf8")).not.toContain(".portolan/");
    expect(readFileSync(join(dir, ".portolan", ".gitignore"), "utf8")).toBe("state/\n");

    const config = JSON.parse(readFileSync(join(dir, ".portolan", "config.json"), "utf8")) as {
      maps: string;
      database: string;
      qa: { cases: string; database: string };
    };
    expect(config.maps).toBe(".portolan/maps");
    expect(config.database).toBe(".portolan/state/portolan.db");
    expect(config.qa.cases).toBe(".portolan/qa/cases");
    expect(config.qa.database).toBe(".portolan/state/qa.db");

    const mcp = JSON.parse(readFileSync(join(dir, ".mcp.json"), "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
    };
    expect(mcp.mcpServers.other?.command).toBe("other");
    expect(mcp.mcpServers["portolan-qa"]?.command).toBe("portolan");
    expect(mcp.mcpServers["portolan-qa"]?.args).toEqual(["qa", "mcp"]);
    expect(mcp.mcpServers["portolan-qa"]?.env?.QA_CONFIG).toBe(
      join(dir, ".portolan", "config.json"),
    );
  });

  it("moves the QA database with verified cases", () => {
    const dir = tempDir();
    const casePath = join(dir, "qa", "cases", "auth", "login.json");
    mkdirSync(join(dir, "qa", "cases", "auth"), { recursive: true });
    writeFileSync(
      casePath,
      JSON.stringify({
        schema: 1,
        id: "auth/login",
        title: "Login",
        suite: "smoke",
        effect: "read",
        status: "draft",
        steps: [{ goto: "/sign-in" }],
      }),
    );
    mkdirSync(join(dir, ".portolan"), { recursive: true });

    const store = new QaStore(join(dir, ".portolan", "qa.db"));
    store.putCase(readCaseFile(casePath), { status: "verified", note: "seed" });
    expect(store.getCase("auth/login")?.row.status).toBe("verified");
    store.close();

    runMigrate({ root: dir });

    const moved = new QaStore(join(dir, ".portolan", "state", "qa.db"));
    expect(moved.getCase("auth/login")?.row.status).toBe("verified");
    moved.close();
  });

  it("refuses to overwrite a destination", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "portolan.config.json"), "{}");
    mkdirSync(join(dir, ".portolan"), { recursive: true });
    writeFileSync(join(dir, ".portolan", "config.json"), "{}");

    expect(() => runMigrate({ root: dir })).toThrow(/refusing to overwrite/);
    expect(existsSync(join(dir, "portolan.config.json"))).toBe(true);
  });
});

describe("export-skills", () => {
  it("exports a valid skill from a real map", async () => {
    const out = tempDir();
    const result = await runExportSkills({ mapPath: STORE_MAP, outDir: out });

    expect(result.skill.name).toBe("portolan-store");
    expect(result.skill.validation.ok).toBe(true);
    expect(existsSync(result.skill.skillPath)).toBe(true);
    expect(readFileSync(result.skill.skillPath, "utf8")).toContain("map_version: 1");
  });
});

describe("verify", () => {
  it("verifies each requested op and reports a missing param set", async () => {
    const dir = tempDir();
    const mapPath = join(dir, "v1.json");
    const paramsPath = join(dir, "params.json");
    writeFileSync(mapPath, readFileSync(STORE_MAP, "utf8"));
    writeFileSync(paramsPath, JSON.stringify({ search: [{}, {}, {}] }));

    const report: VerifyReport = {
      op: "search",
      verified: true,
      impls: [{ tier: "url", verified: true, runs: [] }],
    };

    const result = await runVerify(
      { mapPath, paramsPath, ops: ["search", "get_product"] },
      { verifyOp: async () => report },
    );

    expect(result.reports).toHaveLength(2);
    expect(result.reports[0]?.verified).toBe(true);
    expect(result.reports[1]?.reason).toMatch(/no param sets/);
    expect(result.ok).toBe(false);
  });
});

describe("serve", () => {
  it("refuses a public bind without a token", async () => {
    await expect(
      runServe({
        config: { ...DEFAULT_CONFIG, database: ":memory:" },
        host: "0.0.0.0",
        authToken: "",
      }),
    ).rejects.toThrow(/refusing to bind/);
  });

  it("starts the app and closes the store", async () => {
    const closed: string[] = [];
    const fake = {
      server: { address: () => ({ port: 4321 }) },
      listen: async () => undefined,
      close: async () => void closed.push("app"),
    } as unknown as FastifyInstance;

    let seen: { browsers?: unknown; substrateFactory?: unknown } | undefined;
    const handle = await runServe(
      {
        config: { ...DEFAULT_CONFIG, site: "store", database: ":memory:", port: 0 },
      },
      {
        createApp: (options) => {
          seen = options as { browsers?: unknown; substrateFactory?: unknown };
          return fake;
        },
        substrateFactory: () =>
          ({
            view: async () => ({ snapshot: {}, refs: {} }),
            state: () => undefined,
            read: async () => ({ text: "" }),
            act: async () => ({ ok: false, code: "invalid_request", message: "test" }),
          }) as never,
      },
    );

    expect(handle.url).toBe("http://127.0.0.1:4321");
    expect(seen?.browsers).toBeDefined();
    expect(seen?.substrateFactory).toBeDefined();
    await handle.close();
    expect(closed).toEqual(["app"]);
  });
});

describe("main", () => {
  it("prints help and lists every command", async () => {
    const sink = capture();
    expect(await main(["--help"], sink)).toBe(0);
    const text = sink.lines.join("\n");

    for (const command of ["init", "serve", "verify", "export-skills", "doctor"]) {
      expect(text).toContain(command);
    }
  });

  it("prints a command's own flags for <command> --help", async () => {
    const sink = capture();
    expect(await main(["map", "--help"], sink)).toBe(0);
    const text = sink.lines.join("\n");
    for (const flag of [
      "--verify-writes",
      "--exclude",
      "--max-pages",
      "--base-url",
      "--traces-dir",
    ]) {
      expect(text).toContain(flag);
    }

    const verify = capture();
    expect(await main(["verify", "-h"], verify)).toBe(0);
    expect(verify.lines.join("\n")).toContain("--params");
  });

  it("prints the version for --version and -v", async () => {
    const sink = capture();
    expect(await main(["--version"], sink)).toBe(0);
    expect(sink.lines[0]).toMatch(/^\d+\.\d+\.\d+/);

    const short = capture();
    expect(await main(["-v"], short)).toBe(0);
    expect(short.lines[0]).toBe(sink.lines[0]);
  });

  it("shows the QA subcommand help for qa --help", async () => {
    const sink = capture();
    expect(await main(["qa", "--help"], sink)).toBe(0);
    const text = sink.lines.join("\n");
    expect(text).toContain("portolan qa <command>");
    expect(text).toContain("init");
    expect(text).toContain("doctor");
  });

  it("returns 2 for an unknown command", async () => {
    const sink = capture();
    expect(await main(["nope"], sink)).toBe(2);
  });

  it("returns 1 when a command throws", async () => {
    const sink = capture();
    expect(await main(["verify"], sink)).toBe(1);
    expect(sink.lines.join("\n")).toContain("--map is required");
  });

  it("runs init through the dispatcher", async () => {
    const dir = tempDir();
    const sink = capture();
    expect(await main(["init", dir, "--site", "store"], sink)).toBe(0);
    expect(existsSync(join(dir, ".portolan", "config.json"))).toBe(true);
    expect(sink.lines.join("\n")).toContain("portolan policy allow --site store <host>");
  });

  it("skips the allow-list hint when init seeds the policy from --url", async () => {
    const dir = tempDir();
    const sink = capture();
    expect(await main(["init", dir, "--url", "https://app.test/"], sink)).toBe(0);
    expect(sink.lines.join("\n")).not.toContain("policy allow");
    const config = JSON.parse(readFileSync(join(dir, ".portolan", "config.json"), "utf8"));
    expect(config.baseUrl).toBe("https://app.test/");
    expect(config.storageState).toBeUndefined();
  });

  it("saves a sign-in recipe with init --login, without signing in", async () => {
    const dir = tempDir();
    const sink = capture();
    const code = await main(
      [
        "init",
        dir,
        "--url",
        "http://localhost:3000",
        "--login",
        "/sign-in",
        "--fill",
        "Email=APP_USER",
        "--fill",
        "textbox:Password=APP_PASSWORD",
        "--submit",
        "Sign In",
        "--wait-for",
        "/dashboard",
      ],
      sink,
    );
    expect(code).toBe(0);
    const config = JSON.parse(readFileSync(join(dir, ".portolan", "config.json"), "utf8"));
    expect(config.storageState).toBe(".portolan/state/auth.json");
    const recipe = JSON.parse(
      readFileSync(join(dir, ".portolan", "state", "auth.json.recipe.json"), "utf8"),
    );
    expect(recipe).toEqual({
      url: "http://localhost:3000/sign-in",
      fills: [
        { name: "Email", env: "APP_USER" },
        { role: "textbox", name: "Password", env: "APP_PASSWORD" },
      ],
      submit: "Sign In",
      wait_for: "/dashboard",
    });
    // No session yet: init writes how to sign in, doctor --site signs in.
    expect(existsSync(join(dir, ".portolan", "state", "auth.json"))).toBe(false);
    expect(sink.lines.join("\n")).toContain("next: portolan doctor --site");
  });

  it("replaces the recipe on a second init --login, resolving the path on the saved baseUrl", async () => {
    const dir = tempDir();
    const sink = capture();
    const login = ["--login", "/sign-in", "--fill"];
    expect(
      await main(["init", dir, "--url", "http://localhost:3000", ...login, "Email=U"], sink),
    ).toBe(0);
    // No --url: the first init saved it as baseUrl. No --force: the policy is kept.
    expect(await main(["init", dir, ...login, "textbox:Username=U"], sink)).toBe(0);
    const recipe = JSON.parse(
      readFileSync(join(dir, ".portolan", "state", "auth.json.recipe.json"), "utf8"),
    );
    expect(recipe).toEqual({
      url: "http://localhost:3000/sign-in",
      fills: [{ role: "textbox", name: "Username", env: "U" }],
    });
  });

  it("refuses an init --url a browser could not open, before writing anything", async () => {
    const dir = tempDir();
    for (const url of ["app.test", "localhost:3000", "ftp://app.test"]) {
      const sink = capture();
      expect(await main(["init", dir, "--url", url], sink)).toBe(1);
      expect(sink.lines.join("\n")).toContain("must be an http(s) URL");
    }
    expect(existsSync(join(dir, ".portolan"))).toBe(false);
  });

  it("refuses an init --login it could not replay", async () => {
    const dir = tempDir();
    const sink = capture();
    expect(await main(["init", dir, "--url", "https://app.test", "--login", "/in"], sink)).toBe(1);
    expect(sink.lines.join("\n")).toContain("needs --fill");
    expect(await main(["init", dir, "--login", "/in", "--fill", "Email=U"], sink)).toBe(1);
    expect(sink.lines.join("\n")).toContain("add --url");
    expect(await main(["init", dir, "--fill", "Email=U"], sink)).toBe(1);
    expect(sink.lines.join("\n")).toContain("add --login");
    expect(existsSync(join(dir, ".portolan"))).toBe(false);
  });

  it("adds the site checks to doctor with --site", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, ".portolan"), { recursive: true });
    const configPath = join(dir, ".portolan", "config.json");
    writeFileSync(
      configPath,
      JSON.stringify({ site: "app", baseUrl: "http://app.test", storageState: "s.json" }),
    );
    const inputs: Array<Record<string, unknown>> = [];
    const sink = capture();
    const code = await main(["doctor", "--site", "--config", configPath], {
      ...sink,
      doctor: () => ({ ok: true, checks: [{ name: "node", status: "ok", detail: "v22" }] }),
      siteDoctor: async (input) => {
        inputs.push(input);
        return {
          ok: true,
          checks: [{ name: "page", status: "ok", detail: "/: 3 controls" }],
          next: "portolan map build --url http://app.test --verify --publish",
        };
      },
    });
    expect(code).toBe(0);
    expect(inputs[0]).toMatchObject({
      site: "app",
      baseUrl: "http://app.test",
      storageState: join(dir, "s.json"),
      headless: true,
      buildFlags: ["--config", configPath],
    });
    const text = sink.lines.join("\n");
    expect(text).toContain("page");
    expect(text).toContain("next: portolan map build --url http://app.test --verify --publish");

    // The session a build would use: PORTOLAN_STORAGE_STATE beats the config.
    // And no next command beside a failing base check.
    process.env.PORTOLAN_STORAGE_STATE = "/ci/auth.json";
    try {
      const failing = capture();
      const failed = await main(["doctor", "--site", "--config", configPath], {
        ...failing,
        doctor: () => ({ ok: false, checks: [{ name: "node", status: "fail", detail: "v18" }] }),
        siteDoctor: async (input) => {
          inputs.push(input);
          return { ok: true, checks: [], next: "portolan map build --url x --verify --publish" };
        },
      });
      expect(failed).toBe(1);
      expect(inputs[1]?.storageState).toBe("/ci/auth.json");
      expect(failing.lines.join("\n")).not.toContain("next:");
    } finally {
      delete process.env.PORTOLAN_STORAGE_STATE;
    }
  });

  it("asks a person at a terminal to confirm an auth login --url", async () => {
    const inputs: Array<Record<string, unknown>> = [];
    const sink = capture();
    const auth = (async (input: Record<string, unknown>) => {
      inputs.push(input);
      return { out: "auth.json" };
    }) as never;

    await main(["auth", "login", "--url", "https://app.test/"], {
      ...sink,
      auth,
      interactive: true,
    });
    await main(["auth", "login", "--url", "https://app.test/", "--wait-for", "/titles"], {
      ...sink,
      auth,
      interactive: true,
    });
    await main(["auth", "login", "--url", "https://app.test/"], {
      ...sink,
      auth,
      interactive: false,
    });

    expect(typeof inputs[0]?.confirm).toBe("function");
    expect(inputs[1]?.confirm).toBeUndefined();
    expect(inputs[1]?.waitFor).toBe("/titles");
    expect(inputs[2]?.confirm).toBeUndefined();
  });

  it("runs mcp through the dispatcher without writing to stdout", async () => {
    const sink = capture();
    const handle = { close: async () => undefined } as unknown as StdioServerHandle;

    expect(
      await main(["mcp"], {
        ...sink,
        mcp: async () => handle,
      }),
    ).toBe(0);
    expect(sink.lines).toEqual([]);
  });

  it("passes --watch and --headed to mcp", async () => {
    const sink = capture();
    const handle = { close: async () => undefined } as unknown as StdioServerHandle;
    const inputs: McpInput[] = [];

    expect(
      await main(["mcp", "--watch", "--headed"], {
        ...sink,
        mcp: async (input) => {
          inputs.push(input);
          return handle;
        },
      }),
    ).toBe(0);
    expect(inputs[0]?.watchPort).toBe(4300);
    expect(inputs[0]?.config.headless).toBe(false);
    expect(sink.lines).toEqual([]);
  });

  it("shows Chrome when watching unless --headless is passed", async () => {
    const handle = { close: async () => undefined } as unknown as StdioServerHandle;
    const inputs: McpInput[] = [];
    const mcp = async (input: McpInput) => {
      inputs.push(input);
      return handle;
    };

    await main(["mcp", "--watch"], { ...capture(), mcp });
    await main(["mcp", "--watch", "--headless"], { ...capture(), mcp });
    await main(["mcp"], { ...capture(), mcp });

    expect(inputs.map((input) => input.config.headless)).toEqual([false, true, true]);
  });

  it("reads the watch port from a flag or PORTOLAN_WATCH", () => {
    expect(watchPortFrom(false, undefined, undefined)).toBeUndefined();
    expect(watchPortFrom(false, undefined, "0")).toBeUndefined();
    expect(watchPortFrom(false, undefined, "false")).toBeUndefined();
    expect(watchPortFrom(true, undefined, undefined)).toBe(4300);
    expect(watchPortFrom(false, undefined, "1")).toBe(4300);
    expect(watchPortFrom(false, undefined, "4411")).toBe(4411);
    expect(watchPortFrom(false, 5000, "4411")).toBe(5000);
    expect(() => watchPortFrom(false, undefined, "yes please")).toThrow(/PORTOLAN_WATCH/);
  });

  it("runs doctor through the dispatcher", async () => {
    const sink = capture();
    expect(
      await main(["doctor"], {
        ...sink,
        doctor: () => ({ ok: true, checks: [] }),
      }),
    ).toBe(0);
  });
});

describe("--wait-for and --settle-ms", () => {
  /** A project whose config says how its pages get ready. */
  function project(extra: Record<string, unknown> = {}): string {
    const dir = tempDir();
    mkdirSync(join(dir, ".portolan"), { recursive: true });
    const path = join(dir, ".portolan", "config.json");
    writeFileSync(
      path,
      JSON.stringify({ site: "app", settleMs: 15000, waitFor: "main", ...extra }),
    );
    return path;
  }
  const stop = (inputs: unknown[]) => async (input: unknown) => {
    inputs.push(input);
    throw new Error("captured");
  };

  it("passes the config's settleMs and waitFor to build and record, and flags beat them", async () => {
    const config = project();
    const inputs: Array<Record<string, unknown>> = [];
    const sink = capture();
    const deps = { ...sink, map: stop(inputs) as never, record: stop(inputs) as never };

    await main(["map", "build", "--url", "http://app.test/", "--config", config], deps);
    expect(inputs[0]).toMatchObject({ settleMs: 15000, waitFor: "main" });

    const flags = ["--wait-for", "text=Titles", "--settle-ms", "20000", "--config", config];
    await main(["map", "build", "--url", "http://app.test/", ...flags], deps);
    expect(inputs[1]).toMatchObject({ settleMs: 20000, waitFor: "text=Titles" });

    await main(["map", "record", "--gaps", "--base-url", "http://app.test", ...flags], deps);
    expect(inputs[2]).toMatchObject({ settleMs: 20000, waitFor: "text=Titles" });
  });

  it("refuses a negative settleMs in the config", async () => {
    const config = project({ settleMs: -1 });
    const sink = capture();
    expect(await main(["map", "status", "--config", config], sink)).toBe(1);
    expect(sink.lines.join("\n")).toContain('"settleMs" must be an integer >= 0');
  });

  it("saves auth refresh --wait-for in the recipe it replays", async () => {
    const inputs: Array<Record<string, unknown>> = [];
    const sink = capture();
    await main(["auth", "refresh", "--out", "s.json", "--wait-for", "/titles"], {
      ...sink,
      authRefresh: stop(inputs) as never,
    });
    expect(inputs[0]).toEqual({ out: "s.json", waitFor: "/titles" });
  });
});
