import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ActResult, SemanticNode, Snapshot } from "@abubakarsiddiik/substrate";
import { buildRefMap } from "@abubakarsiddiik/substrate";
import { describe, expect, it } from "vitest";

import { mergeQaConfig } from "./config.js";
import { authStatePath, parseEnvironments } from "./environments.js";
import { QaService } from "./service.js";
import { caseContentSha, parseCase, type QaCase } from "./spec.js";
import type { QaSubstrate, QaView } from "./types.js";

function node(id: number, role: string, name: string): SemanticNode {
  return {
    nodeId: `n${id}`,
    role,
    name,
    backendNodeId: id,
    ignored: false,
    visible: true,
    properties: {},
    childIds: [],
  };
}

/** A local app whose submit button answers to `buttonName`. */
class FakeApp implements QaSubstrate {
  url = "http://app/sign-in";
  title = "Test";
  private readonly values = new Map<number, string>();

  constructor(private readonly buttonName: string) {}

  private get nodes(): SemanticNode[] {
    return [
      node(1, "textbox", "Email"),
      node(2, "textbox", "Password"),
      node(3, "button", this.buttonName),
    ];
  }

  view(): Promise<QaView> {
    return Promise.resolve(this.state());
  }

  state(): QaView {
    const snapshot: Snapshot = {
      doc: 1,
      v: 1,
      url: this.url,
      title: this.title,
      nodes: this.nodes,
    };
    return { snapshot, refs: buildRefMap(this.nodes, 1) };
  }

  goto(url: string): Promise<QaView> {
    this.url = url;
    return Promise.resolve(this.state());
  }

  act(request: {
    ref: string;
    do: "click" | "check" | "uncheck" | "fill" | "select" | "press";
    value?: string;
  }): Promise<ActResult> {
    const entry = this.state().refs.byRef.get(request.ref);

    if (request.do === "fill" && entry !== undefined) {
      this.values.set(entry.backendNodeId, request.value ?? "");
    }

    if (request.do === "click" && entry?.name === this.buttonName) {
      this.url = "http://app/dashboard";
    }

    return Promise.resolve({
      ok: true,
      doc: 1,
      v: 2,
      url: this.url,
      title: this.title,
      effects: [],
      delta: { navigation: false, entries: [] },
    });
  }

  read(ref?: string): Promise<{ text: string }> {
    if (ref === undefined) {
      return Promise.resolve({ text: this.nodes.map((item) => item.name).join("\n") });
    }
    const entry = this.state().refs.byRef.get(ref);
    if (entry === undefined) return Promise.resolve({ text: "" });
    return Promise.resolve({ text: this.values.get(entry.backendNodeId) ?? entry.name });
  }
}

function makeService(createSubstrate: () => QaSubstrate): QaService {
  const root = mkdtempSync(join(tmpdir(), "portolan-qa-service-"));
  const config = mergeQaConfig(root, {
    baseUrl: "http://app",
    database: ":memory:",
    timeoutMs: 150,
  });
  return new QaService(config, { createSubstrate });
}

function loginCase(overrides: Record<string, unknown> = {}): QaCase {
  return parseCase({
    schema: 1,
    id: "auth/login",
    title: "Login",
    suite: "smoke",
    effect: "read",
    status: "draft",
    tags: ["smoke"],
    touches: [],
    routes: ["/sign-in"],
    steps: [
      { goto: "/sign-in" },
      { do: "fill", target: { role: "textbox", name: "Email" }, value: "a@b.test" },
      { do: "fill", target: { role: "textbox", name: "Password" }, value: "secret" },
      { do: "click", target: { role: "button", name: "Login" } },
    ],
    expect: [{ url: "/dashboard" }],
    ...overrides,
  });
}

