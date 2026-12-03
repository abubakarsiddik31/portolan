import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

import type { QaConfig } from "../config.js";
import { QaError } from "../errors.js";
import { gitChangedFiles } from "../git.js";
import type { RunReport } from "../store.js";
import { type ApplyContext, applyOps, type CaseLookup, type Op } from "./ops.js";
import { renderRecord } from "./render.js";
import { listRecords, readRecord, recordPath, slugify, writeRecord } from "./store.js";
import { type QaRecord, RecordSchema } from "./types.js";
import { computeVerdict, conditionState, recordSha, type VerdictResult } from "./verdict.js";

export * from "./ops.js";
export * from "./render.js";
export * from "./store.js";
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
  const stamp = now();
  const record: QaRecord = RecordSchema.parse({
    schema: 1,
    id,
    title: input.title,
    created: stamp,
    updated: stamp,
    scope: { base, files: gitChangedFiles(config.root, base) },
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
    next:
      record.criteria.length === 0
        ? ["add the acceptance criteria (criterion.add), asking the user if none are stated"]
        : [
            "design the conditions (condition.add), tagged by technique and risk, and show the plan",
          ],
  };
}

export function updateChange(
  config: QaConfig,
  id: string,
  ops: Op[],
  context: Pick<ApplyContext, "lookupCase"> & { by?: "agent" | "user" },
): { created: string[]; status: ChangeStatus } {
  const current = readRecord(config, id);
  const { record, created } = applyOps(current, ops, {
    now,
    lookupCase: context.lookupCase,
    by: context.by ?? "agent",
  });
  record.updated = now();
  writeRecord(config, record);
  return { created, status: statusOf(record) };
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
