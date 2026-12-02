import { existsSync, readFileSync } from "node:fs";

import {
  EgressGuard,
  emptyReason,
  loadPolicy,
  rankAffordances,
  type SubstrateView,
} from "@abubakarsiddiik/substrate";

import { readRecipe, runAuthRefresh } from "./commands/auth.js";
import { type AuthRecipe, describeExpiry, sessionExpiry } from "./commands/auth-recipe.js";
import { launchSubstrate, seedPolicy } from "./commands/map.js";
import type { DoctorCheck } from "./doctor.js";

export type SiteDoctorInput = {
  site: string;
  baseUrl?: string;
  /** The session file; its recipe, when saved beside it, is how doctor signs in. */
  storageState?: string;
  policiesDir: string;
  chrome?: string;
  headless?: boolean;
  /** How long the page gets to settle, in ms, and what a ready page shows. */
  settleMs?: number;
  waitFor?: string;
  /** Flags the next `map auto` needs to map what was checked (`--site`, `--config`). */
  buildFlags?: string[];
};

/** What loading the app's base URL showed. */
export type SiteLoad = {
  view: SubstrateView;
  /** The URLs of the API calls the page made while it loaded. */
  apiCalls: string[];
};

export type SiteDoctorDeps = {
  refresh?: typeof runAuthRefresh;
  /** Load the base URL as a build would. Default: a read-only Chrome on the saved session. */
  load?: (input: SiteDoctorInput) => Promise<SiteLoad>;
  now?: () => number;
  /** Progress, since signing in twice and loading the app take a while. */
  log?: (line: string) => void;
};

export type SiteDoctorReport = {
  ok: boolean;
  checks: DoctorCheck[];
  /** The command to run next (`map auto`), when nothing failed. */
  next?: string;
};

/**
 * Check that a site is ready to map, the way a build would see it: the recipe
 * signs in (twice, since a build may sign in again mid-run), the base URL
 * loads signed in and settles, its controls are in the accessibility tree,
 * and the hosts it calls are allowed. Changes nothing but the session file.
 */
export async function runSiteDoctor(
  input: SiteDoctorInput,
  deps: SiteDoctorDeps = {},
): Promise<SiteDoctorReport> {
  const checks: DoctorCheck[] = [];
  const log = deps.log ?? (() => undefined);
  const done = (): SiteDoctorReport => {
    const ok = checks.every((check) => check.status !== "fail");
    return {
      ok,
      checks,
      ...(ok && input.baseUrl !== undefined
        ? {
            // Sign in, discover, record the gaps, verify and publish, with
            // the settings checked here.
            next: ["portolan map auto", ...(input.buildFlags ?? []), `--url ${input.baseUrl}`].join(
              " ",
            ),
          }
        : {}),
    };
  };

  if (input.baseUrl === undefined) {
    checks.push({
      name: "base-url",
      status: "fail",
      detail: "the config has no baseUrl",
      fix: "portolan init --url <app url>",
    });
    return done();
  }
  checks.push({ name: "base-url", status: "ok", detail: input.baseUrl });

  let recipe: AuthRecipe | undefined;
  try {
    recipe = input.storageState === undefined ? undefined : readRecipe(input.storageState);
  } catch (error) {
    checks.push({
      name: "sign-in",
      status: "fail",
      detail: `the recipe beside ${input.storageState} is not valid JSON: ${(error as Error).message}`,
      fix: "fix it, or write it again: portolan init --login <sign-in path> --fill ...",
    });
    return done();
  }
  const signIn = await checkSignIn(input, recipe, deps.refresh ?? runAuthRefresh, log);
  checks.push(signIn);
  if (signIn.status === "fail") return done();
  // Signing in records what it learned in the recipe: that the token rotates.
  if (recipe !== undefined && input.storageState !== undefined) {
    recipe = readRecipe(input.storageState) ?? recipe;
  }

  const session = checkSession(input.storageState, recipe, (deps.now ?? Date.now)());
  if (session !== undefined) checks.push(session);

  let load: SiteLoad;
  log(`loading ${input.baseUrl} read-only`);
  try {
    load = await (deps.load ?? loadSite)(input);
  } catch (error) {
    checks.push({
      name: "page",
      status: "fail",
      detail: `${input.baseUrl} did not load: ${(error as Error).message}`,
      fix: "start the app, or fix baseUrl in .portolan/config.json",
    });
    return done();
  }

  checks.push(checkPage(load.view, recipe));
  checks.push(checkEgress(input, load));
  return done();
}

