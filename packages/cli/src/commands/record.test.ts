import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { SemanticNode, Substrate } from "@abubakarsiddiik/substrate";
import { afterEach, describe, expect, it } from "vitest";

import { runMapBuild } from "./map.js";
import { runRecordGaps } from "./record.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "portolan-record-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function node(nodeId: string, name: string, extra: Partial<SemanticNode> = {}): SemanticNode {
  return {
    nodeId,
    role: "button",
    name,
    ignored: false,
    visible: true,
    properties: {},
    childIds: [],
    ...extra,
  };
}

/**
 * A page of buttons. `writes` names the refs whose click sends a write, which
 * a read-only browser refuses and reports through `blockedWrites`.
 */
function fakeSubstrate(
  buttons: SemanticNode[],
  clicks: string[],
  writes: Record<string, string> = {},
): Substrate {
  let refused: Array<{ method: string; url: string }> = [];
  let paused = false;
  const nodes = [node("root", "Home", { role: "RootWebArea" }), ...buttons];
  const snapshot = (path: string) => ({
    doc: 1,
    v: 1,
    url: `http://app.test${path}`,
    title: "Home",
    nodes,
  });
  const refs = {
    byNode: new Map(buttons.map((b) => [b.nodeId, { ref: `r_${b.nodeId}` }])),
    byRef: new Map(
      buttons.map((b) => [
        `r_${b.nodeId}`,
        {
          role: b.role,
          name: b.name,
          ...(b.icon !== undefined ? { icon: b.icon } : {}),
          ordinal: 0,
        },
      ]),
    ),
  };
  let path = "/";

  return {
    goto: async (url: string) => {
      path = new URL(url).pathname;
      return { snapshot: snapshot(path), refs };
    },
    blockedWrites: () => refused.splice(0),
    allowWrites: (allowed: boolean) => {
      paused = allowed;
    },
    act: async (request: { ref: string }) => {
      clicks.push(request.ref);
      const write = writes[request.ref];
      // A paused guard (an opted-in control) lets the write through.
      if (write !== undefined && !paused) {
        refused = [{ method: "POST", url: `http://app.test${write}` }];
      }
      return {
        ok: true,
        doc: 1,
        v: 2,
        url: `http://app.test${path}?range=30d`,
        title: "Home",
        effects: [],
        delta: { navigation: false, entries: [] },
      };
    },
    read: async () => ({ text: "30 days, peak 2" }),
  } as unknown as Substrate;
}

function ledgerOn(dir: string): string {
  const mapDir = join(dir, "maps", "app");
  mkdirSync(mapDir, { recursive: true });
  const item = (name: string, status = "missing") => ({
    id: `home.button.${name.toLowerCase().replace(/\W+/g, "_")}`,
    page: "home",
    trigger: { kind: "button", name },
    status,
    source: "live",
  });
  writeFileSync(
    join(mapDir, "capabilities.json"),
    JSON.stringify({
      schema: 1,
      site: "app",
      generated_at: "2026-11-17T00:00:00.000Z",
      capabilities: [
        item("30 days"),
        item("Delete account"),
        item("Create key"),
        item("Next"),
        item("Ghost"),
        item("Home", "mapped"),
      ],
    }),
  );
  writeFileSync(
    join(mapDir, "draft.json"),
    JSON.stringify({ origins: ["http://app.test"], states: [{ id: "home", url: "/" }] }),
  );
  return mapDir;
}

