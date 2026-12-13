import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Capability, type CapabilityLedger, coverageOf } from "@abubakarsiddiik/sources";
import { afterEach, describe, expect, it } from "vitest";

import { formatMapAuto, type MapAutoInput, runMapAuto } from "./auto.js";
import type { MapBuildInput, MapBuildResult } from "./map.js";
import type { RecordGapsInput } from "./record.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A button capability on the titles page. */
function button(name: string, status: Capability["status"], extra: Partial<Capability> = {}) {
  return {
    id: `titles.button.${name.toLowerCase().replace(/\W+/g, "_")}`,
    page: "titles",
    trigger: { kind: "button", name },
    status,
    source: "live",
    ...extra,
  } as Capability;
}

function ledger(capabilities: Capability[]): CapabilityLedger {
  return { schema: 1, site: "app", generated_at: "2026-12-01T00:00:00.000Z", capabilities };
}

/** A build result whose coverage is its ledger's. */
function built(ops: number, items: Capability[], extra: Partial<MapBuildResult> = {}) {
  const capabilities = ledger(items);
  return {
    draft: { proposals: Array.from({ length: ops }, () => ({})), tasks: [] },
    discovery: { pages: ["titles", "reviews"], visited: [], surface: [], proposals: [] },
    capabilities,
    coverage: coverageOf(capabilities),
    verified: [],
    ...extra,
  } as unknown as MapBuildResult;
}

const NEW_TITLE_WRITE = button("New Title", "excluded", { category: "write" });

/**
 * A project with a session file and a recipe beside it. The session's token
 * expires in `expiresIn` seconds (negative: already expired).
 */
function input(
  options: { expiresIn?: number; recipe?: boolean; session?: boolean; writes?: string[] } = {},
): MapAutoInput {
  const dir = mkdtempSync(join(tmpdir(), "portolan-auto-"));
  dirs.push(dir);
  const storageState = join(dir, "auth.json");
  const exp = Math.floor(Date.now() / 1000) + (options.expiresIn ?? 3600);
  const jwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;
  if (options.session !== false) {
    writeFileSync(
      storageState,
      JSON.stringify({ cookies: [{ name: "token", value: jwt }], origins: [] }),
    );
  }
  if (options.recipe !== false) {
    writeFileSync(
      `${storageState}.recipe.json`,
      JSON.stringify({ url: "http://app.test/sign-in", fills: [{ name: "Email", env: "U" }] }),
    );
  }
  const policiesDir = join(dir, "policies");
  mkdirSync(policiesDir);
  writeFileSync(
    join(policiesDir, "app.json"),
    JSON.stringify({ site: "app", allow: ["app.test"], writes: options.writes ?? [] }),
  );
  return {
    site: "app",
    mapsDir: join(dir, "maps"),
    tracesDir: join(dir, "traces"),
    policiesDir,
    url: "http://app.test",
    storageState,
    waitFor: "main",
  };
}

