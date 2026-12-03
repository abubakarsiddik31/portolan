import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { mergeQaConfig } from "../config.js";
import { QaError } from "../errors.js";
import {
  applyOps,
  type CaseLookup,
  computeVerdict,
  conditionState,
  type Op,
  type QaRecord,
  readRecord,
  recordPath,
  recordSha,
  renderRecord,
  startChange,
  statusChange,
  updateChange,
  verdictChange,
} from "./index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project() {
  const root = mkdtempSync(join(tmpdir(), "portolan-change-"));
  dirs.push(root);
  return mergeQaConfig(root, { database: ":memory:" });
}

const NOW = "2026-12-03T00:00:00.000Z";
const results = new Map<string, CaseLookup>();
const context = {
  now: () => NOW,
  by: "agent" as const,
  lookupCase: (run: string, id: string) => results.get(`${run}/${id}`),
};

function blank(): QaRecord {
  return {
    schema: 1,
    id: "demo",
    title: "Demo",
    created: NOW,
    updated: NOW,
    scope: { files: [] },
    criteria: [],
    risks: [],
    conditions: [],
    checks: [],
    findings: [],
    sessions: [],
    promoted: [],
  };
}

function build(ops: Op[], from: QaRecord = blank()): QaRecord {
  return applyOps(from, ops, context).record;
}

const criterion: Op = { op: "criterion.add", text: "A note can be created" };
const high: Op = {
  op: "condition.add",
  statement: "create rejects an empty title",
  technique: "boundary",
  risk: "high",
  criterion: "k1",
};
const pass = (run = "r1", id = "api/a"): Op => ({
  op: "check.case",
  run_id: run,
  case_id: id,
  conditions: ["c1"],
});

describe("verdict", () => {
  it("is blocked with nothing recorded, and says what to add", () => {
    const verdict = computeVerdict(blank());
    expect(verdict.state).toBe("blocked");
    expect(verdict.missing.join(" ")).toMatch(/acceptance criteria/);
  });

  it("is blocked while a criterion's condition has not run", () => {
    const verdict = computeVerdict(build([criterion, high]));
    expect(verdict.state).toBe("blocked");
    expect(verdict.missing[0]).toContain("c1");
  });

  it("passes when the criterion's high-risk condition has a passing run", () => {
    results.set("r1/api/a", { status: "pass", summary: "ok" });
    const record = build([criterion, high, pass()]);
    expect(conditionState(record, record.conditions[0] as never)).toBe("passing");
    expect(computeVerdict(record).state).toBe("pass");
  });

  it("a manual note never proves a high-risk condition", () => {
    const record = build([
      criterion,
      high,
      {
        op: "check.manual",
        summary: "looked fine",
        status: "pass",
        conditions: ["c1"],
      },
    ]);
    expect(computeVerdict(record)).toMatchObject({ state: "blocked" });
    expect(computeVerdict(record).missing.join(" ")).toMatch(/manual note cannot prove/);
  });

  it("a manual note does prove a low-risk condition", () => {
    const record = build([
      criterion,
      { ...high, risk: "low" },
      {
        op: "check.manual",
        summary: "label reads right",
        status: "pass",
        conditions: ["c1"],
      },
    ]);
    expect(computeVerdict(record).state).toBe("pass");
  });

  it("a failing criterion condition fails the change, and wants a finding", () => {
    results.set("r1/api/a", { status: "fail", summary: "accepted an empty title" });
    const record = build([criterion, high, pass()]);
    const verdict = computeVerdict(record);
    expect(verdict.state).toBe("fail");
    expect(verdict.missing.join(" ")).toMatch(/record a finding for failing condition c1/);
  });

  it("an open high finding fails it even when the checks pass", () => {
    results.set("r1/api/a", { status: "pass", summary: "ok" });
    const record = build([
      criterion,
      high,
      pass(),
      {
        op: "finding.add",
        severity: "high",
        title: "leaks other accounts' notes",
        steps: ["GET /notes"],
        expected: "own notes",
        actual: "all notes",
      },
    ]);
    expect(computeVerdict(record).state).toBe("fail");
  });

  it("a waiver makes it conditional, lists the reason, and flags a high-risk one for sign-off", () => {
    const record = build([
      criterion,
      high,
      { op: "condition.set", id: "c1", waive: "no environment can run this yet" },
    ]);
    const verdict = computeVerdict(record);
    expect(verdict).toMatchObject({ state: "conditional", signoff_needed: true });
    expect(verdict.notes.join(" ")).toContain("no environment can run this yet");
  });

  it("an open medium finding downgrades a pass to conditional", () => {
    results.set("r1/api/a", { status: "pass", summary: "ok" });
    const record = build([
      criterion,
      high,
      pass(),
      {
        op: "finding.add",
        severity: "medium",
        title: "slow",
        steps: [],
        expected: "fast",
        actual: "slow",
      },
    ]);
    expect(computeVerdict(record).state).toBe("conditional");
  });

  it("an unexecuted high-risk condition that is not a criterion still blocks", () => {
    results.set("r1/api/a", { status: "pass", summary: "ok" });
    const record = build([
      criterion,
      high,
      pass(),
      {
        op: "condition.add",
        statement: "cannot read another account's note",
        technique: "authz",
        risk: "critical",
      },
    ]);
    const verdict = computeVerdict(record);
    expect(verdict.state).toBe("blocked");
    expect(verdict.reasons.join(" ")).toContain("c2");
  });
});

