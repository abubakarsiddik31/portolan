import { createHash } from "node:crypto";

import type { Condition, Level, QaRecord, VerdictState } from "./types.js";

/**
 * Where a condition stands, from the checks linked to it. The agent never sets this:
 * it follows from what ran, so a condition cannot be argued into "passing".
 */
export type ConditionState =
  | "waived"
  | "passing"
  | "failing"
  | "errored"
  | "manual_only"
  | "blocked"
  | "unexecuted";

const HIGH: Level[] = ["critical", "high"];
const isHigh = (level: Level): boolean => HIGH.includes(level);

export function conditionState(record: QaRecord, condition: Condition): ConditionState {
  if (condition.waiver !== undefined) return "waived";

  const linked = record.checks.filter((check) => check.conditions.includes(condition.id));
  const strong = linked.filter((check) => check.kind !== "manual");
  const manual = linked.filter((check) => check.kind === "manual");

  if (strong.length > 0) {
    const latest = strong[strong.length - 1];
    if (latest?.status === "pass") return "passing";
    if (latest?.status === "fail") return "failing";
    return "errored";
  }

  if (manual.length > 0) {
    const latest = manual[manual.length - 1];
    if (latest?.status === "fail") return "failing";
    // The agent saying "I looked and it was fine" is enough for a low-risk condition and
    // never for a high-risk one: those need a run the harness can show.
    if (latest?.status === "pass") return isHigh(condition.risk) ? "manual_only" : "passing";
    return "errored";
  }

  return condition.status === "blocked" ? "blocked" : "unexecuted";
}

export type VerdictResult = {
  state: VerdictState;
  reasons: string[];
  /** What would change the verdict, as things to do. */
  missing: string[];
  /** Worth knowing; does not change the verdict. */
  notes: string[];
  signoff_needed: boolean;
  counts: Record<ConditionState, number>;
};

const STATES: ConditionState[] = [
  "waived",
  "passing",
  "failing",
  "errored",
  "manual_only",
  "blocked",
  "unexecuted",
];

/**
 * The exit criteria, in code:
 * - every acceptance criterion has conditions, and each is passing or waived;
 * - every critical or high-risk condition is passing or waived, shown by a run (not by say-so);
 * - no open critical or high finding, and no failing condition left unexplained;
 * - every waiver has a reason (enforced when it is recorded).
 *
 * `fail` beats `blocked` beats `conditional` beats `pass`.
 */
