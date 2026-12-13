import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  type CapabilityCoverage,
  type CapabilityLedger,
  coverageOf,
  DISABLED_BY_DESIGN,
  formatCoverage,
  readCapabilities,
  unavailableOf,
} from "@abubakarsiddiik/sources";

import { readRecipe, recipePath, runAuthRefresh } from "./auth.js";
import { type AuthRecipe, describeExpiry, sessionExpiry } from "./auth-recipe.js";
import { type MapBuildInput, type MapBuildResult, runMapBuild, startApp } from "./map.js";
import { recordableGaps, runRecordGaps } from "./record.js";

/** Sign in again when the session has less than this left: a crawl takes minutes. */
const REFRESH_MARGIN_MS = 5 * 60_000;

export type MapAutoInput = {
  site: string;
  mapsDir: string;
  tracesDir: string;
  policiesDir: string;
  journalDir?: string;
  /** The app's URL: where the crawl starts and ops are verified. */
  url: string;
  storageState?: string;
  chrome?: string;
  headless?: boolean;
  settleMs?: number;
  waitFor?: string;
  maxPages?: number;
  /** At most this many gaps are recorded. Default: all. */
  maxGaps?: number;
  /** Command that starts the app; it runs for the whole of map auto. */
  start?: string;
};

export type MapAutoDeps = {
  build?: typeof runMapBuild;
  record?: typeof runRecordGaps;
  refresh?: typeof runAuthRefresh;
  now?: () => number;
  /** One line per step as it starts and ends. */
  log?: (line: string) => void;
  start?: typeof startApp;
};

/** A control excluded because its click sends a write. */
export type ExcludedWrite = {
  id: string;
  name: string;
  /** What it sent, when this run clicked it: `sends POST /api/titles`. */
  detail?: string;
};

export type MapAutoResult = {
  /** What happened to the session: refreshed, kept, or none. */
  session: string;
  discovered: { ops: number; coverage: CapabilityCoverage };
  /** Recorded gaps by outcome; empty when there were none to record. */
  recorded: Record<string, number>;
  /** Controls whose click sends a write, excluded until opted in. */
  writes: ExcludedWrite[];
  /** Controls disabled in the data the crawl saw, so not counted in the percentage. */
  unavailable?: Array<{ id: string; name: string; page: string }>;
  coverage: CapabilityCoverage;
  verified: number;
  /** The version published, when one was. */
  published?: number;
  /** Why nothing was published, when the final build failed. */
  error?: string;
  next: string;
};

/**
 * Map an app in one command: make sure the session signs in, discover the
 * app, record a run for each control the crawl could not map, then build
 * from the crawl and the runs, verify, and publish.
 *
 * Each step is the command a person would run (`auth refresh`, `map build`,
 * `map record --gaps`, `map build --verify --publish`), in the same order,
 * on the same files, so a failed step can be rerun by hand.
 */
export async function runMapAuto(
  input: MapAutoInput,
  deps: MapAutoDeps = {},
): Promise<MapAutoResult> {
  const log = deps.log ?? (() => undefined);
  // The app runs for every step: signing in, the crawl, recording, verifying.
  let app: { stop: () => void } | undefined;
  if (input.start !== undefined) {
    log(`starting the app: ${input.start}`);
    app = await (deps.start ?? startApp)(input.start, input.url);
  }
  try {
    return await steps(input, deps, log);
  } finally {
    app?.stop();
  }
}

