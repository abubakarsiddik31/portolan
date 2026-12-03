import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { qa, repo, startBackend, stopBackends, TOKEN } from "../../../test/support/notes-app.js";

/**
 * A feature is built (`POST /notes` must reject an empty title), and Portolan is the QA
 * instrument an agent uses to test it: scope, design, run, record, verdict. The backend starts
 * with the seeded bug (it accepts an empty title). The verdict must fail with a finding, and
 * pass only after the fix is shown by a fresh run. Driven through the CLI with no browser.
 */

const ID = "notes-create";
const saved = { chrome: process.env.CHROME_PATH, token: process.env.QA_ADMIN_TOKEN };
afterEach(async () => {
  await stopBackends();
  if (saved.chrome === undefined) delete process.env.CHROME_PATH;
  else process.env.CHROME_PATH = saved.chrome;
  if (saved.token === undefined) delete process.env.QA_ADMIN_TOKEN;
  else process.env.QA_ADMIN_TOKEN = saved.token;
  delete process.env.QA_NOTES_URL;
});

/** A node:test file the project owns; Portolan runs it as a declared tool and reads its JUnit. */
const PROJECT_TEST = `
import { test } from "node:test";
import assert from "node:assert/strict";

const url = process.env.QA_NOTES_URL;
const headers = { "content-type": "application/json", authorization: "Bearer " + process.env.QA_ADMIN_TOKEN };

test("an empty title is rejected", async () => {
  const response = await fetch(url + "/notes", { method: "POST", headers, body: JSON.stringify({ title: "" }) });
  assert.equal(response.status, 422);
});

test("a titled note is created", async () => {
  const response = await fetch(url + "/notes", { method: "POST", headers, body: JSON.stringify({ title: "hello" }) });
  assert.equal(response.status, 201);
});
`;

type Status = {
  verdict: { state: string; reasons: string[]; missing: string[] };
  conditions: Array<{ id: string; statement: string; state: string }>;
  next: string[];
};

function ops(root: string, name: string, list: unknown[]): string {
  const file = join(root, `${name}.json`);
  writeFileSync(file, JSON.stringify(list), "utf8");
  return file;
}