async function checkSignIn(
  input: SiteDoctorInput,
  recipe: AuthRecipe | undefined,
  refresh: typeof runAuthRefresh,
  log: (line: string) => void,
): Promise<DoctorCheck> {
  if (input.storageState === undefined || recipe === undefined) {
    return input.storageState !== undefined && existsSync(input.storageState)
      ? {
          name: "sign-in",
          status: "warn",
          detail: "a saved session, but no recipe: it cannot sign in again when it expires",
          fix: "portolan init --login <sign-in path> --fill Email=APP_USER --fill Password=APP_PASSWORD",
        }
      : {
          name: "sign-in",
          status: "ok",
          detail: "no session; pages load signed out",
        };
  }

  // Twice: a build signs in again when its session expires mid-run, so a
  // recipe that works only once (a one-time code, a revoked token) fails there.
  for (const attempt of [1, 2]) {
    log(`signing in from the recipe (${attempt} of 2)`);
    try {
      await refresh({
        out: input.storageState,
        ...(input.chrome !== undefined ? { chrome: input.chrome } : {}),
        ...(input.headless !== undefined ? { headless: input.headless } : {}),
      });
    } catch (error) {
      return {
        name: "sign-in",
        status: "fail",
        detail: `${attempt === 1 ? "the recipe did not sign in" : "the recipe signed in once, not twice"}: ${(error as Error).message}`,
        fix: `check the recipe's labels and env vars, then: portolan auth refresh --out ${input.storageState}`,
      };
    }
  }
  return {
    name: "sign-in",
    status: "ok",
    detail: `signed in twice from the recipe at ${recipe.url}`,
  };
}

function checkSession(
  storageState: string | undefined,
  recipe: AuthRecipe | undefined,
  now: number,
): DoctorCheck | undefined {
  if (storageState === undefined || !existsSync(storageState)) return undefined;
  let expiresAt: number | undefined;
  try {
    expiresAt = sessionExpiry(JSON.parse(readFileSync(storageState, "utf8")));
  } catch {
    expiresAt = undefined;
  }
  const expiry = expiresAt === undefined ? "no readable expiry" : describeExpiry(expiresAt, now);
  if (recipe?.rotating === true) {
    return {
      name: "session",
      status: "warn",
      detail: `${expiry}; the app rotates its refresh token on every use`,
      fix: "run one portolan process on this session at a time (a build or an MCP server); two sign each other out",
    };
  }
  return { name: "session", status: "ok", detail: expiry };
}

