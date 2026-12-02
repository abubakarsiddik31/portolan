import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { CapabilityCoverage } from "@abubakarsiddiik/sources";
import { afterEach, describe, expect, it } from "vitest";

import { formatMapAuto, type MapAutoInput, runMapAuto } from "./auto.js";
import type { MapBuildInput, MapBuildResult } from "./map.js";
import type { RecordGapsInput } from "./record.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function coverage(mapped: number, missing: number, excluded = 0): CapabilityCoverage {
  return {
    total: mapped + missing + excluded,
    mapped,
    missing,
    excluded,
    stale: 0,
    unavailable: 0,
    removed: 0,
    ratio: mapped / Math.max(1, mapped + missing),
  };
}

function built(ops: number, cover: CapabilityCoverage, extra: Partial<MapBuildResult> = {}) {
  return {
    draft: { proposals: Array.from({ length: ops }, () => ({})), tasks: [] },
    discovery: { pages: ["titles", "reviews"], visited: [], surface: [], proposals: [] },
    coverage: cover,
    verified: [],
    ...extra,
  } as unknown as MapBuildResult;
}

/** A project with a session file (expired unless `fresh`) and a recipe beside it. */
function input(options: { fresh?: boolean; recipe?: boolean } = {}): MapAutoInput {
  const dir = mkdtempSync(join(tmpdir(), "portolan-auto-"));
  dirs.push(dir);
  const storageState = join(dir, "auth.json");
  const exp = Math.floor(Date.now() / 1000) + (options.fresh === true ? 3600 : -60);
  const jwt = `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.sig`;
  writeFileSync(
    storageState,
    JSON.stringify({ cookies: [{ name: "token", value: jwt }], origins: [] }),
  );
  if (options.recipe !== false) {
    writeFileSync(
      `${storageState}.recipe.json`,
      JSON.stringify({ url: "http://app.test/sign-in", fills: [{ name: "Email", env: "U" }] }),
    );
  }
  return {
    site: "app",
    mapsDir: join(dir, "maps"),
    tracesDir: join(dir, "traces"),
    policiesDir: join(dir, "policies"),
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

    const result = await runMapAuto(input(), {
      refresh: async (refresh) => {
        refreshes.push(refresh.out);
        return { out: refresh.out };
      },
      build: async (build) => {
        builds.push(build);
        return build.verify
          ? built(13, coverage(13, 0, 1), {
              verified: Array.from({ length: 13 }, (_, i) => `op_${i}`),
              published: { version: 2 } as never,
            })
          : built(4, coverage(4, 10));
      },
      record: async (record) => {
        records.push(record);
        return {
          tracesPath: "t",
          outcomes: [
            ...Array.from({ length: 9 }, (_, i) => ({
              id: `gap_${i}`,
              status: "recorded" as const,
            })),
            { id: "titles.button.new_title", status: "write", detail: "sends POST /api/titles" },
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
    expect(text).toContain("titles.button.new_title  sends POST /api/titles");
    expect(steps.some((line) => line.startsWith("recording 10 gaps"))).toBe(true);
  });

  it("keeps a live session, and skips recording when nothing is missing", async () => {
    let refreshed = false;
    let recorded = false;
    const result = await runMapAuto(input({ fresh: true }), {
      refresh: async (refresh) => {
        refreshed = true;
        return { out: refresh.out };
      },
      build: async (build) => built(3, coverage(3, 0), build.verify ? { verified: ["a"] } : {}),
      record: async () => {
        recorded = true;
        return { tracesPath: "t", outcomes: [] };
      },
    });
    expect(refreshed).toBe(false);
    expect(recorded).toBe(false);
    expect(result.session).toContain("expires in");
    expect(formatMapAuto("app", result).join("\n")).toContain("nothing new to publish");
  });

  it("refuses an expired session it has no recipe for, before opening a browser", async () => {
    let builds = 0;
    await expect(
      runMapAuto(input({ recipe: false }), {
        build: async () => {
          builds += 1;
          return built(0, coverage(0, 0));
        },
      }),
    ).rejects.toThrow(/has expired and no recipe to sign in with/);
    expect(builds).toBe(0);
  });

  it("stops when the crawl only saw the sign-in page", async () => {
    await expect(
      runMapAuto(input({ fresh: true }), {
        build: async () =>
          ({
            ...built(0, coverage(0, 0)),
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

  it("reports a final build that verified nothing, with what to run next", async () => {
    const result = await runMapAuto(input({ fresh: true }), {
      build: async (build) => {
        if (build.verify) throw new Error("nothing verified; the draft and tasks were written");
        return built(2, coverage(2, 0));
      },
    });
    expect(result.error).toContain("nothing verified");
    expect(result.next).toBe("portolan map status --site app");
    expect(formatMapAuto("app", result).join("\n")).toContain("publish   nothing published");
  });
});
