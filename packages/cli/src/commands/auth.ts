import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { authStatePath, loginCommand, type QaEnvironment } from "@abubakarsiddiik/qa";
import {
  findChrome,
  isEmptySession,
  PlaywrightEngine,
  type SessionState,
  Substrate,
  writeSessionFile,
} from "@abubakarsiddiik/substrate";

import { type AuthRecipe, describeExpiry, replayRecipe, sessionExpiry } from "./auth-recipe.js";

export type AuthLoginInput = {
  /** The app's sign-in page. */
  url: string;
  /** Where to save the Playwright storage state. Default `.portolan/state/auth.json`. */
  out?: string;
  chrome?: string;
  /** How long to wait for the human to finish signing in. Default 5 minutes. */
  timeoutMs?: number;
  /**
   * Resolves when the person says they are signed in. A sign-in often passes
   * through an MFA or IdP page, so a URL change alone cannot tell.
   */
  confirm?: () => Promise<void>;
  /**
   * What signed in looks like: a path (`/dashboard`) the URL must reach, or a
   * CSS selector that must be on the page. Without `confirm` or a recipe, this
   * is required: an app that redirects to its sign-in page changes the URL
   * before anyone has signed in.
   */
  waitFor?: string;
  /**
   * Sign in headless by replaying this recipe instead of waiting for a person.
   * The recipe is saved next to the session so `auth refresh` can replay it.
   */
  recipe?: AuthRecipe;
  /** Default: headless with a recipe, visible for a person. */
  headless?: boolean;
};

export type AuthLoginDeps = {
  launch?: typeof PlaywrightEngine.launch;
  /** The substrate that drives a recipe. Default: one over the launched engine. */
  substrateFor?: (engine: PlaywrightEngine) => Substrate;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  log?: (line: string) => void;
};

export type AuthLoginResult = {
  out: string;
  /** The app rotates its refresh token; builds verify one browser at a time. */
  rotating?: boolean;
};

/**
 * Open a visible browser so a human can sign in, then save the session.
 *
 * Portolan never asks for a password: the user types it into the real page,
 * including MFA. The saved storage state is reused by `--storage-state` for
 * discovery, verification, and the MCP runtime.
 */
export async function runAuthLogin(
  input: AuthLoginInput,
  deps: AuthLoginDeps = {},
): Promise<AuthLoginResult> {
  // Refuse before a browser opens: nothing would say when the sign-in is done.
  if (input.recipe === undefined && input.confirm === undefined && input.waitFor === undefined) {
    throw new Error(
      "auth login needs --wait-for <path|css> to know when the sign-in is done (or a terminal, or --fill/--script)",
    );
  }
  const executablePath = input.chrome ?? findChrome();
  if (executablePath === undefined && deps.launch === undefined) {
    throw new Error("auth login needs Chrome; install it or set CHROME_PATH");
  }

  const out = resolve(input.out ?? join(".portolan", "state", "auth.json"));
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms)));
  const log = deps.log ?? (() => undefined);

  const engine = await (deps.launch ?? PlaywrightEngine.launch)({
    executablePath: executablePath ?? "chrome",
    headless: input.headless ?? input.recipe !== undefined,
  });

  try {
    if (input.recipe !== undefined) {
      const substrate = deps.substrateFor?.(engine) ?? new Substrate(engine);
      const { loginPath } = await replayRecipe(input.recipe, engine, substrate);
      const before = refreshCookies(await engine.storageState());
      await saveSession(engine, out);

      // Load the signed-in page once more: an app that rotates its refresh
      // token sets a new HttpOnly cookie on every load. Builds then verify one
      // browser at a time, and the session saved is the one after the reload.
      const rotating = await rotates(engine, substrate, before);
      if (rotating) await saveSession(engine, out);
      const { rotating: _was, login_path: _path, ...recipe } = input.recipe;
      const landed =
        loginPath !== new URL(input.recipe.url).pathname ? { login_path: loginPath } : {};
      writeSessionFile(
        recipePath(out),
        JSON.stringify({ ...recipe, ...landed, ...(rotating ? { rotating: true } : {}) }, null, 2),
      );
      log(
        `saved storage state to ${out}${rotating ? " (the app rotates its refresh token; builds verify one browser at a time)" : ""}`,
      );
      return { out, ...(rotating ? { rotating: true } : {}) };
    }

    const start = new URL(input.url);
    await engine.navigate(input.url);
    const waitFor = input.waitFor;

    if (input.confirm !== undefined) {
      log("sign in in the browser window");
      await input.confirm();
    } else {
      if (waitFor === undefined) throw new Error("auth login needs --wait-for");
      log(`sign in in the browser window; waiting for ${waitFor}`);
      const signedIn = async (): Promise<boolean> => {
        const current = new URL(engine.url(), start);
        // The app's own path, so a matching path on an identity provider does
        // not count, and /dashboard/ is /dashboard.
        if (waitFor.startsWith("/")) {
          return (
            current.origin === start.origin && trimSlash(current.pathname) === trimSlash(waitFor)
          );
        }
        return engine.withPage(async (page) => (await page.$(waitFor)) !== null).catch(() => false);
      };

      const deadline = now() + (input.timeoutMs ?? 5 * 60 * 1000);
      let done = await signedIn();
      while (!done && now() < deadline) {
        await sleep(500);
        done = await signedIn();
      }

      if (!done) {
        throw new Error(`timed out waiting for sign-in at ${input.url}; ${waitFor} never appeared`);
      }
    }

    await saveSession(engine, out);
    log(`saved storage state to ${out}`);

    return { out };
  } finally {
    await engine.close();
  }
}

