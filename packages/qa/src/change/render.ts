import type { QaRecord } from "./types.js";
import { type ConditionState, computeVerdict, conditionState, recordSha } from "./verdict.js";

const MARK: Record<ConditionState, string> = {
  passing: "pass",
  waived: "waived",
  failing: "FAIL",
  errored: "error",
  manual_only: "manual only",
  blocked: "blocked",
  unexecuted: "not run",
};

const cell = (value: string): string => value.replace(/\|/g, "\\|").replace(/\n/g, " ");

/** The record as Markdown, for a pull request or a reviewer. Pure: same record, same text. */
export function renderRecord(record: QaRecord): string {
  const live = computeVerdict(record);
  const issued = record.verdict;
  const stale = issued !== undefined && issued.record_sha !== recordSha(record);
  const lines: string[] = [];

  lines.push(`# QA record: ${record.title}`, "");
  lines.push(
    issued === undefined
      ? `**Verdict: not issued.** Current standing: **${live.state}**.`
      : `**Verdict: ${issued.state}**${stale ? ` (stale: the record changed since; it would now be **${live.state}**)` : ""}${issued.signoff_needed ? ". A person must sign off." : "."}`,
    "",
  );
  for (const reason of issued !== undefined && !stale ? issued.reasons : live.reasons) {
    lines.push(`- ${reason}`);
  }
  lines.push("");

  lines.push("## Scope", "");
  lines.push(`- Base: ${record.scope.base ?? "not set"}`);
  lines.push(`- Changed files: ${record.scope.files.length}`);
  for (const file of record.scope.files.slice(0, 30)) lines.push(`  - \`${file}\``);
  if (record.scope.files.length > 30) lines.push(`  - and ${record.scope.files.length - 30} more`);
  lines.push("");

  lines.push("## Acceptance criteria", "");
  if (record.criteria.length === 0) lines.push("None recorded.");
  for (const criterion of record.criteria) {
    const own = record.conditions.filter((item) => item.criterion === criterion.id);
    const met =
      own.length > 0 &&
      own.every((item) => ["passing", "waived"].includes(conditionState(record, item)));
    lines.push(
      `- ${criterion.id}: ${criterion.text} (${met ? "met" : own.length === 0 ? "no condition" : "not met"})`,
    );
  }
  lines.push("");

  if (record.risks.length > 0) {
    lines.push(
      "## Risks",
      "",
      "| Id | Area | Likelihood | Impact | Why |",
      "|---|---|---|---|---|",
    );
    for (const risk of record.risks) {
      lines.push(
        `| ${risk.id} | ${cell(risk.area)} | ${risk.likelihood} | ${risk.impact} | ${cell(risk.rationale)} |`,
      );
    }
    lines.push("");
  }

  lines.push(
    "## Test conditions",
    "",
    "| Id | Condition | Technique | Risk | Result |",
    "|---|---|---|---|---|",
  );
  for (const condition of record.conditions) {
    const value = conditionState(record, condition);
    const note = condition.waiver !== undefined ? ` (${cell(condition.waiver.reason)})` : "";
    lines.push(
      `| ${condition.id} | ${cell(condition.statement)} | ${condition.technique} | ${condition.risk} | ${MARK[value]}${note} |`,
    );
  }
  lines.push("");

  lines.push("## Checks run", "");
  if (record.checks.length === 0) lines.push("None.");
  for (const check of record.checks) {
    lines.push(
      `- ${check.id} [${check.kind}] ${check.status}: ${cell(check.summary || check.ref)} (covers ${check.conditions.join(", ")})`,
    );
  }
  lines.push("");

  lines.push("## Findings", "");
  if (record.findings.length === 0) lines.push("None.");
  for (const finding of record.findings) {
    lines.push(`### ${finding.id} ${finding.title} (${finding.severity}, ${finding.status})`, "");
    if (finding.steps.length > 0) {
      lines.push("Steps:");
      for (const [index, step] of finding.steps.entries()) lines.push(`${index + 1}. ${step}`);
    }
    lines.push(`- Expected: ${finding.expected}`, `- Actual: ${finding.actual}`);
    if (finding.fix_check !== undefined) lines.push(`- Fixed, shown by ${finding.fix_check}`);
    if (finding.note !== undefined) lines.push(`- Note: ${finding.note}`);
    lines.push("");
  }

  if (record.sessions.length > 0) {
    lines.push("## Exploratory sessions", "");
    for (const session of record.sessions) {
      lines.push(
        `### ${session.id} ${session.charter}${session.minutes !== undefined ? ` (${session.minutes} min)` : ""}`,
        "",
      );
      for (const note of session.notes) lines.push(`- ${note}`);
      lines.push("");
    }
  }

  if (record.promoted.length > 0) {
    lines.push("## Regression tests that now guard this", "");
    for (const item of record.promoted) lines.push(`- \`${item}\``);
    lines.push("");
  }

  const notes = live.notes;
  if (notes.length > 0) {
    lines.push("## Notes", "");
    for (const note of notes) lines.push(`- ${note}`);
    lines.push("");
  }

  return `${lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd()}\n`;
}