describe("edits are checked", () => {
  it("a case check takes its result from the store, and refuses a run that does not exist", () => {
    expect(() => build([criterion, high, pass("nope", "api/zzz")])).toThrow(/has no case/);
  });

  it("refuses an unknown condition, criterion or finding", () => {
    expect(() =>
      build([
        { op: "condition.add", statement: "x", technique: "state", risk: "low", criterion: "k9" },
      ]),
    ).toThrow(/no criterion/);
    expect(() =>
      build([criterion, { op: "check.manual", summary: "s", status: "pass", conditions: ["c9"] }]),
    ).toThrow(/no condition/);
    expect(() => build([{ op: "finding.set", id: "f9", status: "open" }])).toThrow(/no finding/);
  });

  it("a waiver needs a real reason, and blocked needs a note", () => {
    const base = build([criterion, high]);
    expect(() =>
      applyOps(base, [{ op: "condition.set", id: "c1", waive: "skip" }], context),
    ).toThrow();
    expect(() => build([{ op: "condition.set", id: "c1", status: "blocked" }], base)).toThrow(
      /needs a note/,
    );
  });

  it("a finding is fixed only by a passing run made after the failing one", () => {
    results.set("r1/api/a", { status: "fail", summary: "bad" });
    results.set("r2/api/a", { status: "pass", summary: "ok" });
    let record = build([criterion, high, pass("r1")]);
    record = build(
      [
        {
          op: "finding.add",
          severity: "high",
          title: "bug",
          steps: [],
          expected: "e",
          actual: "a",
          condition: "c1",
          check: "x1",
        },
      ],
      record,
    );
    // claiming it fixed without a run
    expect(() => build([{ op: "finding.set", id: "f1", status: "fixed" }], record)).toThrow(
      /passing run/,
    );
    // a manual note is not proof
    record = build(
      [{ op: "check.manual", summary: "fixed", status: "pass", conditions: ["c1"] }],
      record,
    );
    expect(() =>
      build([{ op: "finding.set", id: "f1", status: "fixed", fix_check: "x2" }], record),
    ).toThrow(/passing run/);
    // the real re-run
    record = build([pass("r2")], record);
    record = build([{ op: "finding.set", id: "f1", status: "fixed", fix_check: "x3" }], record);
    expect(computeVerdict(record).state).toBe("pass");
  });

  it("nothing is applied when one edit in the batch is refused", () => {
    const base = build([criterion]);
    expect(() => build([high, { op: "condition.set", id: "c9", risk: "low" }], base)).toThrow(
      QaError,
    );
    expect(base.conditions).toHaveLength(0);
  });
});

