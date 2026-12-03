import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { mergeQaConfig, type QaConfig } from "../config.js";
import { parseEnvironments } from "../environments.js";
import { parseTools } from "../tools-config.js";
import { importJunit, junitStatus, listTools, parseJunit, runTool } from "./index.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const PYTEST = `<?xml version="1.0" encoding="utf-8"?>
<testsuites><testsuite name="pytest" errors="0" failures="1" skipped="1" tests="3">
<testcase classname="tests.test_notes" name="test_create" time="0.01"/>
<testcase classname="tests.test_notes" name="test_rejects_empty" time="0.02"><failure message="assert 201 == 422">Traceback &lt;x&gt;</failure></testcase>
<testcase classname="tests.test_notes" name="test_later" time="0"><skipped type="pytest.skip" message="later"/></testcase>
</testsuite></testsuites>`;

const VITEST = `<testsuites><testsuite name="a.test.ts" tests="2" failures="0"><testcase classname="a.test.ts" name="adds"></testcase><testcase classname="a.test.ts" name="subtracts"><error message="boom"><![CDATA[at <anonymous>]]></error></testcase></testsuite></testsuites>`;

const PLAYWRIGHT = `<testsuites name="" tests="1" failures="0"><testsuite name="login.spec.ts" tests="1"><testcase name="logs in" classname="login.spec.ts" time="1.2"></testcase></testsuite></testsuites>`;

describe("JUnit", () => {
  it("reads pytest output: counts come from the cases", () => {
    const result = parseJunit(PYTEST);
    expect(result.counts).toEqual({ tests: 3, passed: 1, failed: 1, errors: 0, skipped: 1 });
    expect(result.cases[1]).toMatchObject({ status: "fail", message: "assert 201 == 422" });
    expect(junitStatus(result)).toBe("fail");
  });

  it("reads vitest and Playwright output, including an error with CDATA", () => {
    expect(parseJunit(VITEST).counts).toMatchObject({ passed: 1, errors: 1 });
    expect(junitStatus(parseJunit(PLAYWRIGHT))).toBe("pass");
  });

  it("a report with no tests, or only skipped ones, is an error and never a pass", () => {
    expect(junitStatus(parseJunit('<testsuites><testsuite tests="0"/></testsuites>'))).toBe(
      "error",
    );
    expect(
      junitStatus(parseJunit('<testsuite><testcase name="a"><skipped/></testcase></testsuite>')),
    ).toBe("error");
    expect(junitStatus(parseJunit("not xml at all"))).toBe("error");
  });
});

describe("tool config", () => {
  it("accepts a tool with placeholders and defaults", () => {
    const tools = parseTools({
      pytest: { command: ["pytest", "--junitxml={report}"], cwd: "backend" },
      st: {
        command: [
          "st",
          "run",
          "{spec}",
          "--url",
          "{base_url}",
          "--header",
          "X: {env:QA_API_TOKEN}",
        ],
        report: "exit",
        env: ["QA_API_TOKEN"],
      },
    });
    expect(tools.pytest).toMatchObject({ report: "junit", writes: false, timeoutMs: 300_000 });
  });

  it("fails closed on a typo, a shell string, an escaping folder, a bad placeholder, a missing report", () => {
    expect(() => parseTools({ a: { command: ["x", "{report}"], write: true } })).toThrow(
      /unknown key/,
    );
    expect(() => parseTools({ a: { command: "pytest {report}" } })).toThrow(/array of strings/);
    expect(() => parseTools({ a: { command: ["x", "{report}"], cwd: "../other" } })).toThrow(
      /inside the project/,
    );
    expect(() => parseTools({ a: { command: ["x", "{report}"], cwd: "/etc" } })).toThrow(
      /inside the project/,
    );
    expect(() => parseTools({ a: { command: ["x", "{home}"], report: "exit" } })).toThrow(
      /not a placeholder/,
    );
    expect(() => parseTools({ a: { command: ["x", "{env:HOME}"], report: "exit" } })).toThrow(
      /not a placeholder/,
    );
    expect(() => parseTools({ a: { command: ["x"] } })).toThrow(/\{report\}/);
  });
});

function project(
  tools: Record<string, unknown>,
  environments: Record<string, unknown> = {},
): QaConfig {
  const root = mkdtempSync(join(tmpdir(), "portolan-tools-"));
  dirs.push(root);
  mkdirSync(join(root, "backend"), { recursive: true });
  return {
    ...mergeQaConfig(root, { database: ":memory:", tools }),
    environments: parseEnvironments(environments),
  };
}

const WRITE_REPORT = (xml: string, extra = "") => [
  "-e",
  `require("fs").writeFileSync(process.argv[1], ${JSON.stringify(xml)}); ${extra}`,
  "{report}",
];
const node = process.execPath;

describe("running a tool", () => {
  it("passes on a green report, fails on a red one, and names the failing tests", async () => {
    const config = project({
      green: { command: [node, ...WRITE_REPORT(PLAYWRIGHT)] },
      red: { command: [node, ...WRITE_REPORT(PYTEST, "process.exit(1)")] },
    });

    const green = await runTool(config, "green");
    expect(green).toMatchObject({ status: "pass", exit_code: 0, counts: { passed: 1 } });

    const red = await runTool(config, "red");
    expect(red.status).toBe("fail");
    expect(red.failures[0]).toMatchObject({
      name: "tests.test_notes::test_rejects_empty",
      message: "assert 201 == 422",
    });
    expect(red.summary).toContain("1 failed");
  });

  it("a tool that ran no tests, wrote no report, or timed out is an error", async () => {
    const config = project({
      empty: {
        command: [node, ...WRITE_REPORT('<testsuites><testsuite tests="0"/></testsuites>')],
      },
      silent: { command: [node, "-e", "0", "{report}"] },
      slow: { command: [node, "-e", "setTimeout(()=>{}, 60000)", "{report}"], timeoutMs: 1_000 },
    });
    expect((await runTool(config, "empty")).status).toBe("error");
    expect((await runTool(config, "empty")).summary).toContain("ran no tests");
    expect((await runTool(config, "silent")).summary).toContain("no JUnit report");
    const slow = await runTool(config, "slow");
    expect(slow).toMatchObject({ status: "error", timed_out: true });
  });

  it("a green report with a non-zero exit is not a pass", async () => {
    const config = project({
      odd: { command: [node, ...WRITE_REPORT(PLAYWRIGHT, "process.exit(3)")] },
    });
    expect((await runTool(config, "odd")).status).toBe("error");
  });

  it("refuses an unknown tool and lists the declared ones", async () => {
    const config = project({ green: { command: [node, ...WRITE_REPORT(PLAYWRIGHT)] } });
    await expect(runTool(config, "rm")).rejects.toMatchObject({
      code: "not_found",
      details: { tools: ["green"] },
    });
    expect(listTools(config)).toEqual([{ name: "green", writes: false, report: "junit" }]);
  });

  it("a tool that writes needs a named environment with writes on", async () => {
    const config = project(
      { writer: { command: [node, ...WRITE_REPORT(PLAYWRIGHT)], writes: true } },
      {
        dev: { baseUrl: "http://127.0.0.1:1", writes: true, profiles: ["a"] },
        prod: { baseUrl: "http://127.0.0.1:2", profiles: ["a"] },
      },
    );
    await expect(runTool(config, "writer")).rejects.toMatchObject({ code: "precondition_failed" });
    await expect(runTool(config, "writer", { env: "prod" })).rejects.toMatchObject({
      code: "precondition_failed",
    });
    expect((await runTool(config, "writer", { env: "dev" })).status).toBe("pass");
  });

  it("passes only declared variables, expands {env:}, and scrubs the secret from the log", async () => {
    const secret = "tok-live-91ab77";
    const config = project({
      probe: {
        command: [
          node,
          "-e",
          "console.log('got', process.argv[1], process.env.QA_API_TOKEN, process.env.HOME_LEAK ?? 'no-leak'); require('fs').writeFileSync(process.argv[2], '<testsuite><testcase name=\"a\"/></testsuite>')",
          "{env:QA_API_TOKEN}",
          "{report}",
        ],
        env: ["QA_API_TOKEN"],
      },
    });
    const run = await runTool(config, "probe", {
      environment: { PATH: process.env.PATH, QA_API_TOKEN: secret, HOME_LEAK: "x" },
    });
    expect(run.status).toBe("pass");
    expect(run.log_tail).toContain("no-leak");
    expect(run.log_tail).not.toContain(secret);
    expect(JSON.stringify(run)).not.toContain(secret);

    // a variable that is not set is a credential problem naming the variable
    await expect(
      runTool(config, "probe", { environment: { PATH: process.env.PATH } }),
    ).rejects.toMatchObject({
      code: "auth_missing",
    });
  });

  it("{base_url} needs an environment", async () => {
    const config = project(
      { st: { command: [node, "-e", "0", "{base_url}"], report: "exit" } },
      { dev: { baseUrl: "http://127.0.0.1:5", profiles: ["a"] } },
    );
    await expect(runTool(config, "st")).rejects.toMatchObject({ code: "invalid_request" });
    expect((await runTool(config, "st", { env: "dev" })).status).toBe("pass");
  });

  it("imports a JUnit file from inside the project only", () => {
    const config = project({});
    writeFileSync(join(config.root, "report.xml"), PYTEST);
    expect(importJunit(config, "report.xml")).toMatchObject({
      status: "fail",
      counts: { failed: 1 },
    });
    expect(() => importJunit(config, "../escape.xml")).toThrow(/inside the project/);
    expect(() => importJunit(config, "missing.xml")).toThrow(/no file/);
  });
});