export function computeVerdict(record: QaRecord): VerdictResult {
  const reasons: string[] = [];
  const missing: string[] = [];
  const notes: string[] = [];
  let fail = false;
  let blocked = false;
  let conditional = false;
  let signoff = false;

  const state = new Map<string, ConditionState>();
  const counts = Object.fromEntries(STATES.map((item) => [item, 0])) as Record<
    ConditionState,
    number
  >;
  for (const condition of record.conditions) {
    const value = conditionState(record, condition);
    state.set(condition.id, value);
    counts[value] += 1;
  }

  if (record.criteria.length === 0) {
    blocked = true;
    reasons.push("no acceptance criteria are recorded");
    missing.push(
      "add the acceptance criteria (ask the user if none are stated); a change with nothing to meet cannot pass",
    );
  }
  if (record.conditions.length === 0) {
    blocked = true;
    reasons.push("no test conditions are recorded");
    missing.push("design the test conditions for this change and add them");
  }

  for (const criterion of record.criteria) {
    const own = record.conditions.filter((item) => item.criterion === criterion.id);
    if (own.length === 0) {
      blocked = true;
      reasons.push(`criterion ${criterion.id} has no condition that tests it`);
      missing.push(`add a condition for criterion ${criterion.id}: "${criterion.text}"`);
      continue;
    }
    for (const condition of own) {
      const value = state.get(condition.id);
      if (value === "passing" || value === "waived" || value === "failing") continue;
      blocked = true;
      reasons.push(`criterion ${criterion.id}: condition ${condition.id} is ${value}`);
      missing.push(`${action(condition, value)} (criterion ${criterion.id})`);
    }
  }

  for (const condition of record.conditions) {
    const value = state.get(condition.id) ?? "unexecuted";
    const high = isHigh(condition.risk);
    const explained = record.findings.some(
      (finding) => finding.condition === condition.id && finding.status !== "fixed",
    );

    if (value === "failing") {
      if (!explained) {
        missing.push(
          `record a finding for failing condition ${condition.id} (${condition.statement})`,
        );
      }
      // A failure stops the change when it is high risk, when it is a criterion the change
      // must meet, or when nobody wrote it up. A lower-risk failure that is recorded as a
      // finding downgrades the verdict to conditional and is shown to the reviewer.
      const tied = record.criteria.some((item) => item.id === condition.criterion);
      if (high || tied || !explained) {
        fail = true;
        reasons.push(`condition ${condition.id} (${condition.risk} risk) is failing`);
      } else {
        conditional = true;
        notes.push(`${condition.risk}-risk condition ${condition.id} fails, recorded as a finding`);
      }
    } else if (high && value !== "passing" && value !== "waived") {
      if (!record.criteria.some((item) => item.id === condition.criterion)) {
        blocked = true;
        reasons.push(`${condition.risk}-risk condition ${condition.id} is ${value}`);
        missing.push(action(condition, value));
      }
    } else if (value === "unexecuted" || value === "errored" || value === "blocked") {
      // Not tied to a criterion and not high risk: it weakens the verdict, it does not stop it.
      if (condition.risk === "medium") {
        conditional = true;
        notes.push(`medium-risk condition ${condition.id} is ${value}`);
      } else {
        notes.push(`low-risk condition ${condition.id} is ${value}`);
      }
    }

    if (condition.waiver !== undefined) {
      conditional = true;
      notes.push(
        `condition ${condition.id} (${condition.risk} risk) waived by ${condition.waiver.by}: ${condition.waiver.reason}`,
      );
      if (high) signoff = true;
    }
  }

  for (const finding of record.findings) {
    if (finding.status === "open") {
      if (isHigh(finding.severity)) {
        fail = true;
        reasons.push(`open ${finding.severity} finding ${finding.id}: ${finding.title}`);
      } else {
        conditional = true;
        notes.push(`open ${finding.severity} finding ${finding.id}: ${finding.title}`);
      }
    } else if (finding.status === "wontfix") {
      conditional = true;
      if (isHigh(finding.severity)) signoff = true;
      notes.push(
        `${finding.severity} finding ${finding.id} accepted as won't fix: ${finding.title}`,
      );
    }
  }

  const stateName: VerdictState = fail
    ? "fail"
    : blocked
      ? "blocked"
      : conditional
        ? "conditional"
        : "pass";

  if (stateName === "pass")
    reasons.push("every criterion and high-risk condition has a passing run");
  if (stateName === "conditional" && reasons.length === 0) {
    reasons.push("the exit criteria are met, with waivers or accepted findings listed below");
  }

  return {
    state: stateName,
    reasons,
    missing: [...new Set(missing)],
    notes,
    signoff_needed: signoff,
    counts,
  };
}

function action(condition: Condition, value: ConditionState | undefined): string {
  switch (value) {
    case "manual_only":
      return `run condition ${condition.id} with a Portolan case or an external test tool; a manual note cannot prove a ${condition.risk}-risk condition`;
    case "errored":
      return `condition ${condition.id} errored or was skipped: fix the cause and run it again`;
    case "blocked":
      return `unblock condition ${condition.id} (${condition.note ?? "no reason given"}), or waive it with a reason`;
    default:
      return `run condition ${condition.id}: ${condition.statement}`;
  }
}

/** A stable hash of everything a verdict depends on, so editing the record makes it stale. */
export function recordSha(record: QaRecord): string {
  const { verdict: _verdict, updated: _updated, ...rest } = record;
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex").slice(0, 16);
}