describe("the record on disk", () => {
  it("start, update, status, verdict and render form a loop", () => {
    const config = project();
    const started = startChange(config, {
      title: "Add notes API",
      criteria: ["A note can be created"],
    });
    expect(started.record.id).toBe("add-notes-api");
    expect(() => startChange(config, { title: "Add notes API" })).toThrow(/already exists/);

    results.set("run1/api/createnote", { status: "pass", summary: "ok" });
    updateChange(
      config,
      "add-notes-api",
      [
        {
          op: "condition.add",
          statement: "create works",
          technique: "equivalence",
          risk: "high",
          criterion: "k1",
        },
      ],
      { lookupCase: context.lookupCase },
    );
    const before = statusChange(config, "add-notes-api");
    expect(before.verdict.state).toBe("blocked");
    expect(before.next.length).toBeGreaterThan(0);

    const { status } = updateChange(
      config,
      "add-notes-api",
      [
        {
          op: "check.case",
          run_id: "run1",
          case_id: "api/createnote",
          conditions: ["c1"],
        },
      ],
      { lookupCase: context.lookupCase },
    );
    expect(status.verdict.state).toBe("pass");

    const issued = verdictChange(config, "add-notes-api", { finish: true });
    expect(issued).toMatchObject({ issued: true, verdict: { state: "pass" } });

    const record = readRecord(config, "add-notes-api");
    expect(record.verdict?.state).toBe("pass");
    const markdown = readFileSync(
      recordPath(config, "add-notes-api").replace(/\.json$/, ".md"),
      "utf8",
    );
    expect(markdown).toContain("**Verdict: pass");
    expect(markdown).toContain("A note can be created (met)");

    // editing after the verdict makes it stale, and the record says so
    updateChange(config, "add-notes-api", [{ op: "promote", ref: "tests/test_notes.py" }], {
      lookupCase: context.lookupCase,
    });
    expect(statusChange(config, "add-notes-api").issued?.stale).toBe(true);
    expect(renderRecord(readRecord(config, "add-notes-api"))).toContain("stale");
  });

  it("refuses an id that could escape the records folder", () => {
    expect(() => recordPath(project(), "../evil")).toThrow(/not a valid record id/);
  });

  it("the hash ignores the verdict and the update time", () => {
    const record = build([criterion]);
    expect(recordSha({ ...record, updated: "later" })).toBe(recordSha(record));
    expect(recordSha(build([criterion, criterion]))).not.toBe(recordSha(record));
  });

  it("a run with several cases for one condition reads as its worst result, whatever the order", () => {
    const record = build([
      criterion,
      {
        op: "condition.add",
        statement: "create rejects bad input",
        technique: "boundary",
        risk: "high",
        criterion: "k1",
        operation: "createNote",
        class: "invalid",
      },
    ]);
    const row = (case_id: string, status: "pass" | "fail") => ({
      case_id,
      status,
      summary: status,
      tags: ["op:createNote", "api:invalid"],
    });
    for (const rows of [
      [row("a", "fail"), row("b", "pass"), row("c", "pass")],
      [row("a", "pass"), row("b", "pass"), row("c", "fail")],
    ]) {
      const { record: linked } = applyOps(record, [{ op: "check.run", run_id: "r1" }], {
        ...context,
        lookupRun: () => rows,
      });
      expect(linked.checks).toHaveLength(1);
      expect(linked.checks[0]?.status).toBe("fail");
      expect(linked.checks[0]?.summary).toMatch(/1 of 3 case\(s\)/);
      expect(conditionState(linked, linked.conditions[0] as never)).toBe("failing");
    }
  });
});
