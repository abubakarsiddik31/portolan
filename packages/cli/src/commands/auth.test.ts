import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { authStatePath, parseEnvironments } from "@abubakarsiddiik/qa";
import { afterEach, describe, expect, it } from "vitest";

import { authStatusLines, refreshCookies, resolveLoginTarget, runAuthLogin } from "./auth.js";

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "portolan-auth-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeEngine(
  current: () => string,
  storage: { path?: string; closed: boolean },
  state: () => unknown = () => ({ cookies: [{ name: "sid" }], origins: [] }),
) {
  return {
    navigate: async () => ({ url: current(), title: "", status: 200 }),
    url: () => current(),
    storageState: async () => state(),
    close: async () => {
      storage.closed = true;
    },
  };
}

describe("runAuthLogin", () => {
  it("saves the session once the --wait-for path is reached", async () => {
    const dir = tempDir();
    const out = join(dir, "auth.json");
    const storage: { path?: string; closed: boolean } = { closed: false };
    let url = "https://app.test/sign-in";

    const result = await runAuthLogin(
      { url: "https://app.test/sign-in", out, waitFor: "/dashboard" },
      {
        launch: (async () => fakeEngine(() => url, storage)) as never,
        now: () => {
          const value = Date.now();
          return value;
        },
        sleep: async () => {
          url = "https://app.test/dashboard";
        },
        log: () => undefined,
      },
    );

    expect(result.out).toBe(out);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
      cookies: [{ name: "sid" }],
      origins: [],
    });
    expect(storage.closed).toBe(true);
  });

  it("times out when the --wait-for path never appears", async () => {
    let now = 0;

    await expect(
      runAuthLogin(
        {
          url: "https://app.test/sign-in",
          out: join(tempDir(), "auth.json"),
          timeoutMs: 1000,
          waitFor: "/dashboard",
        },
        {
          launch: (async () =>
            fakeEngine(() => "https://app.test/sign-in", { closed: false })) as never,
          now: () => {
            now += 600;
            return now;
          },
          sleep: async () => undefined,
          log: () => undefined,
        },
      ),
    ).rejects.toThrow(/timed out/);
  });
});

describe("runAuthLogin, a start URL that redirects to sign-in", () => {
  /** Walks the page through `urls`, one step per poll, and counts the polls. */
  function walk(urls: string[]) {
    let step = 0;
    return {
      current: () => urls[Math.min(step, urls.length - 1)] as string,
      sleep: async () => {
        step += 1;
      },
      polls: () => step,
    };
  }

  it("refuses to guess when nothing says what signed in looks like", async () => {
    // The redirect to sign-in changes the URL before anyone signs in, so a URL
    // change alone would save an empty session (#191).
    const page = walk(["https://app.test/sign-in", "https://app.test/dashboard"]);

    await expect(
      runAuthLogin(
        { url: "https://app.test/", out: join(tempDir(), "auth.json") },
        {
          launch: (async () => {
            throw new Error("a browser must not open");
          }) as never,
          sleep: page.sleep,
          log: () => undefined,
        },
      ),
    ).rejects.toThrow(/--wait-for/);
    expect(page.polls()).toBe(0);
  });

  it("matches --wait-for on the app's own host, with or without a trailing slash", async () => {
    const page = walk([
      "https://idp.test/titles",
      "https://app.test/sign-in",
      "https://app.test/titles/",
    ]);

    await runAuthLogin(
      { url: "https://app.test/", out: join(tempDir(), "auth.json"), waitFor: "/titles" },
      {
        launch: (async () => fakeEngine(page.current, { closed: false })) as never,
        sleep: page.sleep,
        log: () => undefined,
      },
    );

    expect(page.polls()).toBe(2);
  });

  it("waits for the --wait-for path", async () => {
    const page = walk([
      "https://app.test/sign-in",
      "https://app.test/mfa",
      "https://app.test/titles",
    ]);

    await runAuthLogin(
      { url: "https://app.test/", out: join(tempDir(), "auth.json"), waitFor: "/titles" },
      {
        launch: (async () => fakeEngine(page.current, { closed: false })) as never,
        sleep: page.sleep,
        log: () => undefined,
      },
    );

    expect(page.polls()).toBe(2);
  });

  it("refuses to save a session with no cookies and no localStorage", async () => {
    const out = join(tempDir(), "auth.json");
    const storage = { closed: false };

    await expect(
      runAuthLogin(
        { url: "https://app.test/", out, confirm: async () => undefined },
        {
          launch: (async () =>
            fakeEngine(
              () => "https://app.test/sign-in",
              storage,
              () => ({
                cookies: [],
                origins: [{ origin: "https://app.test", localStorage: [] }],
              }),
            )) as never,
          log: () => undefined,
        },
      ),
    ).rejects.toThrow(/no session to save/);
    expect(() => statSync(out)).toThrow();
    expect(storage.closed).toBe(true);
  });
});

