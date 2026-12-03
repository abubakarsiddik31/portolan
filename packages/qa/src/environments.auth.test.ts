import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { authStatePath, parseEnvironments, resolveEnvironment } from "./environments.js";
import type { QaError } from "./errors.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RAW = {
  dev: {
    baseUrl: "https://api.dev.test",
    writes: true,
    auth: {
      admin: { type: "bearer", env: "QA_ADMIN_TOKEN" },
      keyed: { type: "header", name: "X-API-Key", env: "QA_KEY" },
      basic: { type: "basic", user_env: "QA_USER", password_env: "QA_PASS" },
    },
  },
};

describe("API auth in environments", () => {
  it("derives profiles from auth when they are not listed", () => {
    const parsed = parseEnvironments(RAW);
    expect(parsed.dev?.profiles).toEqual(["admin", "keyed", "basic"]);
    expect(parsed.dev?.auth?.keyed).toEqual({ type: "header", name: "X-API-Key", env: "QA_KEY" });
  });

  it.each([
    [
      "a non-QA_ variable",
      { auth: { a: { type: "bearer", env: "HOME" } } },
      /QA_\* environment variable/,
    ],
    ["an unknown auth type", { auth: { a: { type: "magic", env: "QA_X" } } }, /must be "bearer"/],
    [
      "an unknown auth key",
      { auth: { a: { type: "bearer", env: "QA_X", token: "raw" } } },
      /unknown key "token"/,
    ],
    [
      "a credential value in config",
      { auth: { a: { type: "bearer", value: "abc" } } },
      /unknown key "value"/,
    ],
    [
      "auth for a profile that is not listed",
      { profiles: ["x"], auth: { a: { type: "bearer", env: "QA_X" } } },
      /not in profiles/,
    ],
    [
      "a bad header name",
      { auth: { a: { type: "header", name: "bad name", env: "QA_X" } } },
      /header name/,
    ],
  ])("rejects %s", (_name, extra, message) => {
    expect(() => parseEnvironments({ dev: { baseUrl: "https://a.test", ...extra } })).toThrowError(
      message,
    );
  });

  it("needs profiles or auth", () => {
    expect(() => parseEnvironments({ dev: { baseUrl: "https://a.test" } })).toThrowError(
      /profiles/,
    );
  });

  it("resolves a profile that has only API credentials, with no saved session", () => {
    const environments = parseEnvironments(RAW);
    const resolved = resolveEnvironment(
      environments,
      { env: "dev", as: "admin" },
      { root: "/work/app", home: mkdtempSync(join(tmpdir(), "p-")), env: {} },
    );
    expect(resolved).toMatchObject({
      name: "dev",
      profile: "admin",
      writes: true,
      auth: { type: "bearer", env: "QA_ADMIN_TOKEN" },
    });
    expect(resolved?.storageState).toBeUndefined();
    expect(Object.keys(resolved?.profileAuth ?? {})).toEqual(["admin", "keyed", "basic"]);
  });

  it("carries both a session and credentials when a profile has both", () => {
    const home = mkdtempSync(join(tmpdir(), "p-"));
    dirs.push(home);
    const path = authStatePath("/work/app", "dev", "admin", home);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, "{}");

    const resolved = resolveEnvironment(
      parseEnvironments(RAW),
      { env: "dev", as: "admin" },
      { root: "/work/app", home, env: {} },
    );
    expect(resolved?.storageState).toBe(path);
    expect(resolved?.auth).toBeDefined();
  });

  it("still asks for a sign-in when a profile has neither", () => {
    const environments = parseEnvironments({
      dev: { baseUrl: "https://a.test", profiles: ["member"] },
    });
    try {
      resolveEnvironment(
        environments,
        { env: "dev" },
        { root: "/work/app", home: "/nonexistent", env: {} },
      );
      expect.unreachable();
    } catch (error) {
      expect((error as QaError).code).toBe("auth_missing");
    }
  });
});