async function steps(
  input: MapAutoInput,
  deps: MapAutoDeps,
  log: (line: string) => void,
): Promise<MapAutoResult> {
  const build = deps.build ?? runMapBuild;
  const record = deps.record ?? runRecordGaps;

  const session = await ensureSession(input, deps);
  log(`session: ${session}`);

  const base: MapBuildInput = {
    site: input.site,
    mapsDir: input.mapsDir,
    policiesDir: input.policiesDir,
    url: input.url,
    baseUrl: input.url,
    verify: false,
    verifyWrites: false,
    publish: false,
    ...(input.journalDir !== undefined ? { journalDir: input.journalDir } : {}),
    ...(input.storageState !== undefined ? { storageState: input.storageState } : {}),
    ...(input.chrome !== undefined ? { chrome: input.chrome } : {}),
    ...(input.headless !== undefined ? { headless: input.headless } : {}),
    ...(input.settleMs !== undefined ? { settleMs: input.settleMs } : {}),
    ...(input.waitFor !== undefined ? { waitFor: input.waitFor } : {}),
    ...(input.maxPages !== undefined ? { maxPages: input.maxPages } : {}),
  };

  log(`discovering ${input.url}`);
  const discovery = await build(base);
  for (const page of (discovery.discovery?.empty ?? []).slice(0, 5)) {
    log(`warning: ${page.reason}`);
  }
  // A crawl that only ever saw the sign-in form has nothing to record or verify.
  const signIn = discovery.discovery?.empty?.find((page) => page.code === "sign_in");
  if (signIn !== undefined && (discovery.discovery?.pages.length ?? 0) <= 1) {
    throw new Error(
      `${signIn.reason}; sign in first: portolan init --login <sign-in path> --fill ..., or portolan auth login`,
    );
  }
  log(`discovered ${discovery.draft.proposals.length} ops; ${formatCoverage(discovery.coverage)}`);

  // What record will click: missing buttons, and writes the policy now opts in.
  const gapInput = {
    site: input.site,
    policiesDir: input.policiesDir,
    ...(input.maxGaps !== undefined ? { max: input.maxGaps } : {}),
  };
  const toRecord = recordableGaps(discovery.capabilities, gapInput).length;
  const recorded: Record<string, number> = {};
  const sent = new Map<string, string>();
  if (toRecord > 0) {
    log(`recording ${toRecord} gap${toRecord === 1 ? "" : "s"} in a browser that refuses writes`);
    const run = await record({
      ...gapInput,
      mapsDir: input.mapsDir,
      tracesDir: input.tracesDir,
      baseUrl: input.url,
      ...(input.storageState !== undefined ? { storageState: input.storageState } : {}),
      ...(input.chrome !== undefined ? { chrome: input.chrome } : {}),
      ...(input.headless !== undefined ? { headless: input.headless } : {}),
      ...(input.settleMs !== undefined ? { settleMs: input.settleMs } : {}),
      ...(input.waitFor !== undefined ? { waitFor: input.waitFor } : {}),
    });
    for (const outcome of run.outcomes) {
      recorded[outcome.status] = (recorded[outcome.status] ?? 0) + 1;
      if (outcome.status === "write" && outcome.detail !== undefined) {
        sent.set(outcome.id, outcome.detail);
      }
    }
    log(`recorded: ${describeCounts(recorded)}`);
  }

  log("building from the crawl and the recorded runs, verifying, publishing");
  let final: MapBuildResult | undefined;
  let error: string | undefined;
  try {
    final = await build({
      ...base,
      tracesDir: input.tracesDir,
      verify: true,
      publish: true,
    });
  } catch (caught) {
    error = (caught as Error).message;
  }

  // What is on disk: recording may have changed the ledger even when the build failed.
  const ledger: CapabilityLedger =
    final?.capabilities ??
    readCapabilities(join(input.mapsDir, input.site)) ??
    discovery.capabilities;
  const coverage = final?.coverage ?? coverageOf(ledger);
  // Every control excluded as a write, from this run or an earlier one.
  const writes = ledger.capabilities
    .filter((item) => item.status === "excluded" && item.category === "write")
    .map((item) => ({
      id: item.id,
      name: item.trigger.name,
      ...(sent.has(item.id) ? { detail: sent.get(item.id) as string } : {}),
    }));
  const unavailable = unavailableOf(ledger).map((item) => ({
    id: item.id,
    name: item.trigger.name,
    page: item.page,
  }));
  const complete = coverage.missing === 0 && coverage.stale === 0;
  return {
    session,
    discovered: { ops: discovery.draft.proposals.length, coverage: discovery.coverage },
    recorded,
    writes,
    ...(unavailable.length > 0 ? { unavailable } : {}),
    coverage,
    verified: final?.verified.length ?? 0,
    ...(final?.published !== undefined ? { published: final.published.version } : {}),
    ...(error !== undefined ? { error } : {}),
    next:
      error !== undefined
        ? `portolan map status --site ${input.site}`
        : complete
          ? `portolan map update --site ${input.site} --url ${input.url} --verify --publish (after the app changes)`
          : `portolan map coverage --site ${input.site} (record or exclude what is left)`,
  };
}