function checkPage(view: SubstrateView, recipe: AuthRecipe | undefined): DoctorCheck {
  const { snapshot } = view;
  const where = pathOf(snapshot.url);
  const loginPath =
    recipe === undefined ? undefined : (recipe.login_path ?? new URL(recipe.url).pathname);
  const empty = emptyReason(view, loginPath !== undefined ? { loginPath } : {});

  if (empty?.code === "sign_in") {
    return {
      name: "page",
      status: "fail",
      detail: `landed on ${where}, the sign-in page`,
      fix:
        recipe === undefined
          ? "portolan init --login <sign-in path> --fill ..., or portolan auth login"
          : "the recipe signs in but the app shows the sign-in form again; set wait_for in the recipe to a page only a signed-in user reaches",
    };
  }

  const controls = rankAffordances(snapshot.nodes, { limit: 10_000 }).affordances.length;
  const clickable = snapshot.clickable ?? 0;
  const counts = `${controls} control${controls === 1 ? "" : "s"}, ${clickable} clickable element${clickable === 1 ? "" : "s"} in the DOM`;

  if (view.unsettled?.waitingFor !== undefined) {
    return {
      name: "page",
      status: "warn",
      detail: `${where}: ${counts}; never showed ${view.unsettled.waitingFor} (the wait-for)`,
      fix: "check the selector on the loaded page, or raise settleMs in .portolan/config.json",
    };
  }
  if (view.unsettled !== undefined) {
    const pending = view.unsettled.pending.map(pathOf);
    return {
      name: "page",
      status: "warn",
      detail: `${where}: ${counts}; still loading after the settle budget${pending.length > 0 ? `, waiting on ${pending.slice(0, 3).join(", ")}` : ""}`,
      fix: "the page is captured mid-load; raise settleMs in .portolan/config.json, or set waitFor to an element a ready page shows",
    };
  }
  if (snapshot.domFallback !== undefined) {
    return {
      name: "page",
      status: "warn",
      detail: `${where}: ${counts}; controls read from the DOM${snapshot.domFallback.length > 0 ? ` (${snapshot.domFallback})` : ""}`,
      fix: "the accessibility tree has no controls here; locators are guesses until the app exposes them",
    };
  }
  if (empty !== undefined) {
    return { name: "page", status: "warn", detail: empty.message };
  }
  return { name: "page", status: "ok", detail: `${where}: ${counts}` };
}

function checkEgress(input: SiteDoctorInput, load: SiteLoad): DoctorCheck {
  const policy = seedPolicy(loadPolicy(input.site, input.policiesDir), input.baseUrl);
  if (policy === undefined) {
    return {
      name: "egress",
      status: "warn",
      detail: `no policy for ${input.site} in ${input.policiesDir}`,
      fix: `portolan init --site ${input.site} --url ${input.baseUrl}`,
    };
  }

  const guard = new EgressGuard(policy);
  const hosts = new Set<string>();
  for (const url of [load.view.snapshot.url, ...load.apiCalls]) {
    if (guard.allows(url)) continue;
    try {
      const parsed = new URL(url);
      // about:blank, data: and error pages have no host a policy could allow.
      if (/^https?:$/.test(parsed.protocol) && parsed.host.length > 0) hosts.add(parsed.host);
    } catch {
      // Not a URL a policy could allow.
    }
  }
  if (hosts.size === 0) {
    return { name: "egress", status: "ok", detail: `allows ${policy.allow.join(", ")}` };
  }
  const list = [...hosts].sort();
  return {
    name: "egress",
    status: "warn",
    detail: `the app calls ${list.join(", ")}, which the policy does not allow; ops on ${list.length === 1 ? "it" : "them"} are blocked`,
    fix: `portolan policy allow --site ${input.site} ${list.join(" ")}`,
  };
}

/** Load the base URL as a build would: read-only actions, the saved session, sign-in again. */
async function loadSite(input: SiteDoctorInput): Promise<SiteLoad> {
  const launched = await launchSubstrate({
    site: input.site,
    policiesDir: input.policiesDir,
    readOnly: "actions",
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    ...(input.chrome !== undefined ? { chrome: input.chrome } : {}),
    ...(input.headless !== undefined ? { headless: input.headless } : {}),
    ...(input.settleMs !== undefined ? { settleMs: input.settleMs } : {}),
    ...(input.waitFor !== undefined ? { waitFor: input.waitFor } : {}),
    ...(input.storageState !== undefined && existsSync(input.storageState)
      ? { storageState: input.storageState }
      : {}),
  });
  try {
    const view = await launched.substrate.goto(input.baseUrl as string);
    const apiCalls = (await launched.substrate.drainApiCalls()).map((call) => call.url);
    return { view, apiCalls };
  } finally {
    await launched.close();
  }
}

function pathOf(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}
