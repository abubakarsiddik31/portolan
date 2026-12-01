import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  isEmptySession,
  mergeSession,
  type SessionState,
  saveSessionBack,
} from "./session-file.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempFile(body?: SessionState): string {
  const dir = mkdtempSync(join(tmpdir(), "portolan-session-"));
  dirs.push(dir);
  const path = join(dir, "auth.json");
  if (body !== undefined) writeFileSync(path, JSON.stringify(body));
  return path;
}

const cookie = (name: string, value: string) => ({
  name,
  value,
  domain: "app.test",
  path: "/api/v1/auth",
});

describe("mergeSession", () => {
  it("replaces a rotated cookie and keeps the rest", () => {
    const merged = mergeSession(
      { cookies: [cookie("refresh_token", "old"), cookie("theme", "dark")], origins: [] },
      { cookies: [cookie("refresh_token", "new")], origins: [] },
    );

    expect(merged.cookies).toEqual([cookie("refresh_token", "new"), cookie("theme", "dark")]);
  });

  it("updates localStorage per origin without dropping saved keys", () => {
    const merged = mergeSession(
      {
        cookies: [],
        origins: [
          {
            origin: "https://app.test",
            localStorage: [
              { name: "token", value: "a" },
              { name: "lang", value: "en" },
            ],
          },
        ],
      },
      {
        cookies: [],
        origins: [{ origin: "https://app.test", localStorage: [{ name: "token", value: "b" }] }],
      },
    );

    expect(merged.origins).toEqual([
      {
        origin: "https://app.test",
        localStorage: [
          { name: "token", value: "b" },
          { name: "lang", value: "en" },
        ],
      },
    ]);
  });
});

describe("isEmptySession", () => {
  it("is true only with no cookie and no localStorage entry", () => {
    expect(isEmptySession({ cookies: [], origins: [] })).toBe(true);
    expect(isEmptySession({ cookies: [], origins: [{ origin: "x", localStorage: [] }] })).toBe(
      true,
    );
    expect(isEmptySession({ cookies: [cookie("sid", "1")], origins: [] })).toBe(false);
  });
});

describe("saveSessionBack", () => {
  it("writes the rotated token back as a 0600 file", () => {
    const path = tempFile({ cookies: [cookie("refresh_token", "old")], origins: [] });

    saveSessionBack(path, { cookies: [cookie("refresh_token", "new")], origins: [] });

    expect(JSON.parse(readFileSync(path, "utf8")).cookies).toEqual([
      cookie("refresh_token", "new"),
    ]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("keeps the saved session when the browser signed out", () => {
    const path = tempFile({ cookies: [cookie("refresh_token", "good")], origins: [] });

    saveSessionBack(path, { cookies: [], origins: [] });

    expect(JSON.parse(readFileSync(path, "utf8")).cookies).toEqual([
      cookie("refresh_token", "good"),
    ]);
  });

  it("writes nothing when both sessions are empty", () => {
    const path = tempFile();

    saveSessionBack(path, { cookies: [], origins: [] });

    expect(() => statSync(path)).toThrow();
  });
});