/** Lines for a person: the steps' outcomes, the writes to opt into, and what to run next. */
export function formatMapAuto(site: string, result: MapAutoResult): string[] {
  const lines = [
    `${site}: ${formatCoverage(result.coverage)}`,
    `  session   ${result.session}`,
    `  discover  ${result.discovered.ops} ops`,
    `  record    ${Object.keys(result.recorded).length === 0 ? "no gaps to record" : describeCounts(result.recorded)}`,
    `  publish   ${
      result.error !== undefined
        ? "nothing published"
        : result.published !== undefined
          ? `v${result.published}, ${result.verified} ops verified`
          : `nothing new to publish (${result.verified} verified)`
    }`,
  ];
  if (result.error !== undefined) {
    lines.push("", ...result.error.split("\n").slice(0, 12));
  }
  if (result.writes.length > 0) {
    lines.push(
      "",
      `${result.writes.length} control${result.writes.length === 1 ? "" : "s"} ${result.writes.length === 1 ? "sends a write and is" : "send writes and are"} excluded; opt one in with portolan policy allow-write --site ${site} "<label>", then run map auto again:`,
    );
    for (const write of result.writes.slice(0, 10)) {
      lines.push(
        `  ${write.id}  "${write.name}"${write.detail !== undefined ? `  ${write.detail}` : ""}`,
      );
    }
  }
  const unavailable = result.unavailable ?? [];
  if (unavailable.length > 0) {
    lines.push(
      "",
      `${unavailable.length} control${unavailable.length === 1 ? " is" : "s are"} unavailable (disabled in the data the crawl saw) and not counted; seed data to test them, or mark the ones disabled on purpose with a "${DISABLED_BY_DESIGN}" rule in policies/${site}.json:`,
    );
    for (const item of unavailable.slice(0, 10)) {
      lines.push(`  ${item.id}  "${item.name}" on ${item.page}`);
    }
    if (unavailable.length > 10) {
      lines.push(`  ... and ${unavailable.length - 10} more: portolan map coverage --site ${site}`);
    }
  }
  lines.push("", `next: ${result.next}`);
  return lines;
}

/**
 * Sign in from the recipe when the session is missing, expired, or about to
 * expire. Without a recipe, a session whose token reads as expired is still
 * tried: an access token often expires long before the session does.
 */
async function ensureSession(input: MapAutoInput, deps: MapAutoDeps): Promise<string> {
  const path = input.storageState;
  if (path === undefined) return "none; pages load signed out";

  let recipe: AuthRecipe | undefined;
  try {
    recipe = readRecipe(path);
  } catch (error) {
    throw new Error(
      `the recipe at ${recipePath(path)} is not valid JSON (${(error as Error).message}); fix it, or write it again with portolan init --login`,
    );
  }
  const now = (deps.now ?? Date.now)();
  let expiresAt: number | undefined;
  if (existsSync(path)) {
    try {
      expiresAt = sessionExpiry(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      expiresAt = undefined;
    }
  }
  const rotates = (value: AuthRecipe | undefined) =>
    value?.rotating === true ? " (the refresh token rotates: one browser at a time)" : "";
  const fresh = expiresAt === undefined || expiresAt - now > REFRESH_MARGIN_MS;

  if (existsSync(path) && (fresh || recipe === undefined)) {
    const expiry = expiresAt !== undefined ? `, ${describeExpiry(expiresAt, now)}` : "";
    return `${path}${expiry}${rotates(recipe)}${fresh ? "" : "; no recipe to sign in again with, so it is tried as is"}`;
  }
  if (recipe === undefined) {
    throw new Error(
      `no session at ${path} and no recipe to sign in with; run portolan init --login <sign-in path> --fill ..., or portolan auth login --out ${path} --wait-for <signed-in path>`,
    );
  }
  await (deps.refresh ?? runAuthRefresh)({
    out: path,
    ...(input.chrome !== undefined ? { chrome: input.chrome } : {}),
  });
  // Signing in records whether the token rotates.
  return `signed in from the recipe${rotates(readRecipe(path))}`;
}

function describeCounts(counts: Record<string, number>): string {
  return Object.entries(counts)
    .map(([status, n]) => `${n} ${status}`)
    .join(", ");
}
