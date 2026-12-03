import { z } from "zod";

import { QaError } from "../errors.js";
import { CHECK_CLASS_NAMES, LEVELS, type QaRecord, TECHNIQUES } from "./types.js";

const text = z.string().trim().min(1).max(2_000);
const id = z.string().min(1);
const ids = z.array(id).max(50);

/**
 * The edits an agent can make to a record. Each one is small and checked: ids must
 * exist, a case check is read from the store (the agent cannot claim a result), a
 * fixed finding names the passing check that shows it, a waiver needs a reason.
 */
export const OpSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("criterion.add"), text }).strict(),
  z
    .object({
      op: z.literal("risk.add"),
      area: text,
      likelihood: z.enum(LEVELS),
      impact: z.enum(LEVELS),
      rationale: text,
    })
    .strict(),
  z
    .object({
      op: z.literal("condition.add"),
      statement: text,
      technique: z.enum(TECHNIQUES),
      risk: z.enum(LEVELS),
      criterion: id.optional(),
      source: z.enum(["criterion", "diff", "guideline", "agent"]).optional(),
      operation: id.optional(),
      class: z.enum(CHECK_CLASS_NAMES).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("condition.set"),
      id,
      risk: z.enum(LEVELS).optional(),
      /** `blocked` with a note, or `planned` to unblock. */
      status: z.enum(["planned", "blocked"]).optional(),
      note: text.optional(),
      /** Attach the condition to an acceptance criterion it tests. */
      criterion: id.optional(),
      /** A reason to skip this condition. It is listed in the verdict and never hidden. */
      waive: z.string().trim().min(10).max(1_000).optional(),
      unwaive: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("check.case"),
      run_id: id,
      case_id: id,
      conditions: ids,
    })
    .strict(),
  z
    .object({
      op: z.literal("check.run"),
      run_id: id,
    })
    .strict(),
  z
    .object({
      op: z.literal("check.manual"),
      summary: text,
      status: z.enum(["pass", "fail"]),
      conditions: ids,
    })
    .strict(),
  z
    .object({
      op: z.literal("finding.add"),
      severity: z.enum(LEVELS),
      title: text,
      steps: z.array(text).max(30),
      expected: text,
      actual: text,
      condition: id.optional(),
      check: id.optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("finding.set"),
      id,
      status: z.enum(["open", "fixed", "wontfix"]),
      fix_check: id.optional(),
      note: text.optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("session.add"),
      charter: text,
      minutes: z.number().int().min(1).max(600).optional(),
      notes: z.array(text).max(100),
    })
    .strict(),
  z.object({ op: z.literal("promote"), ref: text }).strict(),
]);

export type Op = z.infer<typeof OpSchema>;

/** What a store lookup says about one case in one run. */
export type CaseLookup = { status: "pass" | "fail" | "error" | "skip"; summary: string };

/** One case result in a run, with the case's tags (`op:<id>`, `api:<class>`). */
export type RunLookup = Array<CaseLookup & { case_id: string; tags: string[] }>;

export type ApplyContext = {
  now: () => string;
  /** Every case result in a run. Undefined when the run does not exist. */
  lookupRun?: (runId: string) => RunLookup | undefined;
  /** Read one case result from a run. Undefined when the run or the case does not exist. */
  lookupCase: (runId: string, caseId: string) => CaseLookup | undefined;
  /** By whom a waiver is recorded. */
  by: "agent" | "user";
};

const bad = (message: string, next?: string): never => {
  throw new QaError("invalid_request", message, next === undefined ? undefined : { next: [next] });
};

function nextId(prefix: string, taken: { id: string }[]): string {
  let n = taken.length + 1;
  while (taken.some((item) => item.id === `${prefix}${n}`)) n += 1;
  return `${prefix}${n}`;
}