describe("map auto", () => {
  it("signs in again, discovers, records the gaps, then verifies and publishes", async () => {
    const builds: MapBuildInput[] = [];
    const records: RecordGapsInput[] = [];
    const refreshes: string[] = [];
    const steps: string[] = [];
    const gaps = Array.from({ length: 10 }, (_, i) => button(`Action ${i}`, "missing"));
    const mapped = Array.from({ length: 13 }, (_, i) => button(`Action ${i}`, "mapped"));

    const result = await runMapAuto(input({ expiresIn: -60 }), {
      refresh: async (refresh) => {
        refreshes.push(refresh.out);
        return { out: refresh.out };
      },
      build: async (build) => {
        builds.push(build);
        return build.verify
          ? built(13, [...mapped, NEW_TITLE_WRITE], {
              verified: mapped.map((item) => item.id),
              published: { version: 2 } as never,
            })
          : built(4, gaps);
      },
      record: async (record) => {
        records.push(record);
        return {
          tracesPath: "t",
          outcomes: [
            ...gaps.slice(0, 9).map((gap) => ({ id: gap.id, status: "recorded" as const })),
            { id: NEW_TITLE_WRITE.id, status: "write", detail: "sends POST /api/titles" },
          ],
        };
      },
      log: (line) => steps.push(line),
    });

    // The session had expired: signed in from the recipe before the crawl.
    expect(refreshes).toHaveLength(1);
    expect(builds.map((build) => [build.verify, build.publish, build.tracesDir])).toEqual([
      [false, false, undefined],
      [true, true, expect.stringContaining("traces")],
    ]);
    expect(builds[0]).toMatchObject({ url: "http://app.test", waitFor: "main" });
    expect(records[0]).toMatchObject({ baseUrl: "http://app.test", waitFor: "main" });
    expect(result).toMatchObject({
      recorded: { recorded: 9, write: 1 },
      verified: 13,
      published: 2,
      coverage: { mapped: 13, missing: 0, excluded: 1 },
    });
    expect(result.next).toContain("map update");

    const text = formatMapAuto("app", result).join("\n");
    expect(text).toContain("record    9 recorded, 1 write");
    expect(text).toContain("publish   v2, 13 ops verified");
    expect(text).toContain('portolan policy allow-write --site app "<label>"');
    expect(text).toContain('titles.button.new_title  "New Title"  sends POST /api/titles');
    expect(steps).toContain("recording 10 gaps in a browser that refuses writes");
  });

  it("ends with the unavailable controls, after the writes", async () => {
    const prev = button("Prev", "unavailable", { precondition: "disabled on titles in this data" });
    const result = await runMapAuto(input(), {
      refresh: async (refresh) => ({ out: refresh.out }),
      build: async (build) =>
        built(3, [prev, NEW_TITLE_WRITE], build.verify ? { verified: ["a"] } : {}),
      record: async () => ({ tracesPath: "t", outcomes: [] }),
    });
    expect(result.unavailable).toEqual([
      { id: "titles.button.prev", name: "Prev", page: "titles" },
    ]);
    const text = formatMapAuto("app", result).join("\n");
    expect(text).toContain("1 control is unavailable (disabled in the data the crawl saw)");
    expect(text).toContain('"disabled_by_design" rule in policies/app.json');
    expect(text).toContain('  titles.button.prev  "Prev" on titles');
    expect(text.indexOf("titles.button.prev")).toBeGreaterThan(
      text.indexOf("titles.button.new_title"),
    );
    expect(text.indexOf("titles.button.prev")).toBeLessThan(text.indexOf("next: "));
  });

  it("keeps a live session, and opens no browser to record when there is nothing to click", async () => {
    let refreshed = false;
    let recorded = false;
    // A missing link is not something record clicks; an earlier write stays listed.
    const link = { ...button("Docs", "missing"), trigger: { kind: "link", name: "Docs" } };
    const result = await runMapAuto(input(), {
      refresh: async (refresh) => {
        refreshed = true;
        return { out: refresh.out };
      },
      build: async (build) =>
        built(3, [link as Capability, NEW_TITLE_WRITE], build.verify ? { verified: ["a"] } : {}),
      record: async () => {
        recorded = true;
        return { tracesPath: "t", outcomes: [] };
      },
    });
    expect(refreshed).toBe(false);
    expect(recorded).toBe(false);
    expect(result.session).toContain("expires in");
    const text = formatMapAuto("app", result).join("\n");
    expect(text).toContain("record    no gaps to record");
    expect(text).toContain("nothing new to publish");
    // From the ledger, not this run: the write excluded last time is still offered.
    expect(text).toContain('titles.button.new_title  "New Title"');
  });

  it("records a write the policy now opts in, even with nothing missing", async () => {
    const records: RecordGapsInput[] = [];
    await runMapAuto(input({ writes: ["New Title"] }), {
      build: async (build) => built(1, [NEW_TITLE_WRITE], build.verify ? { verified: ["a"] } : {}),
      record: async (record) => {
        records.push(record);
        return { tracesPath: "t", outcomes: [{ id: NEW_TITLE_WRITE.id, status: "recorded" }] };
      },
    });
    expect(records).toHaveLength(1);
  });

  it("signs in again when the session expires within minutes", async () => {
    let refreshed = 0;
    await runMapAuto(input({ expiresIn: 30 }), {
      refresh: async (refresh) => {
        refreshed += 1;
        return { out: refresh.out };
      },
      build: async () => built(1, []),
    });
    expect(refreshed).toBe(1);
  });

  it("tries an expired-looking session it has no recipe for, and refuses a missing one", async () => {
    // An access token often expires long before the session.
    const tried = await runMapAuto(input({ expiresIn: -60, recipe: false }), {
      build: async () => built(1, []),
    });
    expect(tried.session).toContain("no recipe to sign in again with, so it is tried as is");

    let builds = 0;
    await expect(
      runMapAuto(input({ session: false, recipe: false }), {
        build: async () => {
          builds += 1;
          return built(0, []);
        },
      }),
    ).rejects.toThrow(/no session at .* and no recipe to sign in with/);
    expect(builds).toBe(0);
  });

  it("names a recipe that is not JSON", async () => {
    const project = input();
    writeFileSync(`${project.storageState}.recipe.json`, "{,");
    await expect(runMapAuto(project, { build: async () => built(0, []) })).rejects.toThrow(
      /recipe at .*auth\.json\.recipe\.json is not valid JSON/,
    );
  });

  it("starts the app once for every step, and stops it after", async () => {
    const events: string[] = [];
    await runMapAuto(
      { ...input(), start: "npm run dev" },
      {
        start: async (command) => {
          events.push(`start ${command}`);
          return { stop: () => void events.push("stop") };
        },
        build: async (build) => {
          events.push(build.verify ? "verify" : "discover");
          return built(1, []);
        },
      },
    );
    expect(events).toEqual(["start npm run dev", "discover", "verify", "stop"]);
  });

  it("stops when the crawl only saw the sign-in page", async () => {
    await expect(
      runMapAuto(input(), {
        build: async () =>
          ({
            ...built(0, []),
            discovery: {
              pages: ["sign_in"],
              empty: [
                {
                  url: "http://app.test/sign-in",
                  code: "sign_in",
                  reason: "page ended on /sign-in",
                },
              ],
            },
          }) as unknown as MapBuildResult,
      }),
    ).rejects.toThrow("page ended on /sign-in; sign in first");
  });

  it("reports a final build that verified nothing, with the ledger as recorded", async () => {
    const project = input();
    // Recording rewrote the ledger on disk before the build failed.
    mkdirSync(join(project.mapsDir, "app"), { recursive: true });
    writeFileSync(
      join(project.mapsDir, "app", "capabilities.json"),
      JSON.stringify(ledger([NEW_TITLE_WRITE, button("Next", "unavailable")])),
    );
    const result = await runMapAuto(project, {
      build: async (build) => {
        if (build.verify) throw new Error("nothing verified; the draft and tasks were written");
        return built(2, [button("New Title", "missing")]);
      },
      record: async () => ({
        tracesPath: "t",
        outcomes: [{ id: NEW_TITLE_WRITE.id, status: "write", detail: "sends POST /api/titles" }],
      }),
    });
    expect(result.error).toContain("nothing verified");
    expect(result.next).toBe("portolan map status --site app");
    expect(result.coverage).toMatchObject({ missing: 0, excluded: 1, unavailable: 1 });
    expect(formatMapAuto("app", result).join("\n")).toContain("publish   nothing published");
  });
});