/** Where the recipe for a session lives: beside it, holding env var names only. */
export function recipePath(out: string): string {
  return `${out}.recipe.json`;
}

export function readRecipe(out: string): AuthRecipe | undefined {
  const path = recipePath(out);
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as AuthRecipe) : undefined;
}

/** Sign in again with the saved recipe and replace the session. */
export async function runAuthRefresh(
  input: {
    out: string;
    chrome?: string;
    headless?: boolean;
    /** Replaces the recipe's `wait_for`, and is saved with it. */
    waitFor?: string;
  },
  deps: AuthLoginDeps = {},
): Promise<AuthLoginResult> {
  const saved = readRecipe(input.out);
  if (saved === undefined) {
    throw new Error(
      `no recipe saved for ${input.out}; sign in once with \`auth login --fill ... --submit ...\` to save one`,
    );
  }
  const recipe = input.waitFor !== undefined ? { ...saved, wait_for: input.waitFor } : saved;

  return runAuthLogin(
    {
      url: recipe.url,
      out: input.out,
      recipe,
      ...(input.chrome !== undefined ? { chrome: input.chrome } : {}),
      ...(input.headless !== undefined ? { headless: input.headless } : {}),
    },
    deps,
  );
}

/**
 * HttpOnly cookies that look like a refresh token, by name and path. Session
 * cookies a framework re-issues on every response (Rails' `_app_session`,
 * express `connect.sid`, Cloudflare's `__cf_bm`) are left out: they change
 * without being single-use, and would force builds to run one browser at a time.
 */
export function refreshCookies(state: unknown): Map<string, string> {
  const cookies =
    (
      state as {
        cookies?: Array<{ name: string; path?: string; value: string; httpOnly?: boolean }>;
      }
    ).cookies ?? [];
  const refreshLike = (cookie: { name: string; path?: string }) =>
    /refresh|^rt$|token|jwt/i.test(cookie.name) ||
    /(^|\/)(auth|oauth2?|token|refresh)(\/|$)/i.test(cookie.path ?? "/");
  return new Map(
    cookies
      .filter((cookie) => cookie.httpOnly === true && refreshLike(cookie))
      .map((cookie) => [`${cookie.name}\u0000${cookie.path ?? "/"}`, cookie.value]),
  );
}

/** True when reloading the signed-in page changed an HttpOnly cookie's value. */
async function rotates(
  engine: PlaywrightEngine,
  substrate: Substrate,
  before: Map<string, string>,
): Promise<boolean> {
  if (before.size === 0) return false;
  try {
    await substrate.goto(engine.url());
    const after = refreshCookies(await engine.storageState());
    return [...before].some(([key, value]) => after.has(key) && after.get(key) !== value);
  } catch {
    return false;
  }
}

/** Save the browser's session, refusing one that holds nothing to sign in with. */
async function saveSession(engine: PlaywrightEngine, out: string): Promise<void> {
  const state = (await engine.storageState()) as SessionState;
  if (isEmptySession(state)) {
    throw new Error(
      `the browser holds no cookies or localStorage at ${engine.url()}, so there is no session to save; finish signing in first`,
    );
  }
  writeSessionFile(out, JSON.stringify(state, null, 2));
}

export type EnvLoginTarget = { url: string; out: string };

/** Where `auth login --env` signs in and saves, from the operator's config. */
export function resolveLoginTarget(
  environments: Record<string, QaEnvironment>,
  root: string,
  env: string,
  profile: string | undefined,
  home?: string,
): EnvLoginTarget {
  const found = Object.hasOwn(environments, env) ? environments[env] : undefined;
  if (found === undefined) {
    const known = Object.keys(environments);
    throw new Error(
      known.length === 0
        ? 'no environments are configured; add "environments" to .portolan/config.json'
        : `no environment "${env}"; configured: ${known.join(", ")}`,
    );
  }

  const chosen = profile ?? (found.profiles.length === 1 ? found.profiles[0] : undefined);
  if (chosen === undefined) {
    throw new Error(`environment "${env}" needs --profile; one of: ${found.profiles.join(", ")}`);
  }
  if (!found.profiles.includes(chosen)) {
    throw new Error(
      `environment "${env}" has no profile "${chosen}"; one of: ${found.profiles.join(", ")}`,
    );
  }

  return { url: found.loginUrl ?? found.baseUrl, out: authStatePath(root, env, chosen, home) };
}

/** One line per environment profile: whether a session is saved and how old. */
export function authStatusLines(
  environments: Record<string, QaEnvironment>,
  root: string,
  now: () => number = Date.now,
  home?: string,
): string[] {
  const lines: string[] = [];
  for (const environment of Object.values(environments)) {
    for (const profile of environment.profiles) {
      const path = authStatePath(root, environment.name, profile, home);
      const label = `${environment.name}/${profile}`.padEnd(24);
      if (!existsSync(path)) {
        lines.push(`${label} no session   ${loginCommand(environment.name, profile)}`);
        continue;
      }
      const hours = Math.floor((now() - statSync(path).mtimeMs) / 3_600_000);
      lines.push(
        `${label} saved ${hours}h ago${expiryOf(path, now())}${existsSync(recipePath(path)) ? "   refreshable" : ""}${environment.writes ? "   writes allowed" : ""}`,
      );
    }
  }
  return lines;
}

/** `, expires in 12m` when the session holds a readable token. */
export function expiryOf(path: string, now: number): string {
  try {
    const expiresAt = sessionExpiry(JSON.parse(readFileSync(path, "utf8")));
    return expiresAt === undefined ? "" : `, ${describeExpiry(expiresAt, now)}`;
  } catch {
    return "";
  }
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path;
}
