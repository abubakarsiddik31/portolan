import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import type { QaConfig } from "../config.js";
import { QaError } from "../errors.js";
import type { QaService } from "../service.js";
import { caseContentSha, loadCases, type QaCase } from "../spec.js";
import {
  CHECK_CLASSES,
  DEFAULT_LATENCY_MS,
  DEFAULT_MAX_INVALID,
  type Uncovered,
} from "./derive.js";
import { type ApiOperation, type ApiSpec, loadOpenApi } from "./openapi.js";
import { deriveSuite, type Suite } from "./suite.js";

/**
 * What `qa api` remembers between runs: which spec it reads, and what it generated
 * from it. It is committed with the cases, so a teammate's `qa api sync` sees the
 * same operations changing.
 */
export type ApiState = {
  version: 1;
  /** The spec, relative to the project root. */
  spec: string;
  specSha: string;
  /** Operation id -> hash of its definition when cases were last generated. */
  operations: Record<string, string>;
  /** Case id -> hash of the content we generated, to tell a hand edit from a spec change. */
  cases: Record<string, { operation: string; sha: string }>;
  /** What generate was last given, so sync and coverage derive the same suite. */
  options?: ApiOptions;
};

export function apiStatePath(config: QaConfig): string {
  return join(dirname(config.cases), "api.json");
}

export function readApiState(config: QaConfig): ApiState | undefined {
  const path = apiStatePath(config);
  if (!existsSync(path)) return undefined;

  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as ApiState;
    if (parsed.version !== 1 || typeof parsed.spec !== "string") throw new Error("shape");
    return parsed;
  } catch {
    throw new QaError(
      "spec_error",
      `${path} is not a qa api state file; delete it and run qa api init`,
    );
  }
}

function writeApiState(config: QaConfig, state: ApiState): void {
  const path = apiStatePath(config);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, "utf8");
}

function requireState(config: QaConfig): ApiState {
  const state = readApiState(config);
  if (state === undefined) {
    throw new QaError("not_found", "no OpenAPI spec is set up", {
      next: ["qa api init --spec <openapi file or url>"],
    });
  }
  return state;
}

function loadSpec(config: QaConfig, state: ApiState): ApiSpec {
  const path = isAbsolute(state.spec) ? state.spec : resolve(config.root, state.spec);
  return loadOpenApi(path);
}

export type ApiInitResult = {
  spec: string;
  title: string;
  openapi: string;
  operations: number;
  skipped: ApiSpec["skipped"];
  servers: string[];
  next: string[];
};

/**
 * Point the project at an OpenAPI document: a file in the repo, or a URL, which is
 * fetched once and saved so the cases stay tied to a version you can read.
 */
export async function apiInit(
  config: QaConfig,
  input: { spec: string; fetchImpl?: typeof fetch; confine?: boolean },
): Promise<ApiInitResult> {
  let specPath: string;

  if (/^https?:\/\//i.test(input.spec)) {
    const text = await download(input.spec, input.fetchImpl ?? fetch);
    const extension = text.trimStart().startsWith("{") ? "json" : "yaml";
    specPath = join(dirname(config.cases), `openapi.${extension}`);
    // Parse the copy before it replaces the spec the cases were generated from.
    const staged = join(dirname(config.cases), `.openapi-incoming.${extension}`);
    mkdirSync(dirname(specPath), { recursive: true });
    writeFileSync(staged, text.endsWith("\n") ? text : `${text}\n`, "utf8");
    try {
      loadOpenApi(staged);
      renameSync(staged, specPath);
    } finally {
      rmSync(staged, { force: true });
    }
  } else {
    specPath = isAbsolute(input.spec) ? input.spec : resolve(config.root, input.spec);
    if (input.confine === true) {
      const inside = relative(config.root, specPath);
      if (inside.startsWith("..") || isAbsolute(inside)) {
        throw new QaError(
          "invalid_request",
          "the spec file must be inside the project; an operator can import one from outside with the CLI",
        );
      }
    }
    if (!existsSync(specPath)) {
      throw new QaError("not_found", `the OpenAPI file ${input.spec} does not exist`);
    }
  }

  const spec = loadOpenApi(specPath);
  const stored = relative(config.root, specPath).split("\\").join("/");
  const previous = readApiState(config);

  writeApiState(config, {
    version: 1,
    spec: stored,
    specSha: spec.sha,
    // Operation and case ids are the stable keys, so what was generated is remembered
    // even when the spec moves or is re-fetched in another format.
    operations: previous?.operations ?? {},
    cases: previous?.cases ?? {},
    ...(previous?.options !== undefined ? { options: previous.options } : {}),
  });

  return {
    spec: stored,
    title: spec.title,
    openapi: spec.openapi,
    operations: spec.operations.length,
    skipped: spec.skipped,
    servers: spec.servers,
    next: ["qa api plan", "qa api generate"],
  };
}