describe("QaService.generate", () => {
  it("writes a normalized draft from a loose spec", () => {
    const service = makeService(() => new FakeApp("Login"));

    const report = service.generate({
      fromSpec: {
        title: "Login flow",
        steps: [{ goto: "/sign-in" }, { do: "click", target: { role: "button", name: "Login" } }],
        expect: [{ url: "/dashboard" }],
      },
    });

    expect(report.case_id).toBe("login-flow");
    expect(report.path).toContain("login-flow.json");
    expect(report.next[0]).toBe("qa verify login-flow");

    const written = parseCase(JSON.parse(readFileSync(report.path, "utf8")) as unknown);
    expect(written.status).toBe("draft");
    expect(service.list().map((row) => row.id)).toContain("login-flow");
    service.close();
  });

  it("generates a draft from a trace file", () => {
    const service = makeService(() => new FakeApp("Login"));

    const tracePath = join(service.config.root, "trace.json");
    writeFileSync(
      tracePath,
      JSON.stringify({
        scope_id: "scope-9",
        sid: "s1",
        intent: "open the jobs page",
        effect: "read",
        started_at: "2026-11-17T00:00:00.000Z",
        entries: [{ kind: "view", at: "t0", doc: 1, v: 1, url: "http://app/jobs", affordances: 3 }],
      }),
      "utf8",
    );

    const report = service.generate({ fromTracePath: tracePath });

    expect(report.case_id).toBe("open-the-jobs-page");
    expect(report.spec.steps).toEqual([{ goto: "/jobs" }]);
    expect(report.spec.source).toEqual({ kind: "trace", trace_id: "scope-9" });
    service.close();
  });

  it("refuses to overwrite an existing case and demands an input", () => {
    const service = makeService(() => new FakeApp("Login"));
    service.generate({ fromSpec: { title: "Login flow", steps: [{ goto: "/a" }] } });

    expect(() =>
      service.generate({ fromSpec: { title: "Login flow", steps: [{ goto: "/a" }] } }),
    ).toThrowError(/already exists/);
    expect(() => service.generate({})).toThrowError(/from_spec or from_trace/);
    service.close();
  });
});

describe("QaService.repair", () => {
  it("recovers a renamed target, writes a draft, and confirms the fix", async () => {
    const service = makeService(() => new FakeApp("Login now"));
    service.caseWrite(loginCase());

    const failed = await service.run(
      { ids: ["auth/login"] },
      { allowUnverified: true, trigger: "manual" },
    );
    expect(failed.summary).toEqual({ pass: 0, fail: 1, skip: 0, error: 0 });
    expect(failed.results[0]?.fail_code).toBe("not_found");
    expect(failed.results[0]?.fail_step).toBe(3);

    const report = await service.repair({ caseId: "auth/login" });

    expect(report.repaired).toBe(true);
    expect(report.changes).toEqual([
      {
        phase: "step",
        index: 3,
        from: { role: "button", name: "Login" },
        to: { role: "button", name: "Login now" },
      },
    ]);
    expect(report.confirmation?.status).toBe("pass");
    expect(report.next).toEqual(["qa verify auth/login"]);

    const written = parseCase(
      JSON.parse(readFileSync(join(service.config.cases, "auth", "login.json"), "utf8")) as unknown,
    );
    expect(written.steps[3]).toEqual({
      do: "click",
      target: { role: "button", name: "Login now" },
    });
    expect(written.status).toBe("draft");
    service.close();
  });

  it("reports a transient failure without editing the case", async () => {
    let renamed = true;
    const service = makeService(() => (renamed ? new FakeApp("Login now") : new FakeApp("Login")));
    service.caseWrite(loginCase());

    const failed = await service.run(
      { ids: ["auth/login"] },
      { allowUnverified: true, trigger: "manual" },
    );
    expect(failed.summary.fail).toBe(1);

    renamed = false;
    const report = await service.repair({ caseId: "auth/login" });

    expect(report.repaired).toBe(false);
    expect(report.reason).toContain("transient");
    expect(report.changes).toEqual([]);

    const untouched = parseCase(
      JSON.parse(readFileSync(join(service.config.cases, "auth", "login.json"), "utf8")) as unknown,
    );
    expect(untouched.steps[3]).toEqual({ do: "click", target: { role: "button", name: "Login" } });
    service.close();
  });

  it("refuses a non-locator failure", async () => {
    const service = makeService(() => new FakeApp("Login"));
    service.caseWrite(loginCase({ expect: [{ url: "/never" }] }));

    const failed = await service.run(
      { ids: ["auth/login"] },
      { allowUnverified: true, trigger: "manual" },
    );
    expect(failed.results[0]?.fail_code).toBe("assertion_failed");

    const report = await service.repair({ caseId: "auth/login", fromRun: failed.run_id });
    expect(report.repaired).toBe(false);
    expect(report.reason).toContain("not a locator failure");
    service.close();
  });

  it("reports when there is nothing to repair from", async () => {
    const service = makeService(() => new FakeApp("Login"));
    service.caseWrite(loginCase());

    const report = await service.repair({ caseId: "auth/login" });
    expect(report.repaired).toBe(false);
    expect(report.reason).toContain("no failed run recorded");
    service.close();
  });
});

