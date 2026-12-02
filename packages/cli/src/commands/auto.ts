import { existsSync, readFileSync } from "node:fs";

import { type CapabilityCoverage, formatCoverage } from "@abubakarsiddiik/sources";

import { readRecipe, runAuthRefresh } from "./auth.js";
import { describeExpiry, sessionExpiry } from "./auth-recipe.js";
import { type MapBuildInput, type MapBuildResult, runMapBuild } from "./map.js";
import { type RecordOutcome, runRecordGaps } from "./record.js";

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
};

export type MapAutoDeps = {
  build?: typeof runMapBuild;
  record?: typeof runRecordGaps;
  refresh?: typeof runAuthRefresh;
  now?: () => number;
  /** One line per step as it starts and ends. */
  log?: (line: string) => void;
};

export type MapAutoResult = {
  /** What happened to the session: refreshed, kept, or none. */
  session: string;
  discovered: { ops: number; coverage: CapabilityCoverage };
  /** Recorded gaps by outcome; empty when there were none to record. */
  recorded: Record<string, number>;
  /** Controls whose click sent a write, excluded until opted in. */
  writes: RecordOutcome[];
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
  const build = deps.build ?? runMapBuild;
  const record = deps.record ?? runRecordGaps;
  const log = deps.log ?? (() => undefined);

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

  const recorded: Record<string, number> = {};
  let writes: RecordOutcome[] = [];
  if (discovery.coverage.missing > 0) {
    log(`recording ${discovery.coverage.missing} gaps in a browser that refuses writes`);
    const run = await record({
      site: input.site,
      mapsDir: input.mapsDir,
      tracesDir: input.tracesDir,
      policiesDir: input.policiesDir,
      baseUrl: input.url,
      ...(input.maxGaps !== undefined ? { max: input.maxGaps } : {}),
      ...(input.storageState !== undefined ? { storageState: input.storageState } : {}),
      ...(input.chrome !== undefined ? { chrome: input.chrome } : {}),
      ...(input.headless !== undefined ? { headless: input.headless } : {}),
      ...(input.settleMs !== undefined ? { settleMs: input.settleMs } : {}),
      ...(input.waitFor !== undefined ? { waitFor: input.waitFor } : {}),
    });
    for (const outcome of run.outcomes) {
      recorded[outcome.status] = (recorded[outcome.status] ?? 0) + 1;
    }
    writes = run.outcomes.filter((outcome) => outcome.status === "write");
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

  const coverage = final?.coverage ?? discovery.coverage;
  const complete = coverage.missing === 0 && coverage.stale === 0;
  return {
    session,
    discovered: { ops: discovery.draft.proposals.length, coverage: discovery.coverage },
    recorded,
    writes,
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
      `${result.writes.length} control${result.writes.length === 1 ? "" : "s"} sent a write and ${result.writes.length === 1 ? "was" : "were"} excluded; opt one in with portolan policy allow-write --site ${site} "<label>", then run map auto again:`,
    );
    for (const write of result.writes.slice(0, 10)) {
      lines.push(`  ${write.id}${write.detail !== undefined ? `  ${write.detail}` : ""}`);
    }
  }
  lines.push("", `next: ${result.next}`);
  return lines;
}

/** Sign in from the recipe when the session is missing or expired. */
async function ensureSession(input: MapAutoInput, deps: MapAutoDeps): Promise<string> {
  const path = input.storageState;
  if (path === undefined) return "none; pages load signed out";

  const recipe = readRecipe(path);
  const now = (deps.now ?? Date.now)();
  let expiresAt: number | undefined;
  if (existsSync(path)) {
    try {
      expiresAt = sessionExpiry(JSON.parse(readFileSync(path, "utf8")));
    } catch {
      expiresAt = undefined;
    }
  }
  const usable = existsSync(path) && (expiresAt === undefined || expiresAt > now);
  const rotating =
    recipe?.rotating === true ? " (the refresh token rotates: one browser at a time)" : "";

  if (usable) {
    return `${path}${expiresAt !== undefined ? `, ${describeExpiry(expiresAt, now)}` : ""}${rotating}`;
  }
  if (recipe === undefined) {
    throw new Error(
      `${existsSync(path) ? `the session at ${path} has expired` : `no session at ${path}`} and no recipe to sign in with; run portolan auth login --out ${path} --wait-for <signed-in path>, or portolan init --login <sign-in path> --fill ...`,
    );
  }
  await (deps.refresh ?? runAuthRefresh)({
    out: path,
    ...(input.chrome !== undefined ? { chrome: input.chrome } : {}),
  });
  // Signing in records whether the token rotates.
  const signedIn = readRecipe(path);
  return `signed in from the recipe${signedIn?.rotating === true ? " (the refresh token rotates: one browser at a time)" : ""}`;
}

function describeCounts(counts: Record<string, number>): string {
  return Object.entries(counts)
    .map(([status, n]) => `${n} ${status}`)
    .join(", ");
}
