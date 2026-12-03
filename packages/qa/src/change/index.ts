import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { apiSuite } from "../api/project.js";
import type { QaConfig } from "../config.js";
import { QaError } from "../errors.js";
import { gitChangedFiles } from "../git.js";
import type { RunReport } from "../store.js";
import { type Design, designChange as designFromSpec } from "./design.js";
import { type ApplyContext, applyOps, type CaseLookup, type Op, type RunLookup } from "./ops.js";
import { renderRecord } from "./render.js";
import { operationDiff } from "./scope.js";
import { listRecords, readRecord, recordPath, slugify, writeRecord } from "./store.js";
import { type QaRecord, RecordSchema } from "./types.js";
import { computeVerdict, conditionState, recordSha, type VerdictResult } from "./verdict.js";

export * from "./design.js";
export * from "./junit.js";
export * from "./ops.js";
export * from "./render.js";
export * from "./scope.js";
export * from "./store.js";
export * from "./tools.js";
export * from "./types.js";
export * from "./verdict.js";

export type StartInput = {
  title: string;
  id?: string | undefined;
  base?: string | undefined;
  criteria?: string[] | undefined;
};

export type ChangeStatus = {
  id: string;
  title: string;
  verdict: VerdictResult;
  issued?: { state: string; stale: boolean; at: string };
  counts: { criteria: number; conditions: number; checks: number; findings_open: number };
  conditions: Array<{
    id: string;
    statement: string;
    risk: string;
    technique: string;
    state: string;
  }>;
  next: string[];
};

const now = (): string => new Date().toISOString();

/** Open a record for a change. Nothing is overwritten: an existing id is an error. */
export function startChange(
  config: QaConfig,
  input: StartInput,
): { record: QaRecord; file: string; next: string[] } {
  const id = input.id ?? slugify(input.title);
  if (existsSync(recordPath(config, id))) {
    throw new QaError("invalid_request", `a QA record "${id}" already exists`, {
      next: ["qa_change_status shows it; qa_change_update edits it; or pick another id"],
    });
  }

  const base = input.base ?? config.baseRef;
  const operations = safely(() => operationDiff(config, base));
  const stamp = now();
  const record: QaRecord = RecordSchema.parse({
    schema: 1,
    id,
    title: input.title,
    created: stamp,
    updated: stamp,
    scope: {
      base,
      files: gitChangedFiles(config.root, base),
      ...(operations !== undefined ? { operations } : {}),
    },
    criteria: (input.criteria ?? []).map((text, index) => ({ id: `k${index + 1}`, text })),
    risks: [],
    conditions: [],
    checks: [],
    findings: [],
    sessions: [],
    promoted: [],
  });

  const file = writeRecord(config, record);
  return {
    record,
    file,
    next: [
      ...(record.criteria.length === 0
        ? ["add the acceptance criteria (criterion.add), asking the user if none are stated"]
        : []),
      operations === undefined
        ? "no OpenAPI spec is set up: design the conditions yourself (condition.add), or qa_api_import first"
        : `${operations.added.length} added, ${operations.changed.length} changed, ${operations.removed.length} removed operation(s): qa_change_design proposes the conditions`,
    ],
  };
}

export function updateChange(
  config: QaConfig,
  id: string,
  ops: Op[],
  context: Pick<ApplyContext, "lookupCase" | "lookupRun"> & { by?: "agent" | "user" },
): { created: string[]; notes: string[]; status: ChangeStatus } {
  const current = readRecord(config, id);
  const { record, created, notes } = applyOps(current, ops, {
    now,
    lookupCase: context.lookupCase,
    ...(context.lookupRun !== undefined ? { lookupRun: context.lookupRun } : {}),
    by: context.by ?? "agent",
  });
  record.updated = now();
  writeRecord(config, record);
  return { created, notes, status: statusOf(record) };
}

export function statusChange(config: QaConfig, id: string): ChangeStatus {
  return statusOf(readRecord(config, id));
}