describe("QaService.select", () => {
  it("explains that a suite needs its own file and offers --tag", () => {
    const service = makeService(() => new FakeApp("Login"));

    expect(() => service.select({ suite: "permissions" })).toThrow(
      /\.portolan\/qa\/suites\/permissions\.json/,
    );
    expect(() => service.select({ suite: "permissions" })).toThrow(/--tag permissions/);

    service.close();
  });
});

describe("QaService environments", () => {
  function envService(createSubstrate: Parameters<typeof makeEnvService>[0]) {
    return makeEnvService(createSubstrate);
  }

  function makeEnvService(createSubstrate: (input: Record<string, unknown>) => QaSubstrate) {
    const root = mkdtempSync(join(tmpdir(), "portolan-qa-service-"));
    const home = mkdtempSync(join(tmpdir(), "portolan-qa-home-"));
    const config = {
      ...mergeQaConfig(root, { baseUrl: "http://app", database: ":memory:", timeoutMs: 150 }),
      environments: parseEnvironments({
        qa: { baseUrl: "http://qa.app.test", profiles: ["admin"] },
        prod: { baseUrl: "http://app.test", profiles: ["readonly", "admin"] },
      }),
    };
    const service = new QaService(config, {
      createSubstrate: createSubstrate as never,
      home,
    });
    const save = (env: string, profile: string): string => {
      const path = authStatePath(root, env, profile, home);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, "{}");
      return path;
    };
    return { service, save, home };
  }

  function seedLogin(service: QaService): void {
    service.caseWrite(loginCase({ steps: [{ goto: "/sign-in" }], expect: [], status: "draft" }));
  }

  it("runs as the named environment with its saved session", async () => {
    const seen: Record<string, unknown>[] = [];
    const { service, save } = envService((input) => {
      seen.push(input);
      return new FakeApp("Login");
    });
    const session = save("qa", "admin");
    seedLogin(service);

    const result = await service.run({ ids: ["auth/login"] }, { env: "qa", allowUnverified: true });

    expect(result.summary.pass).toBe(1);
    expect(seen[0]).toMatchObject({
      baseUrl: "http://qa.app.test",
      storageState: session,
      readOnly: true,
    });
  });

  it("returns a typed auth_missing error naming the command a person runs", async () => {
    const { service } = envService(() => new FakeApp("Login"));
    seedLogin(service);

    await expect(service.run({ ids: ["auth/login"] }, { env: "qa" })).rejects.toMatchObject({
      code: "auth_missing",
      details: { next: ["portolan auth login --env qa --profile admin"] },
    });
  });

  it("refuses an unconfigured environment", async () => {
    const { service } = envService(() => new FakeApp("Login"));
    await expect(service.run({}, { env: "staging" })).rejects.toMatchObject({ code: "not_found" });
  });

  it("points a failed environment run at the sign-in command", async () => {
    const { service, save } = envService(() => new FakeApp("Login"));
    save("qa", "admin");
    service.caseWrite(
      loginCase({ steps: [{ goto: "/sign-in" }], expect: [{ url: "/dashboard" }] }),
    );

    const result = await service.run({ ids: ["auth/login"] }, { env: "qa", allowUnverified: true });

    expect(result.results[0]?.status).toBe("fail");
    expect(result.results[0]?.next?.join("\n")).toMatch(
      /portolan auth login --env qa --profile admin/,
    );
  });

  it("keeps a case id that holds a redacted word, and still redacts secrets", async () => {
    const { service, save } = envService(() => new FakeApp("Login"));
    save("qa", "admin");
    service.caseWrite(
      loginCase({
        id: "auth/wrong-password-shows-error",
        steps: [{ goto: "/sign-in" }],
        expect: [{ url: "/dashboard" }],
      }),
    );

    const result = await service.run(
      { ids: ["auth/wrong-password-shows-error"] },
      { env: "qa", allowUnverified: true },
    );

    const only = result.results[0];
    expect(only?.case_id).toBe("auth/wrong-password-shows-error");
    expect(JSON.stringify(only)).not.toContain("wrong-[redacted]");
    expect(only?.next?.join("\n")).toContain("auth/wrong-password-shows-error");
  });

  it("does not mark a case broken when a read-only environment refuses it", async () => {
    const { service, save } = envService(() => new FakeApp("Login"));
    save("prod", "readonly");
    service.caseWrite(
      loginCase({
        id: "checkout/pay",
        effect: "irreversible",
        map: { site: "store", pending: "writes are not compiled into ops yet" },
      }),
    );

    const reports = await service.verify(
      { ids: ["checkout/pay"] },
      { env: "prod", as: "readonly" },
    );

    expect(reports[0]?.verified).toBe(false);
    expect(reports[0]?.reason).toMatch(/read-only/);
    expect(service.caseRead("checkout/pay").row.status).toBe("draft");
  });

  it("lists environments with session presence and no path or credential", () => {
    const { service, save, home } = envService(() => new FakeApp("Login"));
    save("prod", "readonly");

    const listed = service.environments();
    const prod = listed.find((item) => item.name === "prod");

    expect(prod).toMatchObject({
      writes: false,
      profiles: [
        { name: "readonly", session: true },
        { name: "admin", session: false },
      ],
    });
    expect(JSON.stringify(listed)).not.toContain(home);
  });
});