describe("runAuthLogin, confirmed sign-in", () => {
  it("waits for the person instead of reading the URL, and writes a 0600 file", async () => {
    const dir = tempDir();
    const out = join(dir, "sessions", "qa", "admin.json");
    let confirmed = false;

    const result = await runAuthLogin(
      {
        url: "https://app.test/sign-in",
        out,
        confirm: async () => {
          confirmed = true;
        },
      },
      {
        launch: (async () =>
          fakeEngine(() => "https://app.test/sign-in", { closed: false })) as never,
        sleep: async () => {
          throw new Error("the URL heuristic must not run");
        },
        log: () => undefined,
      },
    );

    expect(confirmed).toBe(true);
    expect(result.out).toBe(out);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "sessions")).mode & 0o777).toBe(0o700);
  });
});

describe("runAuthLogin, failed write", () => {
  it("leaves no half-written session behind", async () => {
    const dir = tempDir();
    const out = join(dir, "admin.json");
    mkdirSync(join(out, "occupied"), { recursive: true });

    await expect(
      runAuthLogin(
        { url: "https://app.test/sign-in", out, confirm: async () => undefined },
        {
          launch: (async () =>
            fakeEngine(() => "https://app.test/sign-in", { closed: false })) as never,
          log: () => undefined,
        },
      ),
    ).rejects.toThrow();

    expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("resolveLoginTarget and authStatusLines", () => {
  const environments = parseEnvironments({
    qa: {
      baseUrl: "https://qa.app.test",
      loginUrl: "https://qa.app.test/login",
      profiles: ["admin", "member"],
    },
    prod: { baseUrl: "https://app.test", profiles: ["readonly"] },
  });

  it("takes the sign-in page and path from config", () => {
    const home = tempDir();
    const target = resolveLoginTarget(environments, "/work/app", "qa", "admin", home);
    expect(target.url).toBe("https://qa.app.test/login");
    expect(target.out).toBe(authStatePath("/work/app", "qa", "admin", home));
    expect(resolveLoginTarget(environments, "/work/app", "prod", undefined, home).url).toBe(
      "https://app.test",
    );
  });

  it("refuses an unknown environment, a missing profile, and a wrong profile", () => {
    expect(() => resolveLoginTarget(environments, "/work/app", "stage", "admin")).toThrow(
      /no environment "stage"/,
    );
    expect(() => resolveLoginTarget(environments, "/work/app", "qa", undefined)).toThrow(
      /needs --profile/,
    );
    expect(() => resolveLoginTarget(environments, "/work/app", "qa", "root")).toThrow(
      /no profile "root"/,
    );
  });

  it("reports which profiles have a session, never its path", () => {
    const home = tempDir();
    const path = authStatePath("/work/app", "qa", "admin", home);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{}");

    const lines = authStatusLines(
      environments,
      "/work/app",
      () => Date.now() + 5 * 3_600_000 + 60_000,
      home,
    );
    expect(lines[0]).toMatch(/qa\/admin\s+saved 5h ago/);
    expect(lines[1]).toMatch(
      /qa\/member\s+no session\s+portolan auth login --env qa --profile member/,
    );
    expect(lines.join("\n")).not.toContain(home);
  });
});

describe("refreshCookies", () => {
  it("watches refresh-token cookies, not session cookies a framework re-issues", () => {
    const state = {
      cookies: [
        { name: "rt", path: "/api/v1/auth", value: "a", httpOnly: true },
        { name: "refresh_token", path: "/", value: "b", httpOnly: true },
        { name: "_app_session", path: "/", value: "c", httpOnly: true },
        { name: "connect.sid", path: "/", value: "d", httpOnly: true },
        { name: "__cf_bm", path: "/", value: "e", httpOnly: true },
        { name: "theme", path: "/", value: "dark" },
      ],
    };
    expect([...refreshCookies(state).keys()].map((key) => key.split("\u0000")[0])).toEqual([
      "rt",
      "refresh_token",
    ]);
  });
});