/** Apply edits in order to a copy of the record. Nothing is kept if one is refused. */
export function applyOps(
  input: QaRecord,
  ops: Op[],
  context: ApplyContext,
): { record: QaRecord; created: string[]; notes: string[] } {
  const record = structuredClone(input) as QaRecord;
  const created: string[] = [];
  const notes: string[] = [];
  const at = context.now();

  const condition = (conditionId: string) =>
    record.conditions.find((item) => item.id === conditionId) ??
    bad(`no condition "${conditionId}"`, "qa_change_status lists the condition ids");

  for (const raw of ops) {
    // The tool boundary validates already; this keeps the rules the same for every caller.
    const checked = OpSchema.safeParse(raw);
    if (!checked.success) {
      const issue = checked.error.issues[0];
      bad(`${raw.op}: ${issue?.path.join(".") ?? "input"}: ${issue?.message ?? "invalid"}`);
    }
    const op = (checked as { data: Op }).data;
    switch (op.op) {
      case "criterion.add": {
        const added = { id: nextId("k", record.criteria), text: op.text };
        record.criteria.push(added);
        created.push(added.id);
        break;
      }
      case "risk.add": {
        const added = {
          id: nextId("r", record.risks),
          area: op.area,
          likelihood: op.likelihood,
          impact: op.impact,
          rationale: op.rationale,
        };
        record.risks.push(added);
        created.push(added.id);
        break;
      }
      case "condition.add": {
        if (op.criterion !== undefined && !record.criteria.some((k) => k.id === op.criterion)) {
          bad(`no criterion "${op.criterion}"`, "add it first with criterion.add");
        }
        const added = {
          id: nextId("c", record.conditions),
          statement: op.statement,
          technique: op.technique,
          risk: op.risk,
          source: op.source ?? (op.criterion === undefined ? "agent" : "criterion"),
          ...(op.criterion !== undefined ? { criterion: op.criterion } : {}),
          ...(op.operation !== undefined ? { operation: op.operation } : {}),
          ...(op.class !== undefined ? { class: op.class } : {}),
          status: "planned" as const,
        };
        record.conditions.push(added);
        created.push(added.id);
        break;
      }
      case "condition.set": {
        const target = condition(op.id);
        if (op.risk !== undefined) target.risk = op.risk;
        if (op.criterion !== undefined) {
          if (!record.criteria.some((k) => k.id === op.criterion))
            bad(`no criterion "${op.criterion}"`);
          target.criterion = op.criterion;
        }
        if (op.status !== undefined) {
          if (op.status === "blocked" && op.note === undefined) {
            bad("a blocked condition needs a note saying what blocks it");
          }
          target.status = op.status;
        }
        if (op.note !== undefined) target.note = op.note.slice(0, 300);
        if (op.waive !== undefined) target.waiver = { reason: op.waive, by: context.by, at };
        if (op.unwaive === true) delete target.waiver;
        break;
      }
      case "check.run": {
        const before = created.length;
        const rows = context.lookupRun?.(op.run_id);
        if (rows === undefined) {
          bad(
            `no run "${op.run_id}"`,
            "run it with qa_run first, then pass the run id it returned",
          );
        }
        const unlinked: string[] = [];
        // Cases of one operation and check class prove the same conditions, so a run gives
        // one check per group with its worst result. One failing case among several passing
        // ones must not read as a pass just because it ran first.
        const groups = new Map<string, { conditions: string[]; rows: RunLookup }>();
        for (const row of rows as RunLookup) {
          const operations = row.tags.filter((t) => t.startsWith("op:")).map((t) => t.slice(3));
          const klass = row.tags.find((t) => t.startsWith("api:"))?.slice(4);
          const matched = record.conditions
            .filter(
              (item) =>
                item.operation !== undefined &&
                operations.includes(item.operation) &&
                (item.class === undefined || item.class === klass),
            )
            .map((item) => item.id);
          if (matched.length === 0) {
            unlinked.push(row.case_id);
            continue;
          }
          const key = matched.join(",");
          const group = groups.get(key) ?? { conditions: matched, rows: [] };
          group.rows.push(row);
          groups.set(key, group);
        }
        for (const group of groups.values()) {
          const worst =
            group.rows.find((row) => row.status === "fail") ??
            group.rows.find((row) => row.status === "error") ??
            group.rows.find((row) => row.status === "pass") ??
            group.rows[0];
          if (worst === undefined) continue;
          const failed = group.rows.filter(
            (row) => row.status === "fail" || row.status === "error",
          );
          const added = {
            id: nextId("x", record.checks),
            kind: "case" as const,
            ref: `${op.run_id}/${worst.case_id}`,
            status: worst.status,
            conditions: group.conditions,
            summary:
              failed.length === 0
                ? `${group.rows.length} case(s) in ${op.run_id}: ${worst.summary}`.slice(0, 1_000)
                : `${failed.length} of ${group.rows.length} case(s) in ${op.run_id} did not pass; ${worst.case_id}: ${worst.summary}`.slice(
                    0,
                    1_000,
                  ),
            at,
          };
          record.checks.push(added);
          created.push(added.id);
        }
        const linked = created.length - before;
        notes.push(
          `linked ${(rows as RunLookup).length - unlinked.length} case result(s) as ${linked} check(s), worst result per operation and check class`,
        );
        if (unlinked.length > 0) {
          notes.push(
            `${unlinked.length} result(s) matched no condition: ${unlinked.slice(0, 5).join(", ")}${unlinked.length > 5 ? "..." : ""}`,
          );
        }
        break;
      }
      case "check.case":
      case "check.manual": {
        for (const linked of op.conditions) condition(linked);
        if (op.conditions.length === 0) bad("a check must name the conditions it covers");

        if (op.op === "check.case") {
          const found = context.lookupCase(op.run_id, op.case_id);
          if (found === undefined) {
            bad(
              `run "${op.run_id}" has no case "${op.case_id}"`,
              "run it with qa_run first, then pass the run id it returned",
            );
          }
          const result = found as CaseLookup;
          const added = {
            id: nextId("x", record.checks),
            kind: "case" as const,
            ref: `${op.run_id}/${op.case_id}`,
            status: result.status,
            conditions: op.conditions,
            summary: result.summary.slice(0, 1_000),
            at,
          };
          record.checks.push(added);
          created.push(added.id);
        } else {
          const added = {
            id: nextId("x", record.checks),
            kind: "manual" as const,
            ref: "manual",
            status: op.status,
            conditions: op.conditions,
            summary: op.summary.slice(0, 1_000),
            at,
          };
          record.checks.push(added);
          created.push(added.id);
        }
        break;
      }
      case "finding.add": {
        if (op.condition !== undefined) condition(op.condition);
        if (op.check !== undefined && !record.checks.some((c) => c.id === op.check)) {
          bad(`no check "${op.check}"`);
        }
        const added = {
          id: nextId("f", record.findings),
          severity: op.severity,
          title: op.title,
          steps: op.steps,
          expected: op.expected,
          actual: op.actual,
          status: "open" as const,
          ...(op.condition !== undefined ? { condition: op.condition } : {}),
          ...(op.check !== undefined ? { check: op.check } : {}),
          at,
        };
        record.findings.push(added);
        created.push(added.id);
        break;
      }
      case "finding.set": {
        const target =
          record.findings.find((item) => item.id === op.id) ?? bad(`no finding "${op.id}"`);
        if (op.status === "fixed") {
          const proof = record.checks.find((item) => item.id === op.fix_check);
          if (proof === undefined || proof.status !== "pass" || proof.kind === "manual") {
            bad(
              `finding ${op.id} can be marked fixed only with fix_check naming a passing run (not a manual note)`,
              "re-run the failing case after the fix, add it with check.case, then pass its id",
            );
          }
          const proofAt = record.checks.indexOf(proof as (typeof record.checks)[number]);
          const failedAt =
            target.check === undefined
              ? -1
              : record.checks.findIndex((item) => item.id === target.check);
          if (proofAt <= failedAt) {
            bad(
              `fix_check ${op.fix_check} ran before the failing check ${target.check}, so it cannot show the fix`,
              "run the case again after the fix and add that run",
            );
          }
          if (
            target.condition !== undefined &&
            !(proof as { conditions: string[] }).conditions.includes(target.condition)
          ) {
            bad(`fix_check ${op.fix_check} does not cover condition ${target.condition}`);
          }
          target.fix_check = op.fix_check;
        }
        if (op.status === "wontfix" && op.note === undefined) {
          bad("a won't-fix finding needs a note saying why it is accepted");
        }
        target.status = op.status;
        if (op.note !== undefined) target.note = op.note;
        break;
      }
      case "session.add": {
        const added = {
          id: nextId("s", record.sessions),
          charter: op.charter,
          ...(op.minutes !== undefined ? { minutes: op.minutes } : {}),
          notes: op.notes,
          at,
        };
        record.sessions.push(added);
        created.push(added.id);
        break;
      }
      case "promote": {
        if (!record.promoted.includes(op.ref)) record.promoted.push(op.ref);
        break;
      }
    }
  }

  return { record, created, notes };
}