describe("QaService map links", () => {
  const maps = join(import.meta.dirname, "../../../maps");

  function service() {
    const root = mkdtempSync(join(tmpdir(), "portolan-qa-map-"));
    const config = {
      ...mergeQaConfig(root, { baseUrl: "http://app", database: ":memory:", timeoutMs: 150 }),
      maps,
    };
    return new QaService(config, { createSubstrate: (() => new FakeApp("Login")) as never });
  }

  const write = (overrides: Record<string, unknown>) =>
    loginCase({ id: "cart/add", effect: "write", ...overrides });

  it("accepts a write case whose op exists with the same effect", () => {
    const qa = service();
    expect(() =>
      qa.caseWrite(write({ map: { site: "store", version: 1, op: "add_to_cart" } })),
    ).not.toThrow();
  });

  it("refuses an op that does not exist, a read op, and a missing map", () => {
    const qa = service();

    expect(() => qa.caseWrite(write({ map: { site: "store", version: 1, op: "nope" } }))).toThrow(
      /op "nope" is not in store v1/,
    );
    expect(() =>
      qa.caseWrite(write({ map: { site: "store", version: 1, op: "view_cart" } })),
    ).toThrow(/is a read op but the case says effect: write/);
    expect(() => qa.caseWrite(write({ map: { site: "ghost", version: 1, op: "x" } }))).toThrow(
      /map ghost v1 was not found/,
    );
  });

  it("requires confirm on an irreversible op's step", () => {
    const qa = service();
    const checkout = (confirm: boolean) =>
      write({
        id: "cart/checkout",
        effect: "irreversible",
        map: { site: "store", version: 1, op: "checkout" },
        steps: [{ op: "checkout", params: {}, ...(confirm ? { confirm: true } : {}) }],
      });

    expect(() => qa.caseWrite(checkout(false))).toThrow(/needs confirm: true/);
    expect(() => qa.caseWrite(checkout(true))).not.toThrow();
  });

  it("allows an explicit pending link, and reports it from sync", () => {
    const qa = service();
    qa.caseWrite(
      write({ id: "keys/create", map: { site: "store", pending: "writes do not compile yet" } }),
    );

    const report = qa.sync();
    expect(report.pending).toEqual([{ id: "keys/create", reason: "writes do not compile yet" }]);
    expect(report.invalid).toEqual([]);
  });

  it("does not run a case whose link is wrong, and says so", async () => {
    const root = mkdtempSync(join(tmpdir(), "portolan-qa-map-"));
    const base = {
      ...mergeQaConfig(root, { baseUrl: "http://app", database: ":memory:", timeoutMs: 150 }),
      maps,
    };
    const qa = new QaService(base, { createSubstrate: (() => new FakeApp("Login")) as never });
    qa.caseWrite(write({ map: { site: "store", version: 1, op: "add_to_cart" } }));

    // The file is edited by hand after it was written: the op is renamed away.
    const path = join(base.cases, "cart", "add.json");
    const edited = JSON.parse(readFileSync(path, "utf8"));
    edited.map.op = "renamed_op";
    writeFileSync(path, JSON.stringify(edited));

    const result = await qa.run({ ids: ["cart/add"] }, { allowUnverified: true });
    expect(result.results[0]).toMatchObject({ status: "error", fail_code: "invalid_request" });
    expect(result.results[0]?.fail_reason).toContain('op "renamed_op" is not in store v1');
    expect(result.summary.error).toBe(1);
  });
});