export function changeList(config: QaConfig): ReturnType<typeof listRecords> {
  return listRecords(config);
}

/**
 * Compute the verdict. With `finish`, store it on the record (stamped with the commit and a
 * hash of the record, so a later edit makes it stale). The agent cannot choose the state.
 */
export function verdictChange(
  config: QaConfig,
  id: string,
  options: { finish?: boolean } = {},
): { verdict: VerdictResult; issued: boolean; next: string[] } {
  const record = readRecord(config, id);
  const verdict = computeVerdict(record);

  if (options.finish !== true) {
    return { verdict, issued: false, next: nextFor(verdict) };
  }

  record.verdict = {
    state: verdict.state,
    reasons: verdict.reasons,
    missing: verdict.missing,
    signoff_needed: verdict.signoff_needed,
    record_sha: recordSha(record),
    ...(commitOf(config.root) !== undefined ? { commit: commitOf(config.root) as string } : {}),
    at: now(),
  };
  record.updated = now();
  writeRecord(config, record);
  return { verdict, issued: true, next: nextFor(verdict) };
}

export function changeMarkdown(config: QaConfig, id: string): string {
  return renderRecord(readRecord(config, id));
}

function statusOf(record: QaRecord): ChangeStatus {
  const verdict = computeVerdict(record);
  const issued = record.verdict;
  return {
    id: record.id,
    title: record.title,
    verdict,
    ...(issued !== undefined
      ? {
          issued: {
            state: issued.state,
            stale: issued.record_sha !== recordSha(record),
            at: issued.at,
          },
        }
      : {}),
    counts: {
      criteria: record.criteria.length,
      conditions: record.conditions.length,
      checks: record.checks.length,
      findings_open: record.findings.filter((item) => item.status === "open").length,
    },
    conditions: record.conditions.map((item) => ({
      id: item.id,
      statement: item.statement,
      risk: item.risk,
      technique: item.technique,
      state: stateName(record, item.id),
    })),
    next: nextFor(verdict),
  };
}

function stateName(record: QaRecord, id: string): string {
  const found = record.conditions.find((item) => item.id === id);
  return found === undefined ? "unknown" : conditionState(record, found);
}

function nextFor(verdict: VerdictResult): string[] {
  if (verdict.state === "pass")
    return ["qa_change_verdict with finish to issue it, then qa_change_record for the summary"];
  return verdict.missing.length > 0
    ? verdict.missing.slice(0, 5)
    : ["fix the failing items, run them again, then ask for the verdict"];
}