/** Link-local addresses, where cloud instances serve their credentials. */
function isMetadataHost(url: string): boolean {
  const host = new URL(url).hostname.toLowerCase();
  return (
    host.startsWith("169.254.") ||
    host === "metadata.google.internal" ||
    host.startsWith("[fe80:") ||
    host.startsWith("[fd00:ec2")
  );
}

async function download(url: string, fetchImpl: typeof fetch): Promise<string> {
  let response: Response;
  try {
    if (isMetadataHost(url)) {
      throw new QaError("invalid_request", `${url} is a cloud metadata address, not an API spec`);
    }
    response = await fetchImpl(url, {
      headers: { accept: "application/json, application/yaml, text/yaml, */*;q=0.5" },
      // A redirect could lead to an address that was refused above.
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    throw new QaError("harness_error", `could not fetch ${url}: ${(error as Error).message}`);
  }
  if (!response.ok) {
    throw new QaError(
      "harness_error",
      `${url} answered ${response.status}; expected the OpenAPI document`,
    );
  }
  return response.text();
}

export type ApiPlan = {
  spec: string;
  operations: number;
  cases: number;
  by_check: Record<string, number>;
  /** Cases that send a write request. They need an environment with writes on. */
  writes: number;
  /** Write cases with no cleanup, so each run leaves data behind. */
  without_cleanup: string[];
  uncovered: Uncovered[];
  skipped: ApiSpec["skipped"];
};

export type ApiOptions = {
  latencyMs?: number;
  maxInvalid?: number;
  /** Two environment profiles for the authorization checks: B must not reach what A made. */
  profiles?: [string, string];
};

/** What the command was given, over what generate last used, over the spec's own hints. */
function derive(state: ApiState, spec: ApiSpec, given: ApiOptions): Suite {
  const options = { ...state.options, ...given };
  return deriveSuite(spec, {
    file: state.spec,
    latencyMs: options.latencyMs ?? spec.hints.latency_ms ?? DEFAULT_LATENCY_MS,
    maxInvalid: options.maxInvalid ?? DEFAULT_MAX_INVALID,
    ...(options.profiles !== undefined ? { profiles: options.profiles } : {}),
  });
}

/** The current spec, the suite derived from it, and the state: what change QA designs from. */
export function apiSuite(
  config: QaConfig,
  options: ApiOptions = {},
): { state: ApiState; spec: ApiSpec; suite: Suite } {
  const state = requireState(config);
  const spec = loadSpec(config, state);
  return { state, spec, suite: derive(state, spec, options) };
}

/** What the generated suite would contain, without writing anything. */
export function apiPlan(config: QaConfig, options: ApiOptions = {}): ApiPlan {
  const state = requireState(config);
  const spec = loadSpec(config, state);
  const derived = derive(state, spec, options);

  const byCheck: Record<string, number> = {};
  for (const item of derived.cases) {
    const check = checkOf(item);
    byCheck[check] = (byCheck[check] ?? 0) + 1;
  }

  return {
    spec: state.spec,
    operations: spec.operations.length,
    cases: derived.cases.length,
    by_check: byCheck,
    writes: derived.cases.filter((item) => item.effect !== "read").length,
    without_cleanup: derived.cases
      .filter((item) => item.tags.includes("no-cleanup"))
      .map((item) => item.id),
    uncovered: derived.uncovered,
    skipped: spec.skipped,
  };
}

export type ApiGenerateReport = {
  written: string[];
  updated: string[];
  unchanged: string[];
  /** A case someone edited by hand, left alone. */
  kept: string[];
  /** Cases for operations that are gone from the spec. */
  stale: string[];
  pruned: string[];
  operations: { added: string[]; changed: string[]; removed: string[] };
  uncovered: Uncovered[];
  next: string[];
};

/**
 * Write the default suite as draft cases.
 *
 * A case is rewritten only when it is still what we generated: a case you edited
 * is kept and reported, never overwritten. Only `qa verify` promotes a draft.
 * With `onlyChanged`, new operations are listed but not added, which is what
 * `qa api sync` does after the spec changes.
 */
export function apiGenerate(
  config: QaConfig,
  service: QaService,
  options: ApiOptions & {
    onlyChanged?: boolean;
    prune?: boolean;
    dryRun?: boolean;
    /** Generate only for these operation ids (a change's scope); the rest is left alone. */
    operations?: string[];
  } = {},
): ApiGenerateReport {
  const state = requireState(config);
  const spec = loadSpec(config, state);
  const full = derive(state, spec, options);

  const scope = options.operations === undefined ? undefined : new Set(options.operations);
  if (scope !== undefined) {
    const unknown = [...scope].filter((id) => !spec.operations.some((op) => op.id === id));
    if (unknown.length > 0) {
      throw new QaError("not_found", `the spec has no operation ${unknown.join(", ")}`, {
        next: ["qa_api_coverage lists the operation ids"],
      });
    }
  }
  const inScope = (item: QaCase): boolean =>
    scope === undefined ||
    scope.has(item.openapi?.operation_id ?? "") ||
    item.tags.some((tag) => tag.startsWith("op:") && scope.has(tag.slice(3)));
  const derived: Suite =
    scope === undefined
      ? full
      : {
          ...full,
          cases: full.cases.filter(inScope),
          uncovered: full.uncovered.filter((item) => scope.has(item.operation)),
        };

  const known = state.operations;
  const operations = {
    added: spec.operations.filter((op) => known[op.id] === undefined).map((op) => op.id),
    changed: spec.operations
      .filter((op) => known[op.id] !== undefined && known[op.id] !== op.sha)
      .map((op) => op.id),
    removed: Object.keys(known).filter((id) => !spec.operations.some((op) => op.id === id)),
  };
  const addedSet = new Set(operations.added);

  const onDisk = new Map(loadCases(config.cases).map((item) => [item.spec.id, item.spec]));
  const report: ApiGenerateReport = {
    written: [],
    updated: [],
    unchanged: [],
    kept: [],
    stale: [],
    pruned: [],
    operations,
    uncovered: derived.uncovered,
    next: [],
  };

  const nextCases: ApiState["cases"] = { ...state.cases };
  const derivedIds = new Set<string>();

  for (const item of derived.cases) {
    derivedIds.add(item.id);
    const operation = item.openapi?.operation_id ?? "";
    const sha = caseContentSha(item);
    const existing = onDisk.get(item.id);

    if (existing === undefined) {
      // After a spec change, sync does not add what the spec newly offers.
      if (options.onlyChanged === true && addedSet.has(operation)) continue;
      if (options.dryRun !== true) service.caseWrite(item);
      nextCases[item.id] = { operation, sha };
      report.written.push(item.id);
      continue;
    }

    const existingSha = caseContentSha(existing);
    if (existingSha === sha) {
      nextCases[item.id] = { operation, sha };
      report.unchanged.push(item.id);
      continue;
    }

    // Ours and untouched since we wrote it: the spec changed, so the case follows.
    if (state.cases[item.id]?.sha === existingSha) {
      if (options.dryRun !== true) service.caseWrite(preserveFlags(item, existing));
      nextCases[item.id] = { operation, sha };
      report.updated.push(item.id);
      continue;
    }

    report.kept.push(item.id);
  }

  for (const [id, entry] of Object.entries(state.cases)) {
    if (derivedIds.has(id)) continue;
    // A scoped run says nothing about the cases of other operations.
    if (scope !== undefined && !scope.has(entry.operation)) continue;
    const existing = onDisk.get(id);
    if (existing === undefined) {
      delete nextCases[id];
      continue;
    }
    report.stale.push(id);

    const untouched = caseContentSha(existing) === entry.sha;
    if (options.prune === true && untouched && options.dryRun !== true) {
      rmSync(join(config.cases, `${id}.json`), { force: true });
      delete nextCases[id];
      report.pruned.push(id);
    }
  }

  if (options.dryRun !== true) {
    const nextOperations: Record<string, string> =
      scope === undefined ? {} : { ...state.operations };
    for (const op of spec.operations) {
      if (scope !== undefined && !scope.has(op.id)) continue;
      // An operation we did not add stays unrecorded, so a later generate still sees it as new.
      if (options.onlyChanged === true && addedSet.has(op.id)) continue;
      nextOperations[op.id] = op.sha;
    }
    writeApiState(config, {
      ...state,
      specSha: spec.sha,
      operations: nextOperations,
      cases: nextCases,
      options: {
        ...state.options,
        ...(options.latencyMs !== undefined ? { latencyMs: options.latencyMs } : {}),
        ...(options.maxInvalid !== undefined ? { maxInvalid: options.maxInvalid } : {}),
        ...(options.profiles !== undefined ? { profiles: options.profiles } : {}),
      },
    });
    ensureSuite(config);
    service.sync();
  }

  report.next = nextSteps(report);
  return report;
}

/** `--suite api` selects the generated cases. Written once; a team may then edit it. */
function ensureSuite(config: QaConfig): void {
  const path = join(config.suites, "api.json");
  if (existsSync(path)) return;
  mkdirSync(dirname(path), { recursive: true });
  const suite = {
    schema: 1,
    name: "api",
    title: "API checks from the OpenAPI spec",
    include: { tags: ["api"] },
    continue_on_failure: true,
  };
  writeFileSync(path, `${JSON.stringify(suite, null, 2)}\n`, "utf8");
}

/** A hand-set expect_failure survives a regeneration. */
function preserveFlags(item: QaCase, existing: QaCase): QaCase {
  return existing.expect_failure !== undefined
    ? { ...item, expect_failure: existing.expect_failure }
    : item;
}

function nextSteps(report: ApiGenerateReport): string[] {
  const steps: string[] = [];
  const touched = report.written.length + report.updated.length;
  if (touched > 0) {
    steps.push(
      "read the new cases, then: qa verify --suite api (set QA_* credentials and --env first for a protected API)",
    );
  }
  if (report.kept.length > 0)
    steps.push(`${report.kept.length} hand-edited case(s) were left as they are`);
  if (report.operations.added.length > 0)
    steps.push("new operations: qa api generate adds their cases");
  if (report.stale.length > 0)
    steps.push("stale cases: qa api generate --prune removes the untouched ones");
  return steps;
}

export type CoverageCell =
  | { state: "covered"; cases: number; verified: number }
  | { state: "uncovered"; reason: string }
  | { state: "n/a" };

export type ApiCoverageRow = {
  operation: string;
  method: string;
  path: string;
  checks: Record<string, CoverageCell>;
};

export type ApiCoverage = {
  spec: string;
  rows: ApiCoverageRow[];
  summary: {
    operations: number;
    fully_covered: number;
    cells: number;
    covered: number;
    verified: number;
  };
  /** Operations in the spec that have changed or been added since cases were generated. */
  drift: { added: string[]; changed: string[]; removed: string[] };
};

/** Operations x checks: what is covered, what is verified, and why a gap is a gap. */
export function apiCoverage(
  config: QaConfig,
  service: QaService,
  options: ApiOptions = {},
): ApiCoverage {
  const state = requireState(config);
  const spec = loadSpec(config, state);
  const derived = derive(state, spec, options);
  const rows = service.list({ tag: "api" });

  const inChain = new Set(
    derived.chains.flatMap((chain) =>
      [chain.create, chain.get, chain.update, chain.remove, chain.list]
        .filter((op): op is ApiOperation => op !== undefined)
        .map((op) => op.id),
    ),
  );

  const rowsFor = (op: ApiOperation, check: string) =>
    rows.filter((row) => row.tags.includes(`op:${op.id}`) && row.tags.includes(`api:${check}`));

  const result: ApiCoverageRow[] = spec.operations.map((op) => {
    const checks: Record<string, CoverageCell> = {};

    for (const check of CHECK_CLASSES) {
      // A resource's lifecycle is its happy path: it reads, changes and deletes it for real.
      const found =
        check === "happy"
          ? [...rowsFor(op, "happy"), ...rowsFor(op, "lifecycle")]
          : rowsFor(op, check);
      if (found.length > 0) {
        checks[check] = {
          state: "covered",
          cases: found.length,
          verified: found.filter((row) => row.status === "verified").length,
        };
        continue;
      }

      const reason = derived.uncovered.find(
        (item) => item.operation === op.id && (item.check === check || item.check === "all"),
      )?.reason;
      checks[check] =
        reason !== undefined
          ? { state: "uncovered", reason }
          : applicable(op, check, inChain)
            ? { state: "uncovered", reason: "no case yet: run qa api generate" }
            : { state: "n/a" };
    }

    return { operation: op.id, method: op.method, path: op.path, checks };
  });

  const cells = result
    .flatMap((row) => Object.values(row.checks))
    .filter((cell) => cell.state !== "n/a");
  const covered = cells.filter((cell) => cell.state === "covered");

  return {
    spec: state.spec,
    rows: result,
    summary: {
      operations: result.length,
      fully_covered: result.filter((row) =>
        Object.values(row.checks).every((cell) => cell.state !== "uncovered"),
      ).length,
      cells: cells.length,
      covered: covered.length,
      verified: covered.filter((cell) => cell.state === "covered" && cell.verified === cell.cases)
        .length,
    },
    drift: {
      added: spec.operations
        .filter((op) => state.operations[op.id] === undefined)
        .map((op) => op.id),
      changed: spec.operations
        .filter((op) => state.operations[op.id] !== undefined && state.operations[op.id] !== op.sha)
        .map((op) => op.id),
      removed: Object.keys(state.operations).filter(
        (id) => !spec.operations.some((op) => op.id === id),
      ),
    },
  };
}

function applicable(op: ApiOperation, check: string, inChain: Set<string>): boolean {
  if (check === "lifecycle" || check === "idempotency" || check === "authz") {
    return inChain.has(op.id);
  }
  if (check === "happy") return op.streaming === undefined;
  if (check === "auth") return op.secured;
  if (check === "stream") return op.streaming !== undefined || op.hints.stream !== undefined;
  if (check === "structured") return op.hints.structured !== undefined;
  if (check === "invalid") {
    return op.body !== undefined || op.params.some((param) => param.in !== "path");
  }
  return true;
}

function checkOf(item: QaCase): string {
  const tag = item.tags.find((entry) => entry.startsWith("api:"));
  return tag === undefined ? "other" : tag.slice("api:".length);
}