describe("QaService known failures", () => {
  function setup() {
    const root = mkdtempSync(join(tmpdir(), "portolan-qa-known-"));
    const control = { button: "Sign in" };
    const config = mergeQaConfig(root, {
      baseUrl: "http://app",
      database: ":memory:",
      timeoutMs: 150,
    });
    const qa = new QaService(config, {
      createSubstrate: (() => new FakeApp(control.button)) as never,
    });
    return { qa, control, config };
  }

  const known = (extra: Record<string, unknown> = {}) =>
    loginCase({
      id: "auth/login-button",
      expect_failure: { reason: "the button is mislabelled", issue: "#12" },
      ...extra,
    });

  it("promotes a case that fails the same way on every replay, and keeps the run green", async () => {
    const { qa } = setup();
    qa.caseWrite(known());

    const [report] = await qa.verify({ ids: ["auth/login-button"] });
    expect(report?.verified).toBe(true);
    expect(report?.known_failure).toMatchObject({ code: "not_found" });
    expect(qa.caseRead("auth/login-button").spec.known_failure?.code).toBe("not_found");

    const result = await qa.run({ ids: ["auth/login-button"] });
    expect(result.results[0]).toMatchObject({ status: "known_failure" });
    expect(result.results[0]?.fail_reason).toContain("the button is mislabelled (#12)");
    expect(result.summary).toMatchObject({ fail: 0, known_failure: 1 });
  });

  it("reports fixed when the expected failure stops, and names the cleanup", async () => {
    const { qa, control } = setup();
    qa.caseWrite(known());
    await qa.verify({ ids: ["auth/login-button"] });

    control.button = "Login";
    const result = await qa.run({ ids: ["auth/login-button"] });

    expect(result.results[0]).toMatchObject({ status: "fixed" });
    expect(result.results[0]?.next?.join("\n")).toContain("remove expect_failure");
    expect(result.results[0]?.next?.join("\n")).toContain("close #12");
    expect(result.summary).toMatchObject({ fail: 0, fixed: 1 });
  });

  it("still marks an unmarked case that always fails as broken", async () => {
    const { qa } = setup();
    qa.caseWrite(loginCase({ id: "auth/plain" }));

    const [report] = await qa.verify({ ids: ["auth/plain"] });
    expect(report?.verified).toBe(false);
    expect(qa.caseRead("auth/plain").row.status).toBe("broken");
  });

  it("does not promote a case that fails inconsistently", async () => {
    const { qa, control } = setup();
    qa.caseWrite(known({ id: "auth/flaky-known" }));

    // The app flips between replays, so there is no single failure to record.
    let call = 0;
    const flipping = new QaService(setup().config, {
      createSubstrate: (() => {
        call += 1;
        return new FakeApp(call % 2 === 0 ? "Login" : control.button);
      }) as never,
    });
    flipping.caseWrite(known({ id: "auth/flaky-known" }));

    const [report] = await flipping.verify({ ids: ["auth/flaky-known"] });
    expect(report?.verified).toBe(false);
    expect(report?.known_failure).toBeUndefined();
  });
});

function makeProject(): { root: string; cases: string } {
  const root = mkdtempSync(join(tmpdir(), "portolan-qa-sync-"));
  return { root, cases: join(root, ".portolan", "qa", "cases") };
}

function writeCase(dir: string, spec: QaCase, indent = 2): string {
  const path = join(dir, `${spec.id}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(spec, null, indent)}\n`, "utf8");
  return path;
}