function commitOf(root: string): string | undefined {
  try {
    return (
      execFileSync("git", ["rev-parse", "--short", "HEAD"], {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

/**
 * Read a case's result from the run store, so a check carries what the harness saw and
 * not what the agent says it saw. The last attempt counts.
 */
export function caseLookup(
  getRun: (id: string) => RunReport | undefined,
): ApplyContext["lookupCase"] {
  return (runId, caseId): CaseLookup | undefined => {
    const rows = getRun(runId)?.cases.filter((item) => item.case_id === caseId) ?? [];
    const last = rows[rows.length - 1];
    if (last === undefined) return undefined;
    const status: CaseLookup["status"] =
      last.status === "pass" || last.status === "fixed"
        ? "pass"
        : last.status === "fail" || last.status === "known_failure"
          ? "fail"
          : last.status === "skip"
            ? "skip"
            : "error";
    return { status, summary: last.fail_reason ?? `${caseId} ${last.status}` };
  };
}

/**
 * Propose the test design for what the change touches. With `apply`, add it to the record
 * (skipping what is already there). Without it, nothing is written: the plan is shown first.
 */
export function designForChange(
  config: QaConfig,
  id: string,
  options: { apply?: boolean } = {},
): {
  proposed: Design["proposed"];
  uncovered: { operation: string; check: string; reason: string }[];
  applied: string[];
  next: string[];
} {
  const record = readRecord(config, id);
  const scope = record.scope.operations;
  if (scope === undefined) {
    throw new QaError(
      "precondition_failed",
      "this record has no operation scope: no OpenAPI spec was set up when it started",
      {
        next: [
          "qa_api_import the spec, then start a new record; or design the conditions yourself with condition.add",
        ],
      },
    );
  }

  const { spec, suite } = apiSuite(config);
  const design = designFromSpec(spec, scope);
  const have = new Set(
    record.conditions.map(
      (item) => `${item.operation ?? ""}|${item.class ?? ""}|${item.statement}`,
    ),
  );
  const fresh = design.proposed.filter(
    (item) => !have.has(`${item.operation ?? ""}|${item.class ?? ""}|${item.statement}`),
  );

  const touched = new Set([...scope.added, ...scope.changed]);
  const uncovered = suite.uncovered
    .filter((item) => touched.has(item.operation))
    .map((item) => ({ operation: item.operation, check: item.check, reason: item.reason }));

  let applied: string[] = [];
  if (options.apply === true && fresh.length > 0) {
    applied = updateChange(config, id, fresh, { lookupCase: () => undefined }).created;
  }

  return {
    proposed: fresh,
    uncovered,
    applied,
    next:
      options.apply === true
        ? [
            "attach each acceptance criterion to the conditions that test it (condition.set criterion), add conditions only the criteria can say, then qa_api_generate with for_change to build the cases",
          ]
        : [
            "show this plan to the user; qa_change_design with apply adds it. Anything under uncovered needs a hand-made case, a test in the project's own tools, or a waiver with a reason",
          ],
  };
}

/** Every case result in a run with the case's tags, so a run can be linked to conditions in one call. */
export function runLookup(
  getRun: (id: string) => RunReport | undefined,
  readCaseTags: (caseId: string) => string[],
): NonNullable<ApplyContext["lookupRun"]> {
  const one = caseLookup(getRun);
  return (runId): RunLookup | undefined => {
    const report = getRun(runId);
    if (report === undefined) return undefined;
    const ids = [...new Set(report.cases.map((item) => item.case_id))];
    return ids.flatMap((caseId) => {
      const found = one(runId, caseId);
      return found === undefined ? [] : [{ ...found, case_id: caseId, tags: readCaseTags(caseId) }];
    });
  };
}

function safely<T>(run: () => T): T | undefined {
  try {
    return run();
  } catch {
    return undefined;
  }
}

/**
 * Record what an external tool run or an imported result showed. The status comes from the
 * parsed result, never from the caller, and the conditions it covers must be named.
 */
export function attachCheck(
  config: QaConfig,
  id: string,
  input: {
    kind: "tool" | "import";
    ref: string;
    status: "pass" | "fail" | "error";
    conditions: string[];
    summary: string;
  },
): ChangeStatus {
  const record = readRecord(config, id);
  if (input.conditions.length === 0) {
    throw new QaError("invalid_request", "name the conditions this result covers", {
      next: ["qa_change_status lists the condition ids"],
    });
  }
  for (const condition of input.conditions) {
    if (!record.conditions.some((item) => item.id === condition)) {
      throw new QaError("invalid_request", `no condition "${condition}"`);
    }
  }
  let n = record.checks.length + 1;
  while (record.checks.some((item) => item.id === `x${n}`)) n += 1;
  record.checks.push({
    id: `x${n}`,
    kind: input.kind,
    ref: input.ref,
    status: input.status,
    conditions: input.conditions,
    summary: input.summary.slice(0, 1_000),
    at: now(),
  });
  record.updated = now();
  writeRecord(config, record);
  return statusOf(record);
}

/** The operations a change adds or changes: what a scoped `qa api generate` builds cases for. */
export function changeOperations(config: QaConfig, id: string): string[] {
  const found = readRecord(config, id).scope.operations;
  if (found === undefined) {
    throw new QaError("precondition_failed", `record "${id}" has no operation scope`, {
      next: ["start the change with qa_change_start after qa api init, so the spec diff is known"],
    });
  }
  return [...found.added, ...found.changed];
}