describe("testing a feature as a change, from a spec and a backend", () => {
  it("fails with a finding while the bug is there, and passes once a fresh run shows the fix", async () => {
    process.env.CHROME_PATH = "/nonexistent/chrome";
    process.env.QA_ADMIN_TOKEN = TOKEN;
    const backend = { lax: true };
    const url = await startBackend(backend);
    process.env.QA_NOTES_URL = url;
    const root = repo(url, {
      tools: {
        "notes-tests": {
          command: [
            process.execPath,
            "--test",
            "--test-reporter=junit",
            "--test-reporter-destination={report}",
            "tests/notes.test.mjs",
          ],
          env: ["QA_NOTES_URL", "QA_ADMIN_TOKEN"],
          description: "the project's own tests for notes",
        },
      },
    });
    mkdirSync(join(root, "tests"), { recursive: true });
    writeFileSync(join(root, "tests", "notes.test.mjs"), PROJECT_TEST, "utf8");

    // The agent sets up, scopes the change, and reads the proposed design.
    expect((await qa(root, "api", "init", "--spec", "openapi.yaml")).code).toBe(0);
    const started = await qa(
      root,
      "change",
      "start",
      "Notes: reject an empty title",
      "--id",
      ID,
      "--criterion",
      "a note with a title can be created",
      "--criterion",
      "a note with an empty title is rejected",
    );
    expect(started.code).toBe(0);
    const design = JSON.parse((await qa(root, "change", "design", ID, "--json")).text) as {
      proposed: Array<{ operation?: string; class?: string }>;
    };
    expect(design.proposed.some((c) => c.operation === "createNote" && c.class === "invalid")).toBe(
      true,
    );

    // It keeps the conditions that matter for this feature and adds the one the spec cannot say.
    await qa(
      root,
      "change",
      "update",
      ID,
      "--ops",
      ops(root, "design", [
        {
          op: "condition.add",
          statement: "POST /notes with a title returns 201",
          technique: "equivalence",
          risk: "high",
          criterion: "k1",
          operation: "createNote",
          class: "happy",
        },
        {
          op: "condition.add",
          statement: "POST /notes with an empty title is rejected with 422",
          technique: "boundary",
          risk: "high",
          criterion: "k2",
          operation: "createNote",
          class: "invalid",
        },
        {
          op: "condition.add",
          statement: "the project's own notes tests agree",
          technique: "regression",
          risk: "high",
          criterion: "k2",
        },
      ]),
    );
    expect((await qa(root, "change", "verdict", ID)).code).toBe(1);

    // Scoped generation, then a run, linked to the conditions by operation and check class.
    const generated = JSON.parse(
      (await qa(root, "api", "generate", "--for-change", ID, "--json")).text,
    ) as { written: string[] };
    expect(generated.written.length).toBeGreaterThan(0);

    const run = async (): Promise<string> => {
      const result = await qa(
        root,
        "run",
        "--suite",
        "api",
        "--env",
        "dev",
        "--as",
        "admin",
        "--allow-unverified",
        "--json",
      );
      return (JSON.parse(result.text) as { run_id: string }).run_id;
    };
    const link = async (runId: string): Promise<void> => {
      await qa(
        root,
        "change",
        "update",
        ID,
        "--ops",
        ops(root, "link", [{ op: "check.run", run_id: runId }]),
      );
    };
    const status = async (): Promise<Status> =>
      JSON.parse((await qa(root, "change", "status", ID, "--json")).text) as Status;
    const statement = (s: Status, text: string) =>
      s.conditions.find((c) => c.statement.includes(text));

    await link(await run());
    let now = await status();
    expect(statement(now, "with a title returns 201")?.state).toBe("passing");
    expect(statement(now, "empty title is rejected")?.state).toBe("failing");

    // The project's own test tool says the same thing, from its JUnit.
    const tool = await qa(
      root,
      "change",
      "exec",
      "notes-tests",
      "--env",
      "dev",
      "--record",
      ID,
      "--conditions",
      "c3",
    );
    expect(tool.code).toBe(1);

    // The verdict fails, and says a finding is needed.
    const failed = await qa(root, "change", "verdict", ID, "--json");
    expect(failed.code).toBe(1);
    const failedVerdict = JSON.parse(failed.text) as { verdict: { state: string } };
    expect(failedVerdict.verdict.state).toBe("fail");
    now = await status();
    expect(now.verdict.missing.join(" ")).toMatch(/finding/);

    // The agent writes the bug up. Writing it up does not make the verdict pass.
    const recordFile = join(root, ".portolan", "qa", "records", `${ID}.json`);
    const failingCheck = (
      JSON.parse(readFileSync(recordFile, "utf8")) as {
        checks: Array<{ id: string; status: string; conditions: string[] }>;
      }
    ).checks.find((c) => c.status === "fail" && c.conditions.includes("c2"));
    expect(failingCheck).toBeDefined();
    await qa(
      root,
      "change",
      "update",
      ID,
      "--ops",
      ops(root, "finding", [
        {
          op: "finding.add",
          severity: "high",
          title: "POST /notes accepts an empty title",
          steps: ['POST /notes with {"title": ""}'],
          expected: "422",
          actual: "201 and a note with no title",
          condition: "c2",
          check: failingCheck?.id,
        },
      ]),
    );
    expect(JSON.parse((await qa(root, "change", "verdict", ID, "--json")).text).verdict.state).toBe(
      "fail",
    );

    // The developer fixes the backend. A manual "looks fixed" note cannot close the finding.
    backend.lax = false;
    await qa(
      root,
      "change",
      "update",
      ID,
      "--ops",
      ops(root, "manual", [
        { op: "check.manual", summary: "looked fixed to me", status: "pass", conditions: ["c2"] },
      ]),
    );
    const manualClose = await qa(
      root,
      "change",
      "update",
      ID,
      "--ops",
      ops(root, "close", [{ op: "finding.set", id: "f1", status: "fixed", fix_check: "x99" }]),
    );
    expect(manualClose.code).not.toBe(0);

    // A fresh run and a fresh tool run show the fix; now the finding can be closed.
    await link(await run());
    expect(
      (
        await qa(
          root,
          "change",
          "exec",
          "notes-tests",
          "--env",
          "dev",
          "--record",
          ID,
          "--conditions",
          "c3",
        )
      ).code,
    ).toBe(0);
    const checks = (
      JSON.parse(readFileSync(recordFile, "utf8")) as {
        checks: Array<{ id: string; kind: string; status: string; conditions: string[] }>;
      }
    ).checks;
    const proof = [...checks]
      .reverse()
      .find((c) => c.kind === "case" && c.status === "pass" && c.conditions.includes("c2"));
    expect(proof).toBeDefined();
    const closed = await qa(
      root,
      "change",
      "update",
      ID,
      "--ops",
      ops(root, "fixed", [{ op: "finding.set", id: "f1", status: "fixed", fix_check: proof?.id }]),
    );
    expect(closed.code).toBe(0);

    const passed = await qa(root, "change", "verdict", ID, "--finish", "--json");
    expect(passed.code).toBe(0);
    expect((JSON.parse(passed.text) as { verdict: { state: string } }).verdict.state).toBe("pass");

    // The record is what a reviewer reads, and it is a file in the repo.
    const markdown = (await qa(root, "change", "record", ID)).text;
    expect(markdown).toContain("POST /notes accepts an empty title");
    expect(markdown).toMatch(/fixed/i);
    expect(markdown).toContain("[tool]");
    expect(readFileSync(recordFile, "utf8")).toContain('"state": "pass"');
    expect(
      readFileSync(join(root, ".portolan", "skills", "portolan-qa-change", "SKILL.md"), "utf8"),
    ).toContain("qa_change_verdict");
  });
});