describe("QaService.sync", () => {
  function open(root: string): QaService {
    const config = mergeQaConfig(root, {
      baseUrl: "http://app",
      database: join(root, ".portolan", "state", "qa.db"),
    });
    return new QaService(config, { createSubstrate: () => new FakeApp("Login") });
  }

  it("reports what the sync on open changed instead of zeros (#215)", () => {
    const { root, cases } = makeProject();
    writeCase(cases, loginCase());
    const service = open(root);

    const first = service.sync();
    expect(first.added).toEqual(["auth/login"]);
    // Reported once: a second sync with nothing new is empty.
    expect(service.sync().added).toEqual([]);
    service.close();
  });

  it("brings an orphaned case back when its file returns, and prunes on request (#216)", () => {
    const { root, cases } = makeProject();
    const path = writeCase(cases, loginCase());
    const service = open(root);
    service.sync();

    const text = readFileSync(path, "utf8");
    rmSync(path);
    expect(service.sync().orphaned).toEqual(["auth/login"]);
    expect(service.list({ status: "orphaned" }).map((row) => row.id)).toEqual(["auth/login"]);

    writeFileSync(path, text, "utf8");
    const back = service.sync();
    expect(back.restored).toEqual(["auth/login"]);
    expect(service.list().find((row) => row.id === "auth/login")?.status).toBe("draft");

    rmSync(path);
    service.sync();
    expect(service.prune()).toEqual(["auth/login"]);
    expect(service.list()).toEqual([]);
    service.close();
  });

  it("names a matched case it will not run", () => {
    const { root, cases } = makeProject();
    writeCase(cases, loginCase({ status: "disabled" }));
    const service = open(root);

    expect(service.select({ ids: ["auth/login"] }).skipped).toEqual([
      { case_id: "auth/login", reason: "disabled" },
    ]);
    service.close();
  });

  it("finds no integrity drift for an indented case file (#217)", () => {
    const { root, cases } = makeProject();
    const path = writeCase(cases, loginCase(), 4);
    const service = open(root);

    expect(service.store.integrity(service.caseFiles())).toMatchObject({
      ok: true,
      specDrift: [],
    });

    writeFileSync(path, readFileSync(path, "utf8").replace("Login", "Log in"), "utf8");
    expect(service.store.integrity(service.caseFiles()).specDrift).toEqual(["auth/login"]);
    service.close();
  });
});

describe("QaService trust and coverage (#225)", () => {
  function open(root: string): QaService {
    const config = mergeQaConfig(root, {
      baseUrl: "http://app",
      database: join(root, ".portolan", "state", "qa.db"),
    });
    return new QaService(config, { createSubstrate: () => new FakeApp("Login") });
  }

  it("trusts a committed verification record only when asked, and only while it matches", () => {
    const { root, cases } = makeProject();
    const path = writeCase(cases, loginCase());
    // What qa verify writes into the file, made by hand.
    const verified = {
      ...loginCase(),
      status: "verified",
      verifyRuns: 3,
      verifiedAt: "2026-12-01T00:00:00.000Z",
    };
    const sha = caseContentSha(loginCase());
    writeFileSync(path, `${JSON.stringify({ ...verified, verifiedSha: sha }, null, 2)}\n`, "utf8");
    const service = open(root);

    expect(service.select({ ids: ["auth/login"] }).trusted).toEqual([]);
    expect(service.select({ ids: ["auth/login"], trustCommitted: true })).toMatchObject({
      trusted: ["auth/login"],
      trustedFromFile: ["auth/login"],
    });

    // An edit after verification breaks the record.
    writeFileSync(
      path,
      `${JSON.stringify({ ...verified, title: "Login, edited", verifiedSha: sha }, null, 2)}\n`,
      "utf8",
    );
    expect(service.select({ ids: ["auth/login"], trustCommitted: true }).trusted).toEqual([]);
    service.close();
  });

  it("lists every map op with the cases that use it", () => {
    const { root, cases } = makeProject();
    const mapDir = join(root, ".portolan", "maps", "app");
    mkdirSync(mapDir, { recursive: true });
    writeFileSync(
      join(mapDir, "v1.json"),
      JSON.stringify({
        site: "app",
        origins: ["http://app"],
        version: 1,
        states: [{ id: "home", url: "/", marks: [{ role: "heading", name: "Home" }] }],
        ops: ["open_inbox", "search"].map((name) => ({
          name,
          version: 1,
          summary: `${name} page`,
          params: { type: "object", properties: {}, additionalProperties: false },
          returns: { type: "object", properties: {}, additionalProperties: false },
          from: ["home"],
          to: ["home"],
          post: [],
          effect: "read",
          impls: [
            {
              tier: "ui",
              steps: [{ do: "click", target: { role: "button", name: "Go" } }],
              extract: { kind: "none" },
            },
          ],
          status: "verified",
        })),
        entities: {},
        compiled_from: [],
        verified_at: "2026-12-01T00:00:00.000Z",
      }),
      "utf8",
    );
    writeCase(
      cases,
      loginCase({
        map: { site: "app", version: 1, op: "open_inbox" },
        steps: [{ op: "open_inbox" }],
      }),
    );
    const service = open(root);

    const ops = service.coverage().filter((item) => item.kind === "op");
    expect(ops).toEqual([
      { kind: "op", key: "app.open_inbox", covered_by: ["auth/login"] },
      { kind: "op", key: "app.search", covered_by: [] },
    ]);
    service.close();
  });
});
