import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runQa } from "./qa.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "portolan-qa-change-cli-"));
  dirs.push(root);
  mkdirSync(join(root, ".portolan"), { recursive: true });
  writeFileSync(join(root, ".portolan", "config.json"), JSON.stringify({ qa: {} }), "utf8");
  return root;
}

async function qa(root: string, ...argv: string[]): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await runQa([...argv, "--config", join(root, ".portolan", "config.json")], {
    out: (line) => void lines.push(line),
    err: (line) => void lines.push(line),
  });
  return { code, text: lines.join("\n") };
}

describe("qa change", () => {
  it("start, list, status, verdict and record work from the command line", async () => {
    const root = repo();
    const started = await qa(
      root,
      "change",
      "start",
      "Add notes",
      "--criterion",
      "a note can be made",
    );
    expect(started.code).toBe(0);
    expect(started.text).toContain("opened add-notes");

    expect((await qa(root, "change", "list")).text).toContain("add-notes");

    const ops = join(root, "ops.json");
    writeFileSync(
      ops,
      JSON.stringify([
        {
          op: "condition.add",
          statement: "create works",
          technique: "equivalence",
          risk: "high",
          criterion: "k1",
        },
      ]),
    );
    expect((await qa(root, "change", "update", "add-notes", "--ops", ops)).code).toBe(0);

    const status = await qa(root, "change", "status", "add-notes");
    expect(status.text).toContain("blocked");
    expect(status.text).toContain("unexecuted");

    // not a pass, so a non-zero exit that CI can gate on
    expect((await qa(root, "change", "verdict", "add-notes")).code).toBe(1);

    const record = await qa(root, "change", "record", "add-notes");
    expect(record.text).toContain("# QA record: Add notes");
  });

  it("refuses a bad operation file and an unknown record without a stack trace", async () => {
    const root = repo();
    await qa(root, "change", "start", "Thing");
    const ops = join(root, "bad.json");
    writeFileSync(ops, JSON.stringify([{ op: "nonsense" }]));
    expect((await qa(root, "change", "update", "thing", "--ops", ops)).code).toBe(2);
    const missing = await qa(root, "change", "status", "nope");
    expect(missing.code).toBe(1);
    expect(missing.text).toContain("not_found");
  });
});