describe("map record --gaps", () => {
  it("records one trace per mappable gap, tagged with its capability", async () => {
    const dir = tempDir();
    const mapDir = ledgerOn(dir);
    const clicks: string[] = [];
    const substrate = fakeSubstrate(
      [
        node("a", "30 days"),
        node("b", "Delete account"),
        node("c", "Create key"),
        node("d", "Next", { properties: { disabled: true } }),
        node("e", "Home"),
      ],
      clicks,
      { r_c: "/api/keys" },
    );

    const result = await runRecordGaps(
      {
        site: "app",
        mapsDir: join(dir, "maps"),
        tracesDir: join(dir, "traces"),
      },
      { substrate, lateWriteMs: 0 },
    );

    const byId = new Map(result.outcomes.map((outcome) => [outcome.id, outcome]));
    expect(byId.get("home.button.30_days")?.status).toBe("recorded");
    expect(byId.get("home.button.delete_account")).toMatchObject({ status: "skipped" });
    // Clicked in the read-only browser: what it sent, not its label, makes it a write.
    expect(byId.get("home.button.create_key")).toMatchObject({
      status: "write",
      detail: "sends POST /api/keys",
    });
    expect(byId.get("home.button.next")).toMatchObject({ status: "disabled" });
    expect(byId.get("home.button.ghost")).toMatchObject({ status: "not_found" });
    expect(byId.get("home.button.ghost")?.affordances).toContain('button "30 days"');
    expect(byId.has("home.button.home")).toBe(false);
    expect(clicks).toEqual(["r_a", "r_c"]);

    const lines = readFileSync(result.tracesPath, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    const trace = JSON.parse(lines[0] ?? "{}");
    expect(trace.capability).toBe("home.button.30_days");
    expect(trace.entries.map((entry: { kind: string }) => entry.kind)).toEqual([
      "view",
      "act",
      "read",
    ]);
    // The compiler takes the op's from and to states from these; without them
    // every recorded op started on "root".
    expect(trace.entries[1]).toMatchObject({ before_state: "home", after_state: "home" });

    const ledger = JSON.parse(readFileSync(join(mapDir, "capabilities.json"), "utf8"));
    const next = ledger.capabilities.find((item: { id: string }) => item.id === "home.button.next");
    expect(next).toMatchObject({ status: "unavailable" });
    const key = ledger.capabilities.find(
      (item: { id: string }) => item.id === "home.button.create_key",
    );
    expect(key).toMatchObject({ status: "excluded", category: "write" });
    expect(key.reason).toContain('portolan policy allow-write --site app "Create key"');
  });

  it("acts on a write-looking control only with --writes, and honors --only and --max", async () => {
    const dir = tempDir();
    ledgerOn(dir);
    const clicks: string[] = [];
    const substrate = fakeSubstrate([node("c", "Create key"), node("a", "30 days")], clicks);

    const result = await runRecordGaps(
      {
        site: "app",
        mapsDir: join(dir, "maps"),
        tracesDir: join(dir, "traces"),
        only: ["home.button.create_key"],
        writes: true,
      },
      { substrate, lateWriteMs: 0 },
    );

    expect(result.outcomes).toEqual([{ id: "home.button.create_key", status: "recorded" }]);
    expect(clicks).toEqual(["r_c"]);
  });

  it("clicks an icon-only control in the read-only browser and records its icon locator", async () => {
    const dir = tempDir();
    const mapDir = ledgerOn(dir);
    const ledger = JSON.parse(readFileSync(join(mapDir, "capabilities.json"), "utf8"));
    ledger.capabilities = [
      {
        id: "home.button.icon_settings",
        page: "home",
        trigger: { kind: "button", name: "[icon: settings]" },
        status: "missing",
        source: "live",
      },
    ];
    writeFileSync(join(mapDir, "capabilities.json"), JSON.stringify(ledger));
    const clicks: string[] = [];
    const substrate = fakeSubstrate([node("s", "", { icon: "settings" })], clicks);
    const input = { site: "app", mapsDir: join(dir, "maps"), tracesDir: join(dir, "traces") };

    const result = await runRecordGaps(input, { substrate, lateWriteMs: 0 });
    expect(result.outcomes).toEqual([{ id: "home.button.icon_settings", status: "recorded" }]);
    expect(clicks).toEqual(["r_s"]);
    const trace = JSON.parse(readFileSync(result.tracesPath, "utf8").trim().split("\n")[0] ?? "{}");
    const act = trace.entries.find((entry: { kind: string }) => entry.kind === "act");
    expect(act.locator).toEqual({ role: "button", name: "", icon: "settings", ordinal: 0 });
  });

  it("records an opted-in write in the writing browser and returns it to missing", async () => {
    const dir = tempDir();
    const mapDir = ledgerOn(dir);
    const policies = join(dir, "policies");
    mkdirSync(policies, { recursive: true });
    writeFileSync(
      join(policies, "app.json"),
      JSON.stringify({ site: "app", allow: ["app.test"], writes: ["create key"] }),
    );
    const input = {
      site: "app",
      mapsDir: join(dir, "maps"),
      tracesDir: join(dir, "traces"),
      policiesDir: policies,
      only: ["home.button.create_key"],
    };

    // The policy allows it, so the guard is paused for its click and the write goes through.
    const substrate = fakeSubstrate([node("c", "Create key")], [], { r_c: "/api/keys" });
    const result = await runRecordGaps(input, { substrate, lateWriteMs: 0 });
    expect(result.outcomes).toEqual([{ id: "home.button.create_key", status: "recorded" }]);

    // An earlier exclusion as a write comes back once it is opted in.
    const ledger = JSON.parse(readFileSync(join(mapDir, "capabilities.json"), "utf8"));
    const key = ledger.capabilities.find(
      (item: { id: string }) => item.id === "home.button.create_key",
    );
    key.status = "excluded";
    key.category = "write";
    writeFileSync(join(mapDir, "capabilities.json"), JSON.stringify(ledger));
    const again = await runRecordGaps(input, { substrate, lateWriteMs: 0 });
    expect(again.outcomes).toEqual([{ id: "home.button.create_key", status: "recorded" }]);
    const after = JSON.parse(readFileSync(join(mapDir, "capabilities.json"), "utf8"));
    expect(
      after.capabilities.find((item: { id: string }) => item.id === "home.button.create_key"),
    ).toMatchObject({ status: "missing", category: "write" });
  });

  it("makes map build cover exactly the capability a trace was recorded for", async () => {
    const dir = tempDir();
    const mapDir = ledgerOn(dir);
    const tracesDir = join(dir, "traces");
    const substrate = fakeSubstrate([node("a", "30 days")], []);

    await runRecordGaps(
      { site: "app", mapsDir: join(dir, "maps"), tracesDir, only: ["home.button.30_days"] },
      { substrate, lateWriteMs: 0 },
    );

    const traceCount = readFileSync(join(tracesDir, "traces.jsonl"), "utf8")
      .trim()
      .split("\n").length;
    expect(traceCount).toBe(1);
    void mapDir;

    const build = await runMapBuild(
      {
        site: "app",
        mapsDir: join(dir, "maps"),
        tracesDir,
        baseUrl: "http://app.test",
        verify: false,
        verifyWrites: false,
        publish: false,
      },
      {},
    );
    expect(build.draft.proposals[0]?.capability).toBe("home.button.30_days");
  });
});
